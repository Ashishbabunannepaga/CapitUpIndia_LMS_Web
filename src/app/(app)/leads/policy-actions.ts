"use server";

import { revalidatePath } from "next/cache";

import { friendlyError } from "@/lib/action-errors";
import { getSession } from "@/lib/auth";
import * as policyData from "@/server/data/policies";

import { policyValuesFrom, rowValues, type PolicyReviewResult } from "./policy-upload";

// Closing a lead with its policy (see src/server/data/policies.ts). The
// upload itself goes to the /leads/<id>/policy/upload route (policy files
// can be up to 50 MB, over the server action limit); these actions review,
// confirm or discard it.

export type { PolicyReviewResult };

const SIGNED_OUT = { ok: false, error: "Your session has ended. Sign in again." } as const;

const valuesFrom = (formData: FormData) => policyValuesFrom((name) => formData.get(name));

/** Re-runs the checks for values the agent changed in the review dialog (nothing is saved). */
export async function recheckPolicy(cycleId: number, formData: FormData): Promise<PolicyReviewResult> {
  const session = await getSession();
  if (!session) return SIGNED_OUT;
  try {
    const values = policyData.cleanPolicyValues(valuesFrom(formData));
    const review = await policyData.reviewPolicy(session.ctx, session.actor, cycleId, values);
    return { ok: true, cycleId, reading: review.reading, values, checks: review.checks, oneTime: review.oneTime };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}

/** Opens an earlier unconfirmed upload for review again. */
export async function resumePolicyReview(cycleId: number): Promise<PolicyReviewResult> {
  const session = await getSession();
  if (!session) return SIGNED_OUT;
  try {
    const review = await policyData.reviewPolicy(session.ctx, session.actor, cycleId);
    return { ok: true, cycleId, reading: review.reading, values: rowValues(review.row), checks: review.checks, oneTime: review.oneTime };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}

/** Confirms the reviewed policy: the lead becomes Closed Won with its client code. */
export async function confirmPolicy(
  cycleId: number,
  formData: FormData,
): Promise<{ ok: true; clientCode: string } | { ok: false; error: string }> {
  const session = await getSession();
  if (!session) return SIGNED_OUT;
  try {
    const acknowledged = formData.get("acknowledged") === "on" || formData.get("acknowledged") === "true";
    const { client_code } = await policyData.confirmPolicy(session.ctx, session.actor, cycleId, valuesFrom(formData), acknowledged);
    revalidatePath("/", "layout");
    return { ok: true, clientCode: client_code };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}

/** Drops an unconfirmed upload; the lead stays Closed Awaiting Policy. */
export async function discardPolicyUpload(cycleId: number): Promise<{ ok: true } | { ok: false; error: string }> {
  const session = await getSession();
  if (!session) return SIGNED_OUT;
  try {
    await policyData.discardPolicyUpload(session.ctx, session.actor, cycleId);
    revalidatePath("/", "layout");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}
