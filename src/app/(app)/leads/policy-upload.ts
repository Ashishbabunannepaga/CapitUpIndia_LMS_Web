import "server-only";

import { friendlyError } from "@/lib/action-errors";
import { AiRateLimitError, AiUnavailableError, generate, parseJsonObject } from "@/lib/ai/client";
import { MAX_OUTPUT_TOKENS, MODEL_CHAINS } from "@/lib/ai/models";
import { policyDocumentPrompt } from "@/lib/ai/prompts";
import { policySchema } from "@/lib/ai/schemas";
import type { Session } from "@/lib/auth";
import { cleanPolicyReading, type PolicyCheck, type PolicyReading, type PolicyValues } from "@/lib/policy-check";
import { MAX_POLICY_AI_READ_BYTES } from "@/lib/upload-limits";
import * as policyData from "@/server/data/policies";
import type { PolicyFile } from "@/server/data/transactions";

// The upload step of closing a lead with its policy, shared by the upload
// route (/leads/<id>/policy/upload, files up to 50 MB) and the review
// actions in policy-actions.ts. See src/server/data/policies.ts.

export type PolicyReviewResult =
  | {
      ok: true;
      cycleId: number;
      /** What was read from the document, or null when it could not be read. */
      reading: PolicyReading | null;
      /** The values to confirm: the agent's, with gaps filled from the reading. */
      values: PolicyValues;
      checks: PolicyCheck[];
      oneTime: boolean;
      notice?: string;
    }
  | { ok: false; error: string };

export const POLICY_VALUE_FIELDS = ["policy_start_date", "policy_end_date", "premium", "sum_insured", "insurer", "policy_number"] as const;

/** The agent's typed values, from a form or the upload URL's query. */
export function policyValuesFrom(get: (name: string) => unknown): Record<(typeof POLICY_VALUE_FIELDS)[number], string> {
  const field = (name: string) => {
    const value = get(name);
    return typeof value === "string" ? value : "";
  };
  return {
    policy_start_date: field("policy_start_date"),
    policy_end_date: field("policy_end_date"),
    premium: field("premium"),
    sum_insured: field("sum_insured"),
    insurer: field("insurer"),
    policy_number: field("policy_number"),
  };
}

export function rowValues(row: policyData.PolicyReview["row"]): PolicyValues {
  return {
    policy_start_date: row.policy_start_date ?? "",
    policy_end_date: row.policy_end_date ?? "",
    premium: row.premium,
    sum_insured: row.sum_insured,
    insurer: row.insurer,
    policy_number: row.policy_number,
  };
}

/**
 * Stores a lead's policy, moves the lead to Closed Awaiting Policy, reads the
 * document with AI (files up to MAX_POLICY_AI_READ_BYTES) and returns the
 * checks for the agent to review. Nothing is closed yet.
 */
export async function uploadPolicyFile(
  session: Session,
  leadId: number,
  file: PolicyFile,
  values: Record<string, string>,
): Promise<PolicyReviewResult> {
  const { ctx, actor } = session;
  let uploaded: Awaited<ReturnType<typeof policyData.uploadPolicy>>;
  try {
    uploaded = await policyData.uploadPolicy(ctx, actor, leadId, file, values);
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }

  let notice: string | undefined;
  if (file.bytes.byteLength > MAX_POLICY_AI_READ_BYTES) {
    notice = `The policy is saved, but it is too large to read automatically (over ${Math.round(MAX_POLICY_AI_READ_BYTES / (1024 * 1024))} MB). Type its details and confirm them; it will be marked "checked by hand".`;
  } else {
    try {
      const base64 = Buffer.from(file.bytes).toString("base64");
      const { value } = await generate({
        ctx,
        user: actor,
        feature: "policy_ocr",
        models: MODEL_CHAINS.vision,
        system: policyDocumentPrompt(),
        text: "Read this insurance policy.",
        ...(uploaded.mime === "application/pdf"
          ? { file: { name: "policy.pdf", mime: uploaded.mime, base64 } }
          : { image: { mime: uploaded.mime, base64 } }),
        jsonSchema: policySchema,
        maxOutputTokens: MAX_OUTPUT_TOKENS.policy,
        parse: parseJsonObject,
      });
      await policyData.savePolicyReading(ctx, actor, uploaded.row.id, cleanPolicyReading(value));
    } catch (error) {
      if (error instanceof AiUnavailableError || error instanceof AiRateLimitError) {
        notice = `${error.message} The policy is saved; type its details and confirm them yourself. It will be marked "checked by hand".`;
      } else {
        console.error("Policy reading failed", error instanceof Error ? error.message : error);
        notice = 'The policy could not be read automatically. Type its details and confirm them; it will be marked "checked by hand".';
      }
    }
  }

  try {
    const review = await policyData.reviewPolicy(ctx, actor, uploaded.row.id);
    return {
      ok: true,
      cycleId: review.row.id,
      reading: review.reading,
      values: rowValues(review.row),
      checks: review.checks,
      oneTime: review.oneTime,
      notice,
    };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}
