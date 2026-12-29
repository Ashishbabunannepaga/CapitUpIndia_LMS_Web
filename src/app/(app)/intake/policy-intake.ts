import "server-only";

import { AiRateLimitError, AiUnavailableError, generate, parseJsonObject } from "@/lib/ai/client";
import { MAX_OUTPUT_TOKENS, MODEL_CHAINS } from "@/lib/ai/models";
import { cleanPolicyLeadReading, policyReadingToLead, type MissingField } from "@/lib/ai/policy-lead";
import { policyLeadPrompt } from "@/lib/ai/prompts";
import { policyLeadSchema } from "@/lib/ai/schemas";
import type { ExtractedLead } from "@/lib/ai/lead-cleanup";
import type { Session } from "@/lib/auth";
import { todayInBusinessTz } from "@/lib/dates";
import { MAX_POLICY_AI_READ_BYTES } from "@/lib/upload-limits";
import { sniffPolicyDoc } from "@/server/data/transactions";

// Add lead > Policy document: reads an older policy with AI and returns a
// filled lead form for the agent to check. Nothing is saved and the file is
// not stored: the lead is created only when the agent presses Save lead,
// through the same form and duplicate checks as every other new lead.
// Called by the /intake/policy route (files can be past the 4.4 MB server
// action limit).

export type PolicyIntakeResult =
  | {
      ok: true;
      lead: ExtractedLead;
      extra: { premium_inr: string; insurer_name: string; policy_number: string };
      missing: MissingField[];
      dropped: string[];
      notices: string[];
      fileName: string;
    }
  | { ok: false; error: string };

export const MAX_POLICY_INTAKE_MB = Math.round(MAX_POLICY_AI_READ_BYTES / (1024 * 1024));

/** The file name as shown to people: no folders, no odd characters, kept short. */
export function displayFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  return base.replace(/[^\w.\- ()&,]/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
}

/**
 * Whether a PDF is encrypted. Most insurer PDFs are, with only an owner
 * password (no printing or editing), and read fine; one that needs a password
 * to open can't be read. So this only explains a failed read.
 */
export function isEncryptedPdf(bytes: Uint8Array): boolean {
  if (bytes.length < 5 || String.fromCharCode(...bytes.subarray(0, 5)) !== "%PDF-") return false;
  // "/Encrypt" sits in the trailer or the cross-reference stream's dictionary, which is never compressed.
  const needle = [0x2f, 0x45, 0x6e, 0x63, 0x72, 0x79, 0x70, 0x74];
  outer: for (let i = 0; i <= bytes.length - needle.length; i++) {
    if (bytes[i] !== 0x2f) continue;
    for (let j = 1; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return true;
  }
  return false;
}

const LOCKED =
  "This PDF is password-protected, so it couldn't be read. Open it with the password and save or print it as a new PDF, upload a photo of the schedule page, or add the lead manually.";

export async function readPolicyForLead(session: Session, file: { bytes: Uint8Array; name: string }): Promise<PolicyIntakeResult> {
  const { ctx, actor } = session;
  if (file.bytes.byteLength === 0) return { ok: false, error: "Choose the policy file (PDF or photo)." };
  if (file.bytes.byteLength > MAX_POLICY_AI_READ_BYTES) {
    return {
      ok: false,
      error: `This policy is too large to read automatically (over ${MAX_POLICY_INTAKE_MB} MB even after compression). Upload only the schedule pages, or add the lead manually.`,
    };
  }
  const type = sniffPolicyDoc(file.bytes);
  if (!type) return { ok: false, error: "Use a PDF or a JPEG, PNG or WebP photo of the policy." };

  const today = todayInBusinessTz();
  const fileName = displayFileName(file.name);
  const base64 = Buffer.from(file.bytes).toString("base64");
  try {
    const { value } = await generate({
      ctx,
      user: actor,
      feature: "policy_ocr",
      models: MODEL_CHAINS.vision,
      system: policyLeadPrompt(today),
      text: "Read this insurance policy and extract the lead details.",
      ...(type.mime === "application/pdf" ? { file: { name: "policy.pdf", mime: type.mime, base64 } } : { image: { mime: type.mime, base64 } }),
      jsonSchema: policyLeadSchema,
      maxOutputTokens: MAX_OUTPUT_TOKENS.policyLead,
      parse: parseJsonObject,
    });
    const reading = cleanPolicyLeadReading(value);
    if (!reading.insured_name && !reading.policy_number && !reading.insurer) {
      if (isEncryptedPdf(file.bytes)) return { ok: false, error: LOCKED };
      return {
        ok: false,
        error: "This doesn't look like an insurance policy: no insured name, insurer or policy number could be read. Try a clearer copy, or add the lead manually.",
      };
    }
    const draft = policyReadingToLead(reading, { today, fileName });
    return { ok: true, ...draft, fileName };
  } catch (error) {
    if (error instanceof AiUnavailableError && error.reason === "failed") {
      return {
        ok: false,
        error: isEncryptedPdf(file.bytes)
          ? LOCKED
          : "The AI couldn't read this file (it may be blank, too blurred or damaged). Try a clearer copy, or add the lead manually.",
      };
    }
    if (error instanceof AiUnavailableError || error instanceof AiRateLimitError) {
      return { ok: false, error: `${error.message} You can still add the lead manually.` };
    }
    console.error("Policy intake failed", error instanceof Error ? error.message : error);
    return { ok: false, error: "The policy could not be read. Try again, or add the lead manually." };
  }
}
