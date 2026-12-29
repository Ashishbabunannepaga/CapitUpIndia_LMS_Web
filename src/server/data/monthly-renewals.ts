import "server-only";

import { and, asc, eq } from "drizzle-orm";

import type { BusinessType } from "@/lib/database.types";
import { formatDate, todayInBusinessTz } from "@/lib/dates";
import {
  MONTHLY_RENEWALS_PREFIX,
  OPEN_RENEWAL_STATES,
  TEAM_RENEWALS_PREFIX,
  emptyCounts,
  isMonth,
  monthLabel,
  monthRange,
  renewalState,
  type RenewalState,
  type StateCounts,
} from "@/lib/monthly-renewals";

import { notifications, profiles } from "../db/schema";
import { isAdmin, type Actor } from "./actor";
import { sendAdminAlert } from "./admin-alerts";
import type { DataContext } from "./context";
import { InvalidInputError } from "./errors";
import { clientWithProduct } from "./milestones";
import { statusReport, type StatusReportRow } from "./status-report";

// Renewals this month, per agent (Ash, 2026-12-17). The month's renewal dates
// from the renewals-by-status report (the lead's current date, and past
// years' kept as done entries), each with its state (src/lib/monthly-renewals.ts).
// Agents see the leads they own; admins see everyone, grouped by agent. On the
// 1st of the month each owner gets their list in the bell and on WhatsApp, and
// the admins a team summary.

export type MonthlyRenewalRow = StatusReportRow & { state: RenewalState };

export type AgentRenewals = {
  agent: string;
  counts: StateCounts;
  total: number;
  /** Premium of the renewals still open (due, overdue, awaiting policy). */
  premium_open: number;
  premium_renewed: number;
};

export type MonthlyRenewals = {
  month: string;
  today: string;
  rows: MonthlyRenewalRow[];
  totals: AgentRenewals;
  /** One line per agent (co-owned leads under their joined names), Unassigned last. Admins only; empty for agents. */
  agents: AgentRenewals[];
  truncated: boolean;
};

export type MonthlyRenewalFilters = {
  business?: BusinessType | null;
  /** Admins only: an agent id or "unassigned". */
  agent?: string | null;
};

function summarize(agent: string, rows: MonthlyRenewalRow[]): AgentRenewals {
  const counts = emptyCounts();
  let premium_open = 0;
  let premium_renewed = 0;
  for (const r of rows) {
    counts[r.state]++;
    if (OPEN_RENEWAL_STATES.includes(r.state)) premium_open += r.premium_inr ?? 0;
    if (r.state === "renewed") premium_renewed += r.premium_inr ?? 0;
  }
  return { agent, counts, total: rows.length, premium_open, premium_renewed };
}

/** Open first (overdue, then by date), then the settled ones. */
const STATE_ORDER: Record<RenewalState, number> = { overdue: 0, due: 1, awaiting: 2, renewed: 3, lost: 4 };

export async function renewalsInMonth(
  ctx: DataContext,
  actor: Actor,
  month: string,
  filters: MonthlyRenewalFilters = {},
  today: string = todayInBusinessTz(),
): Promise<MonthlyRenewals> {
  if (!isMonth(month)) throw new InvalidInputError("Pick a month as YYYY-MM.");
  const { rows, truncated } = await statusReport(
    ctx,
    actor,
    { window: "", status: "", business: filters.business ?? null, agent: isAdmin(actor) ? (filters.agent ?? null) : null },
    today,
    monthRange(month),
  );
  const withState = rows
    .map((r) => ({ ...r, state: renewalState(r, today) }))
    .sort(
      (a, b) =>
        STATE_ORDER[a.state] - STATE_ORDER[b.state] ||
        (a.due_date ?? "").localeCompare(b.due_date ?? "") ||
        a.client_name.localeCompare(b.client_name),
    );

  const byAgent = new Map<string, MonthlyRenewalRow[]>();
  if (isAdmin(actor)) {
    for (const r of withState) byAgent.set(r.agent_name, [...(byAgent.get(r.agent_name) ?? []), r]);
  }
  const agents = [...byAgent.entries()]
    .map(([agent, list]) => summarize(agent, list))
    .sort((a, b) => Number(a.agent === "Unassigned") - Number(b.agent === "Unassigned") || b.total - a.total || a.agent.localeCompare(b.agent));

  return { month, today, rows: withState, totals: summarize("All", withState), agents, truncated };
}

/** How many renewals the person owns in `month` that still need them; for the My Day card. */
export async function openRenewalsInMonth(ctx: DataContext, actor: Actor, month: string, today: string = todayInBusinessTz()): Promise<StateCounts> {
  const { totals } = await renewalsInMonth(ctx, actor, month, isAdmin(actor) ? { agent: actor.id } : {}, today);
  return totals.counts;
}

const inr = (n: number) => `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`;

/** Renewals listed by name in a digest; the rest are counted. */
export const DIGEST_LIST_MAX = 8;

/** The bell + WhatsApp text for one person's month. */
export function digestMessage(month: string, rows: MonthlyRenewalRow[]): { title: string; body: string } {
  const open = rows.filter((r) => OPEN_RENEWAL_STATES.includes(r.state));
  const premium = open.reduce((n, r) => n + (r.premium_inr ?? 0), 0);
  const label = monthLabel(month);
  const title = `${MONTHLY_RENEWALS_PREFIX} ${open.length} due in ${label}`;
  const lines = open
    .slice(0, DIGEST_LIST_MAX)
    .map((r, i) => `${i + 1}) ${formatDate(r.due_date)}: ${clientWithProduct(r.client_name, r.policy_product)}, ${r.status}`);
  const more = open.length - lines.length;
  const body = [
    `You have ${open.length} renewal${open.length === 1 ? "" : "s"} due in ${label}${premium > 0 ? ` (${inr(premium)} premium)` : ""}.`,
    ...lines,
    ...(more > 0 ? [`and ${more} more.`] : []),
    "Open Renewals this month in the LMS for the full checklist.",
  ].join("\n");
  return { title, body };
}

/**
 * The 1st-of-month digest: every active person who owns open renewals that
 * month gets their list (bell, and WhatsApp for people who turned it on), and
 * the admins (Admin > Alert recipients, "Renewals this month (team)") get the
 * count per agent. Run once a day by the cron; does nothing on other days.
 * Returns how many notifications were written.
 */
export async function sendMonthlyRenewalDigests(ctx: DataContext, at: Date = new Date()): Promise<number> {
  const today = todayInBusinessTz(at);
  if (!today.endsWith("-01")) return 0;
  const month = today.slice(0, 7);
  const team = await ctx.db
    .select()
    .from(profiles)
    .where(and(eq(profiles.is_active, true)))
    .orderBy(asc(profiles.full_name));
  const admin = team.find((p) => p.role === "ADMIN");
  const stamp = at.toISOString();
  let written = 0;

  for (const person of team) {
    // Admins own leads too: their own list only, not the whole company's.
    const { rows } = await renewalsInMonth(ctx, person, month, isAdmin(person) ? { agent: person.id } : {}, today);
    if (!rows.some((r) => OPEN_RENEWAL_STATES.includes(r.state))) continue;
    const { title, body } = digestMessage(month, rows);
    await ctx.db.insert(notifications).values({ user_id: person.id, kind: "other", title: title.slice(0, 300), body: body.slice(0, 2000), created_at: stamp });
    written++;
  }

  if (admin) {
    const report = await renewalsInMonth(ctx, admin, month, {}, today);
    const open = (a: AgentRenewals) => a.counts.due + a.counts.overdue + a.counts.awaiting;
    const total = open(report.totals);
    if (total > 0) {
      const lines = report.agents.filter((a) => open(a) > 0).map((a) => `${a.agent}: ${open(a)}${a.premium_open > 0 ? ` (${inr(a.premium_open)})` : ""}`);
      written += await sendAdminAlert(
        ctx,
        "monthly_renewals",
        {
          title: `${TEAM_RENEWALS_PREFIX} ${total} due in ${monthLabel(month)}`,
          body: [`${total} renewals are due in ${monthLabel(month)}, ${inr(report.totals.premium_open)} premium.`, ...lines].join("\n"),
        },
        { at },
      );
    }
  }
  return written;
}
