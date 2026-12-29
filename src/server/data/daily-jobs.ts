import "server-only";

import { and, eq, like, sql } from "drizzle-orm";

import { businessDateTimeToIso, todayInBusinessTz } from "@/lib/dates";

import { appSettings } from "../db/schema";
import type { DataContext } from "./context";

// Once-a-day jobs with catch-up (bug A9 in the 2026-12-10 review). Before,
// a daily job ran only in its exact cron minute, so a missed minute (a deploy,
// a D1 import) skipped it for the day. Now each job keeps the India date of
// its last run in app_settings ("daily_job:<name>"), and the per-minute cron
// runs it on the first minute at or after its time that day, up to `until`.

export type DailyJob = {
  name: string;
  /** Usual run time, "HH:mm" in business time (India). */
  at: string;
  /** Latest "HH:mm" (exclusive) a missed run is still worth doing that day; default the end of the day. */
  until?: string;
};

const KEY_PREFIX = "daily_job:";

const keyOf = (job: DailyJob) => `${KEY_PREFIX}${job.name}`;

/** The India date each daily job last ran on, by job name. One query, for the cron to read every minute. */
export async function dailyJobRuns(ctx: DataContext): Promise<Map<string, string>> {
  const rows = await ctx.db
    .select({ key: appSettings.key, value: appSettings.value })
    .from(appSettings)
    .where(like(appSettings.key, `${KEY_PREFIX}%`));
  return new Map(rows.map((r) => [r.key.slice(KEY_PREFIX.length), String(r.value)]));
}

/** Whether the job should run now: its time today has come, it is not too late, and it has not run today. */
export function dailyJobDue(job: DailyJob, at: Date, lastRun: string | undefined): boolean {
  const today = todayInBusinessTz(at);
  if (lastRun === today) return false;
  const now = at.getTime();
  if (now < Date.parse(businessDateTimeToIso(today, job.at))) return false;
  return !job.until || now < Date.parse(businessDateTimeToIso(today, job.until));
}

/**
 * Marks the job as run today, unless another run already did. Returns the
 * previous date (for releaseDailyJob), or null when this run lost the race.
 */
export async function claimDailyJob(ctx: DataContext, job: DailyJob, at: Date): Promise<{ previous: string | null } | null> {
  const today = todayInBusinessTz(at);
  const key = keyOf(job);
  const prior = await ctx.db.query.appSettings.findFirst({ where: eq(appSettings.key, key) });
  const previous = prior ? String(prior.value) : null;
  if (previous === today) return null;
  const claimed = await ctx.db
    .insert(appSettings)
    .values({ key, value: today, description: `India date the daily job "${job.name}" last ran.`, updated_at: at.toISOString() })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { value: today, updated_at: at.toISOString() },
      setWhere: sql`${appSettings.value} is not ${JSON.stringify(today)}`,
    })
    .returning({ key: appSettings.key });
  return claimed.length > 0 ? { previous } : null;
}

/** Undoes a claim, so the next minute tries again (the job was skipped, not run). */
export async function releaseDailyJob(ctx: DataContext, job: DailyJob, at: Date, previous: string | null): Promise<void> {
  const today = todayInBusinessTz(at);
  const key = keyOf(job);
  if (previous === null) {
    await ctx.db.delete(appSettings).where(and(eq(appSettings.key, key), sql`${appSettings.value} = ${JSON.stringify(today)}`));
  } else {
    await ctx.db
      .update(appSettings)
      .set({ value: previous })
      .where(and(eq(appSettings.key, key), sql`${appSettings.value} = ${JSON.stringify(today)}`));
  }
}
