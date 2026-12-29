"use server";

import { revalidatePath } from "next/cache";

import { friendlyError } from "@/lib/action-errors";
import { getSession } from "@/lib/auth";
import * as daily from "@/server/data/daily-updates";

export type AdminDailyResult = { ok: true } | { ok: false; error: string };

async function run(work: (s: NonNullable<Awaited<ReturnType<typeof getSession>>>) => Promise<unknown>): Promise<AdminDailyResult> {
  const session = await getSession();
  if (!session) return { ok: false, error: "Your session has ended. Sign in again." };
  try {
    await work(session);
    revalidatePath("/admin/daily-updates");
    revalidatePath("/daily");
    return { ok: true };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}

/** Picks who reads everyone's updates (tech team only; none picked = all admins). */
export async function setReviewersAction(ids: string[]): Promise<AdminDailyResult> {
  return run(({ ctx, actor }) => daily.setReviewers(ctx, actor, Array.isArray(ids) ? ids.map(String) : []));
}

/** A reviewer marks someone on leave for a day, or takes it back. */
export async function markLeaveForAction(userId: string, date: string, on: boolean): Promise<AdminDailyResult> {
  return run(({ ctx, actor }) => daily.markLeave(ctx, actor, { userId: String(userId), date: String(date), on: Boolean(on) }));
}

/** An admin adds a team label everyone can use. */
export async function createTeamLabelAction(name: string, stage: string | null, color: string): Promise<AdminDailyResult> {
  return run(({ ctx, actor }) => daily.createLabel(ctx, actor, { name: String(name ?? ""), stage: stage || null, color: String(color ?? ""), team: true }));
}

/** An admin stops offering a team label. */
export async function hideTeamLabelAction(id: number): Promise<AdminDailyResult> {
  return run(({ ctx, actor }) => daily.hideLabel(ctx, actor, Number(id)));
}
