import type { BusinessType, PolicyProduct } from "@/lib/database.types";
import { addYears, formatDate, isIsoDate } from "@/lib/dates";
import { CORPORATE_COVERS, POLICY_PRODUCTS, UNSPECIFIED_PRODUCT, coverProduct, isOneTimeProduct } from "@/lib/domain";
import { isMobile, toMobileDigits } from "@/lib/mobile";
import { parseInr } from "@/lib/money";

import { cleanExtractedLead, normalizeBusinessType, normalizeProduct, type ExtractedLead } from "./lead-cleanup";

// Add lead > Policy document: an older policy (schedule, certificate,
// renewal notice) is read by AI (policyLeadSchema) and turned into a filled
// lead form. AI only reads; every decision below is a plain rule, so the same
// reading always fills the same form:
// - nothing is guessed: a field the document doesn't show stays empty and is
//   flagged on the form for the agent to fill;
// - the renewal date is the policy's expiry; an expired policy moves to its
//   next anniversary (flagged), Travel has none;
// - a policy placed by another broker is a Rollover, one of ours a Renewal;
// - sum insured, lives, period, plan and other printed facts go into notes,
//   since the lead has no fields for them.

/** The AI's reading of a policy, cleaned: "" or null where the document showed nothing. */
export type PolicyLeadReading = {
  insured_name: string;
  business_type: BusinessType | "";
  insurer: string;
  policy_number: string;
  policy_product: PolicyProduct;
  cover_type: string;
  plan_name: string;
  policy_start_date: string;
  policy_end_date: string;
  premium: number | null;
  sum_insured: number | null;
  lives_covered: number | null;
  intermediary: string;
  contact_name: string;
  contact_designation: string;
  contact_phone: string;
  contact_email: string;
  address: string;
  other_details: string;
};

/** A form field the document didn't show, flagged on the review form. */
export type MissingField = { field: string; label: string };

export type PolicyLeadDraft = {
  lead: ExtractedLead;
  /** The lead form's policy fields (premium, insurer, policy number). */
  extra: { premium_inr: string; insurer_name: string; policy_number: string };
  missing: MissingField[];
  /** Values set aside by the clean-up rules, shown to the agent. */
  dropped: string[];
  /** Decisions the agent should check (expired policy moved on, rollover). */
  notices: string[];
};

function line(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "";
}

function lines(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return value
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
    .slice(0, max);
}

function amount(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? parseInr(value) : null;
  return n !== null && Number.isFinite(n) && n > 0 && n < 1e12 ? Math.round(n * 100) / 100 : null;
}

function count(value: unknown): number | null {
  const digits = typeof value === "number" ? String(value) : typeof value === "string" ? value.replace(/[,\s]/g, "") : "";
  if (!/^\d{1,7}$/.test(digits)) return null;
  const n = Number(digits);
  return n > 0 ? n : null;
}

const COVER_CODES = CORPORATE_COVERS.map((c) => c.code);

/** Cleans the model's JSON; anything malformed becomes empty. */
export function cleanPolicyLeadReading(raw: Record<string, unknown>): PolicyLeadReading {
  const product = line(raw.policy_product, 40);
  const business = line(raw.business_type, 20);
  const cover = line(raw.cover_type, 20);
  return {
    insured_name: line(raw.insured_name, 300),
    business_type: business === "Corporate" || business === "Retail" ? business : "",
    insurer: line(raw.insurer, 200),
    policy_number: line(raw.policy_number, 100),
    policy_product: (POLICY_PRODUCTS as readonly string[]).includes(product) ? (product as PolicyProduct) : UNSPECIFIED_PRODUCT,
    cover_type: COVER_CODES.find((code) => code.toLowerCase() === cover.toLowerCase()) ?? "",
    plan_name: line(raw.plan_name, 200),
    policy_start_date: isIsoDate(raw.policy_start_date) ? raw.policy_start_date : "",
    policy_end_date: isIsoDate(raw.policy_end_date) ? raw.policy_end_date : "",
    premium: amount(raw.premium),
    sum_insured: amount(raw.sum_insured),
    lives_covered: count(raw.lives_covered),
    intermediary: line(raw.intermediary, 200),
    contact_name: line(raw.contact_name, 120),
    contact_designation: line(raw.contact_designation, 120),
    contact_phone: line(raw.contact_phone, 100),
    contact_email: line(raw.contact_email, 200),
    address: line(raw.address, 1000),
    other_details: lines(raw.other_details, 2000),
  };
}

// Words kept in capitals when an ALL-CAPS name is tidied.
const KEEP_UPPER = new Set(["LLP", "OPC", "HUF", "LLC", "PLC", "IT", "HR", "BPO", "KPO", "II", "III", "IV", "NGO", "GST"]);
const SMALL_WORDS = new Set(["AND", "OF", "THE", "FOR", "IN", "AT"]);
// Company suffixes without vowels that still read as words.
const SUFFIX_WORDS = new Set(["PVT", "LTD", "PVTLTD", "MFG", "BROS", "CORPN"]);

/**
 * The insured's name as a lead name: "M/S. RENEE SYSTEMS PVT LTD" -> "Renee
 * Systems Pvt Ltd", "MR. S V R PRASAD" -> "S V R Prasad". Names already in
 * mixed case are kept as printed.
 */
export function tidyInsuredName(raw: string): string {
  let name = raw
    .replace(/^["'\s]+|["'\s,;.]+$/g, "")
    .replace(/^(m\/s\.?|messrs\.?|mr\.?|mrs\.?|ms\.?|miss|dr\.?|shri\.?|sri\.?|smt\.?|kumari)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (name && name === name.toUpperCase() && /[A-Z]{2}/.test(name)) {
    name = name
      .split(" ")
      .map((word, i) => {
        const letters = word.replace(/[^A-Z]/g, "");
        if (KEEP_UPPER.has(letters) || letters.length <= 1) return word;
        // No vowels (SVR, HDFC) reads as initials or an acronym.
        if (!/[AEIOUY]/.test(letters) && !SUFFIX_WORDS.has(letters)) return word;
        if (i > 0 && SMALL_WORDS.has(word)) return word.toLowerCase();
        return word.charAt(0) + word.slice(1).toLowerCase().replace(/([-./&(])([a-z])/g, (_, sep: string, c: string) => sep + c.toUpperCase());
      })
      .join(" ");
  }
  return name;
}

const COMPANY_WORDS = /\b(pvt|private|ltd|limited|llp|inc|corp|corporation|company|co\.|industries|enterprises|technologies|solutions|services|systems|hospital|trust|society|school|college|university|bank|group|associates|traders|exports|imports|foundation)\b/i;

function businessTypeFor(reading: PolicyLeadReading, name: string): BusinessType {
  if (reading.business_type) return reading.business_type;
  if (reading.cover_type || COMPANY_WORDS.test(name)) return "Corporate";
  return normalizeBusinessType("", `${name} ${reading.plan_name}`);
}

function productFor(reading: PolicyLeadReading): PolicyProduct {
  if (reading.policy_product !== UNSPECIFIED_PRODUCT) return reading.policy_product;
  return coverProduct(reading.cover_type) ?? normalizeProduct(reading.plan_name);
}

/** Toll-free and premium-rate numbers are helplines, never the client's. */
const HELPLINE = /^(1800|1860|1600)/;

const inr = (n: number) => `₹${n.toLocaleString("en-IN")}`;

/** Whether the intermediary printed on the policy is CapitUp itself. */
export function isOwnIntermediary(name: string): boolean {
  return /capit\s*-?\s*up/i.test(name);
}

/**
 * The lead form's values from a policy reading. `today` is in business time
 * (YYYY-MM-DD); `fileName` is noted on the lead so the team knows its source.
 */
export function policyReadingToLead(reading: PolicyLeadReading, opts: { today: string; fileName?: string }): PolicyLeadDraft {
  const { today } = opts;
  const dropped: string[] = [];
  const notices: string[] = [];

  const name = tidyInsuredName(reading.insured_name);
  const businessType = businessTypeFor(reading, name);
  const product = productFor(reading);
  const oneTime = isOneTimeProduct(product);
  const corporate = businessType === "Corporate";
  const subProduct = corporate && reading.cover_type ? reading.cover_type : reading.plan_name;

  // Policy period: both dates or a lone end date; an end before the start is a misread.
  let start = reading.policy_start_date;
  let end = reading.policy_end_date;
  if (start && end && end <= start) {
    dropped.push(`policy period ${formatDate(start)} to ${formatDate(end)} (ends before it starts)`);
    start = "";
    end = "";
  }

  let renewalDate = "";
  if (end && !oneTime) {
    if (end >= today) {
      renewalDate = end;
    } else {
      // An older policy: its next renewal is the next anniversary of the expiry.
      let years = 1;
      renewalDate = addYears(end, years);
      while (renewalDate < today) renewalDate = addYears(end, ++years);
      notices.push(`The policy ended on ${formatDate(end)}, so the renewal date is set to its next anniversary, ${formatDate(renewalDate)}. Check it with the client.`);
    }
  }

  let type: ExtractedLead["type"] = renewalDate ? "Renewal" : "New";
  if (renewalDate && reading.intermediary && !isOwnIntermediary(reading.intermediary)) {
    type = "Rollover";
    notices.push(`The policy was placed by ${reading.intermediary}, so the lead is a Rollover. Change it if the client is already ours.`);
  }

  // Phones: one mobile is the contact's; other numbers go to the notes as printed.
  // "080 4123 4567" (a Bengaluru landline) and "0 94400 12345" (a mobile with
  // a trunk 0) look alike, so a number written without the 0 wins.
  const phones: string[] = [];
  for (const raw of reading.contact_phone.match(/\+?\d[\d\s\-().]{6,}\d/g) ?? []) {
    const digits = raw.replace(/\D/g, "");
    if (HELPLINE.test(digits)) dropped.push(`helpline number ${digits}`);
    else if (!phones.includes(digits)) phones.push(digits);
  }
  const mobileOf = (digits: string) => (isMobile(toMobileDigits(digits)) ? toMobileDigits(digits) : "");
  const chosen = phones.find((d) => !d.startsWith("0") && mobileOf(d)) ?? phones.find((d) => mobileOf(d)) ?? "";
  const mobile = chosen ? mobileOf(chosen) : "";
  const otherNumbers = phones.filter((d) => d !== chosen);

  // A retail policy's contact is the policyholder unless another person is printed.
  const contactName = reading.contact_name || (!corporate && (mobile || reading.contact_email) ? name : "");

  const { lead, dropped: cleanedOut } = cleanExtractedLead(
    {
      client_name: name,
      type,
      business_type: businessType,
      policy_product: product,
      sub_product_name: subProduct,
      renewal_date: renewalDate,
      address: reading.address,
      poc_name: contactName,
      poc_designation: reading.contact_designation,
      poc_contact_number: mobile,
      poc_email_id: reading.contact_email,
    },
    { today },
  );
  dropped.push(...cleanedOut);
  // The rules above decided these; the generic clean-up must not second-guess them.
  lead.client_name = name;
  lead.type = type;
  lead.policy_product = product;
  lead.renewal_date = renewalDate;

  const notes = [
    `From policy document${opts.fileName ? ` "${opts.fileName}"` : ""}:`,
    start || end ? `Policy period: ${start ? formatDate(start) : "?"} to ${end ? formatDate(end) : "?"}` : "",
    reading.plan_name && reading.plan_name !== subProduct ? `Plan: ${reading.plan_name}` : "",
    reading.sum_insured !== null ? `Sum insured: ${inr(reading.sum_insured)}` : "",
    reading.lives_covered !== null ? `Lives covered: ${reading.lives_covered.toLocaleString("en-IN")}` : "",
    reading.intermediary ? `Intermediary on the policy: ${reading.intermediary}` : "",
    otherNumbers.length ? `Other numbers on the policy: ${otherNumbers.join(", ")}` : "",
    reading.other_details,
  ].filter(Boolean);
  lead.notes = notes.length > 1 ? notes.join("\n") : "";

  const extra = {
    premium_inr: reading.premium !== null ? String(reading.premium) : "",
    insurer_name: reading.insurer,
    policy_number: reading.policy_number,
  };

  const missing: MissingField[] = [];
  const need = (ok: boolean, field: string, label: string) => {
    if (!ok) missing.push({ field, label });
  };
  need(Boolean(lead.client_name), "client_name", "Client name");
  need(product !== UNSPECIFIED_PRODUCT, "policy_product", "Policy product");
  if (!oneTime) need(Boolean(renewalDate), "renewal_date", "Renewal date");
  need(Boolean(extra.premium_inr), "premium_inr", "Premium");
  need(Boolean(extra.insurer_name), "insurer_name", "Insurer");
  need(Boolean(extra.policy_number), "policy_number", "Policy number");
  need(Boolean(lead.poc_name), "poc_name", "Contact name");
  need(Boolean(lead.poc_contact_number), "poc_contact_number", "Contact phone");
  need(Boolean(lead.poc_email_id), "poc_email_id", "Contact email");

  return { lead, extra, missing, dropped, notices };
}
