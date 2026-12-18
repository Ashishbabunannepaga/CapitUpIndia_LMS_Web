import { addDays, daysBetween } from "@/lib/dates";

// "Renewals this month" (Ash, 2026-12-17): every renewal date that falls in a
// month, per agent, as a checklist: what is done, what is still due, what is
// overdue. Shared by the page, the Excel download and the 1st-of-month digest
// (bell + WhatsApp). The rows come from the renewals-by-status report, so the
// two downloads always agree.

/** Where the page lives. */
export const MONTHLY_RENEWALS_PATH = "/renewals";

/** Bell title starts. The agent's own list goes to WhatsApp; the team summary is an admin alert (Admin > Alert recipients). */
export const MONTHLY_RENEWALS_PREFIX = "Renewals this month:";
export const TEAM_RENEWALS_PREFIX = "Team renewals this month:";

/** Where a digest bell item opens. */
export function monthlyRenewalsHref(title: string): string | null {
  return title.startsWith(MONTHLY_RENEWALS_PREFIX) || title.startsWith(TEAM_RENEWALS_PREFIX) ? MONTHLY_RENEWALS_PATH : null;
}

/**
 * Where a renewal in the month stands:
 *   due      still to do, date today or later;
 *   overdue  still to do, date passed;
 *   awaiting closed, waiting for the policy upload (Closed Awaiting Policy);
 *   renewed  this year's policy is in (the date is kept as a done entry);
 *   lost     Closed Lost, or the date passed and it moved on as a missed renewal.
 */
export type RenewalState = "due" | "overdue" | "awaiting" | "renewed" | "lost";

export const RENEWAL_STATES: readonly RenewalState[] = ["overdue", "due", "awaiting", "renewed", "lost"];

export const RENEWAL_STATE_LABEL: Record<RenewalState, string> = {
  due: "Due",
  overdue: "Overdue",
  awaiting: "Awaiting policy",
  renewed: "Renewed",
  lost: "Lost",
};

/** The states that still need the agent. */
export const OPEN_RENEWAL_STATES: readonly RenewalState[] = ["overdue", "due", "awaiting"];

/** Done-entry titles (milestones.ts / leads.ts closedYearTitle) that mean the year was not renewed. */
const LOST_RESULTS = new Set(["Closed Lost", "Missed renewal"]);

/**
 * The state of one report row. `cycle` says whether the date is the lead's
 * current renewal date ("open") or a past year's kept as done ("closed").
 */
export function renewalState(row: { cycle: "open" | "closed"; result: string; status: string; due_date: string | null }, today: string): RenewalState {
  if (row.cycle === "closed") return LOST_RESULTS.has(row.result) ? "lost" : "renewed";
  if (row.status === "Closed Lost") return "lost";
  if (row.status === "Closed Awaiting Policy") return "awaiting";
  return row.due_date !== null && row.due_date < today ? "overdue" : "due";
}

export type StateCounts = Record<RenewalState, number>;

export const emptyCounts = (): StateCounts => ({ due: 0, overdue: 0, awaiting: 0, renewed: 0, lost: 0 });

/** Share of the month's renewals that are settled (renewed or lost), 0-100. */
export function progressOf(counts: StateCounts): number {
  const total = RENEWAL_STATES.reduce((n, s) => n + counts[s], 0);
  return total === 0 ? 0 : Math.round(((counts.renewed + counts.lost) / total) * 100);
}

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function isMonth(value: unknown): value is string {
  return typeof value === "string" && MONTH.test(value);
}

/** The month before or after `month` ("2026-12", 1 -> "2027-01"). */
export function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split("-").map(Number);
  const index = y * 12 + (m - 1) + by;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** The month's first and last day, inclusive. */
export function monthRange(month: string): { from: string; to: string } {
  return { from: `${month}-01`, to: addDays(`${shiftMonth(month, 1)}-01`, -1) };
}

export function monthLabel(month: string): string {
  return new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`));
}

/** "in 3 days", "today", "5 days ago", for an open renewal. */
export function dueIn(date: string | null, today: string): string {
  if (!date) return "";
  const days = daysBetween(today, date);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}
