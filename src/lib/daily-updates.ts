import { addDays, businessDateTimeToIso } from "@/lib/dates";

// Daily update desk: vocabulary and the day rules every screen, job and test
// shares. Values match the database CHECKs in src/server/db/schema.ts
// (daily_updates, daily_update_items, daily_labels).
//
// The day rules (Ash, 2026-12-11):
//   * Day D runs 00:00 to 23:59 India time. Its update is due by midnight at
//     the end of D. Sent before then = on time.
//   * Sent after midnight but before 10:00 the next morning = Late, still counted.
//   * Not sent by 10:00 the next morning = Missed. The day is then locked.
//   * Sundays and the holidays on Admin > Task rules are days off: no
//     reminders, never Missed. Anyone can still send one.
//   * On leave (marked by the agent or a reviewer) is never Missed, and does
//     not break a streak.

export * from "./daily-update-vocab";
import type { UpdateStatus } from "./daily-update-vocab";

/** Late updates are taken until this time (India) the morning after. */
export const LATE_UNTIL = "10:00";

/** Bell titles. The reminders and the missed list also go to WhatsApp; a "sent" note does not. */
export const DAILY_DUE_PREFIX = "Daily update due:";
export const DAILY_MISSED_PREFIX = "Daily updates missed:";
export const DAILY_SENT_PREFIX = "Daily update sent:";

export const DAILY_PATH = "/daily";
export const DAILY_ADMIN_PATH = "/admin/daily-updates";

/** Where a daily-update bell item opens. */
export function dailyNotificationHref(title: string): string | null {
  if (title.startsWith(DAILY_DUE_PREFIX)) return DAILY_PATH;
  if (title.startsWith(DAILY_MISSED_PREFIX) || title.startsWith(DAILY_SENT_PREFIX)) return DAILY_ADMIN_PATH;
  return null;
}

/** When day `date`'s update is due: midnight at the end of that day, India time (ISO). */
export function deadlineOf(date: string): string {
  return businessDateTimeToIso(addDays(date, 1), "00:00");
}

/** Until when day `date`'s update can still be sent or changed (ISO). */
export function lateUntilOf(date: string): string {
  return businessDateTimeToIso(addDays(date, 1), LATE_UNTIL);
}

/** Whether day `date`'s update can still be written at `at`: not in the future, not locked yet. */
export function isOpenDay(date: string, today: string, at: Date): boolean {
  if (date > today) return false;
  return at.getTime() < Date.parse(lateUntilOf(date));
}

/** 0 = Sunday. `date` is YYYY-MM-DD. */
export function weekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay();
}

/** A day updates are expected on: not a Sunday, not a holiday. */
export function isWorkingDay(date: string, holidays: ReadonlySet<string>): boolean {
  return weekday(date) !== 0 && !holidays.has(date);
}

export type DayState = "submitted" | "late" | "leave" | "pending" | "missed" | "off";

export const DAY_STATE_LABELS: Record<DayState, string> = {
  submitted: "Sent on time",
  late: "Sent late",
  leave: "On leave",
  pending: "Not sent yet",
  missed: "Missed",
  off: "Day off",
};

/** What a person's day looks like at `at`, from their update row (or none). */
export function dayState(
  row: { status: UpdateStatus; late: boolean } | null | undefined,
  date: string,
  at: Date,
  working: boolean,
): DayState {
  if (row?.status === "leave") return "leave";
  if (row?.status === "submitted") return row.late ? "late" : "submitted";
  if (!working) return "off";
  return at.getTime() < Date.parse(lateUntilOf(date)) ? "pending" : "missed";
}

/**
 * Days in a row with an update sent (late counts), up to `today`. Days off
 * and leave days are skipped and keep the streak going. Today still open
 * does not break it; a missed working day does.
 */
export function streakOf(
  days: ReadonlyMap<string, { status: UpdateStatus; late: boolean }>,
  today: string,
  at: Date,
  holidays: ReadonlySet<string>,
  maxDays = 400,
): number {
  let streak = 0;
  for (let i = 0; i < maxDays; i++) {
    const date = addDays(today, -i);
    const state = dayState(days.get(date), date, at, isWorkingDay(date, holidays));
    if (state === "submitted" || state === "late") streak += 1;
    else if (state === "missed") break;
    // pending (today), off and leave: skipped.
  }
  return streak;
}

/** Rupees, for chips and bell lines: "Rs. 48,000". */
export function rupees(amount: number): string {
  return `Rs. ${Math.round(amount).toLocaleString("en-IN")}`;
}
