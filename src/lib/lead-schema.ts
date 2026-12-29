import { z } from "zod";

import { isValidIsoDate } from "@/lib/date-parse";
import {
  BUSINESS_TYPES,
  DEFAULT_POC_DESIGNATION,
  LEAD_SOURCES,
  LEAD_STATUSES,
  LEAD_TYPES,
  LOST_REASONS,
  LOST_STATUS,
  MAX_NEW_CARDS,
  POLICY_PRODUCTS,
  coverProduct,
  needsRenewalDate,
} from "@/lib/domain";
import { isMobile, MOBILE_DIGITS, toMobileDigits } from "@/lib/mobile";
import { cleanInr } from "@/lib/money";

// Validation for the lead form. The database re-checks lengths, email shape,
// ownership and duplicate state, so this is about clear messages.

const text = (max: number) => z.string().trim().max(max, `Keep this under ${max} characters.`).default("");

const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(200)
  .refine((v) => v === "" || /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v), "Enter a valid email address.")
  .default("");

const phone = z
  .string()
  .trim()
  .transform(toMobileDigits)
  .refine((v) => v === "" || isMobile(v), `Enter a ${MOBILE_DIGITS}-digit mobile number.`)
  .default("");

export const leadFormSchema = z
  .object({
    client_name: z.string().trim().min(1, "Enter the client or company name.").max(300),
    type: z.enum(LEAD_TYPES as [string, ...string[]]).default("New"),
    business_type: z.enum(BUSINESS_TYPES as [string, ...string[]]).default("Corporate"),
    policy_product: z.enum(POLICY_PRODUCTS as [string, ...string[]]).default("Not Specified"),
    sub_product_name: text(200),
    address: text(1000),
    renewal_date: z
      .string()
      .trim()
      .refine((v) => v === "" || isValidIsoDate(v), "Use a valid date.")
      .default(""),
    poc_name: text(120),
    poc_designation: text(120),
    poc_contact_number: phone,
    poc_email_id: email,
    poc2_name: text(120),
    poc2_designation: text(120),
    poc2_contact_number: phone,
    poc2_email_id: email,
    notes: text(20000),
    relationship_manager: text(200),
    status: z.enum(LEAD_STATUSES as [string, ...string[]]).default("Prospect"),
    // Required on a new lead (the create action checks); "" on older leads.
    lead_source: z.enum(["", ...LEAD_SOURCES] as [string, ...string[]]).default(""),
    lost_reason: z.enum(["", ...LOST_REASONS] as [string, ...string[]]).default(""),
    lost_reason_detail: text(500),
    premium_inr: z
      .string()
      .trim()
      .transform(cleanInr)
      .refine((v) => v === "" || (/^\d+(\.\d{1,2})?$/.test(v) && Number(v) <= 1e11), "Enter the premium in rupees, for example 125000.")
      .default(""),
    insurer_name: text(200),
    policy_number: text(100),
    assigned_agent_id: z
      .string()
      .trim()
      .refine((v) => v === "" || v === "unassigned" || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v), "Pick an agent from the list.")
      .default(""),
    // Set by AI intake after a visiting card scan; checked on the server.
    visiting_card_path: z.string().trim().max(200).default(""),
    confirm_duplicate: z.string().optional(),
  })
  // A New lead may not have a policy yet; a Renewal or Rollover always has an expiry date.
  .refine((v) => !needsRenewalDate(v.type, v.policy_product) || v.renewal_date !== "", {
    message: "Add the policy's renewal date. Only New leads can leave it empty.",
    path: ["renewal_date"],
  })
  .refine((v) => v.status !== LOST_STATUS || v.lost_reason !== "", {
    message: "Pick why the lead was lost.",
    path: ["lost_reason"],
  })
  .refine((v) => v.status !== LOST_STATUS || v.lost_reason !== "Other" || v.lost_reason_detail !== "", {
    message: "Say in a few words why the lead was lost.",
    path: ["lost_reason_detail"],
  })
  .transform((v) => ({
    ...v,
    // A known corporate cover (GMC, WC...) files the lead under its product.
    policy_product: v.policy_product === "Not Specified" && v.business_type === "Corporate" ? (coverProduct(v.sub_product_name) ?? v.policy_product) : v.policy_product,
    premium_inr: v.premium_inr === "" ? null : Number(v.premium_inr),
    lost_reason: v.status === LOST_STATUS ? v.lost_reason : "",
    lost_reason_detail: v.status === LOST_STATUS ? v.lost_reason_detail : "",
    poc_designation: v.poc_designation || (v.poc_name ? DEFAULT_POC_DESIGNATION : ""),
    poc2_designation: v.poc2_designation || (v.poc2_name ? DEFAULT_POC_DESIGNATION : ""),
    renewal_date: v.renewal_date || null,
    assigned_agent_id: v.assigned_agent_id && v.assigned_agent_id !== "unassigned" ? v.assigned_agent_id : null,
    visiting_card_path: v.visiting_card_path || null,
    confirm_duplicate: v.confirm_duplicate === "on" || v.confirm_duplicate === "true",
  }));

export type LeadFormValues = z.output<typeof leadFormSchema>;

export const LEAD_FORM_FIELDS = [
  "client_name",
  "type",
  "business_type",
  "policy_product",
  "sub_product_name",
  "address",
  "renewal_date",
  "poc_name",
  "poc_designation",
  "poc_contact_number",
  "poc_email_id",
  "poc2_name",
  "poc2_designation",
  "poc2_contact_number",
  "poc2_email_id",
  "notes",
  "relationship_manager",
  "status",
  "lead_source",
  "lost_reason",
  "lost_reason_detail",
  "premium_inr",
  "insurer_name",
  "policy_number",
  "assigned_agent_id",
  "visiting_card_path",
  "confirm_duplicate",
  // Policy cards added on the form (JSON) and the group of sister companies.
  "extra_cards",
  "company_group_id",
  "company_group_name",
  "company_group_main",
  // The optional first meeting on the new-lead form (meetingSchema).
  "meeting_title",
  "meeting_date",
  "meeting_time",
  "meeting_notes",
] as const;

export function formDataToObject(formData: FormData): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of LEAD_FORM_FIELDS) {
    const value = formData.get(key);
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

/**
 * The optional meeting planned while creating a lead. Empty title means no
 * meeting; with a title, the date is required.
 */
export const meetingSchema = z
  .object({
    meeting_title: z.string().trim().max(300, "Keep the meeting under 300 characters.").default(""),
    meeting_date: z
      .string()
      .trim()
      .refine((v) => v === "" || isValidIsoDate(v), "Pick a valid meeting date.")
      .default(""),
    meeting_time: z
      .string()
      .trim()
      .refine((v) => v === "" || /^([01]\d|2[0-3]):[0-5]\d$/.test(v), "Pick a valid meeting time.")
      .default(""),
    meeting_notes: z.string().trim().max(5000, "Keep the meeting details under 5,000 characters.").default(""),
  })
  .refine((v) => !v.meeting_title || v.meeting_date !== "", { message: "Pick the meeting date.", path: ["meeting_date"] });

export type MeetingValues = z.output<typeof meetingSchema>;

export const contactSchema = z
  .object({
    name: text(120),
    designation: text(120),
    phone,
    email,
  })
  .refine((v) => v.name || v.phone || v.email, { message: "Enter a name, phone or email.", path: ["name"] });

/**
 * One more policy card typed on the lead form (GPA next to GMC, say). The
 * company's details come from the form's first card; these are the policy's
 * own. Sent as JSON in `extra_cards`.
 */
export const policyCardSchema = z
  .object({
    type: z.enum(LEAD_TYPES as [string, ...string[]]).default("New"),
    policy_product: z.enum(POLICY_PRODUCTS as [string, ...string[]]).default("Not Specified"),
    sub_product_name: text(200),
    renewal_date: z
      .string()
      .trim()
      .refine((v) => v === "" || isValidIsoDate(v), "Use a valid date.")
      .default(""),
    status: z.enum(["Prospect", "Quoted", "Follow-up", "Closed Awaiting Policy"]).default("Prospect"),
    premium_inr: z
      .string()
      .trim()
      .transform(cleanInr)
      .refine((v) => v === "" || (/^\d+(\.\d{1,2})?$/.test(v) && Number(v) <= 1e11), "Enter the premium in rupees, for example 125000.")
      .default(""),
    insurer_name: text(200),
    policy_number: text(100),
    relationship_manager: text(200),
  })
  .refine((v) => v.sub_product_name !== "" || v.policy_product !== "Not Specified", {
    message: "Pick the cover or product for this card, or remove the card.",
    path: ["sub_product_name"],
  })
  .refine((v) => !needsRenewalDate(v.type, v.policy_product) || v.renewal_date !== "", {
    message: "Add this policy's renewal date. Only New cards can leave it empty.",
    path: ["renewal_date"],
  })
  .transform((v) => ({
    ...v,
    // A known corporate cover (GPA, WC...) files the card under its product.
    policy_product: v.policy_product === "Not Specified" ? (coverProduct(v.sub_product_name) ?? v.policy_product) : v.policy_product,
    premium_inr: v.premium_inr === "" ? null : Number(v.premium_inr),
    renewal_date: v.renewal_date || null,
  }));

export type PolicyCardValues = z.output<typeof policyCardSchema>;

/** The extra cards of a lead form, or the first problem as "card N: message". */
export function parseExtraCards(json: string | undefined): { ok: true; cards: PolicyCardValues[] } | { ok: false; error: string } {
  if (!json || json === "[]") return { ok: true, cards: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return { ok: false, error: "The extra policy cards could not be read. Add them again." };
  }
  if (!Array.isArray(raw)) return { ok: false, error: "The extra policy cards could not be read. Add them again." };
  if (raw.length > MAX_NEW_CARDS) return { ok: false, error: `Add at most ${MAX_NEW_CARDS} policy cards at a time.` };
  const cards: PolicyCardValues[] = [];
  for (const [i, item] of raw.entries()) {
    const parsed = policyCardSchema.safeParse(item);
    if (!parsed.success) return { ok: false, error: `Policy card ${i + 2}: ${parsed.error.issues[0]?.message ?? "check its fields."}` };
    cards.push(parsed.data);
  }
  return { ok: true, cards };
}

/** The group choice on the lead form: an existing group, a new one by name, or none. */
export function parseGroupChoice(raw: Record<string, string>): { kind: "keep" } | { kind: "none" } | { kind: "existing"; id: number; main: boolean } | { kind: "new"; name: string; main: boolean } {
  const choice = raw.company_group_id;
  const main = raw.company_group_main === "on" || raw.company_group_main === "true";
  if (choice === undefined) return { kind: "keep" };
  if (choice === "" || choice === "none") return { kind: "none" };
  if (choice === "new") return { kind: "new", name: (raw.company_group_name ?? "").trim(), main };
  const id = Number(choice);
  return Number.isInteger(id) && id > 0 ? { kind: "existing", id, main } : { kind: "none" };
}
