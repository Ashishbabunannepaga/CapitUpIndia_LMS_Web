import type { Metadata } from "next";
import Link from "next/link";
import { ChevronLeft, ChevronRight, Download, Phone } from "lucide-react";

import { StatCard } from "@/components/analytics/charts";
import { PageHeader } from "@/components/app-shell/page-header";
import { StatusBadge } from "@/components/leads/lead-badges";
import { LeadLink } from "@/components/leads/lead-link";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/native-select";
import { isAdmin, requireSession } from "@/lib/auth";
import type { BusinessType, LeadStatus } from "@/lib/database.types";
import { formatDate, todayInBusinessTz } from "@/lib/dates";
import {
  MONTHLY_RENEWALS_PATH,
  OPEN_RENEWAL_STATES,
  RENEWAL_STATES,
  RENEWAL_STATE_LABEL,
  dueIn,
  isMonth,
  monthLabel,
  progressOf,
  shiftMonth,
  type RenewalState,
} from "@/lib/monthly-renewals";
import { cn } from "@/lib/utils";
import { renewalsInMonth, type AgentRenewals, type MonthlyRenewalRow } from "@/server/data/monthly-renewals";
import { listTeam } from "@/server/data/users";

export const metadata: Metadata = { title: "Renewals this month" };

const param = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";
const inr = (n: number | null) => (n === null || n === 0 ? "" : `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`);

const STATE_STYLE: Record<RenewalState, { dot: string; text: string; bar: string }> = {
  overdue: { dot: "bg-urgent", text: "text-urgent", bar: "bg-urgent" },
  due: { dot: "bg-primary", text: "text-primary", bar: "bg-primary/70" },
  awaiting: { dot: "bg-warning", text: "text-warning", bar: "bg-warning" },
  renewed: { dot: "bg-success", text: "text-success", bar: "bg-success" },
  lost: { dot: "bg-muted-foreground", text: "text-muted-foreground", bar: "bg-muted-foreground/50" },
};

const SECTION_HINT: Record<RenewalState, string> = {
  overdue: "The date has passed and no policy is in yet. These come first.",
  due: "Coming up this month. Call, quote and close before the date.",
  awaiting: "Closed, waiting for the policy upload to finish the renewal.",
  renewed: "This year's policy is in. Nothing left to do.",
  lost: "Closed Lost, or the date passed without a renewal.",
};

/** One stacked bar of the month's states. */
function StateBar({ counts, total, className }: { counts: AgentRenewals["counts"]; total: number; className?: string }) {
  return (
    <div className={cn("flex h-2 overflow-hidden rounded-full bg-muted", className)} aria-hidden>
      {total > 0
        ? RENEWAL_STATES.map((s) =>
            counts[s] > 0 ? <span key={s} className={STATE_STYLE[s].bar} style={{ width: `${(counts[s] / total) * 100}%` }} /> : null,
          )
        : null}
    </div>
  );
}

function RenewalItem({ row, showAgent, today }: { row: MonthlyRenewalRow; showAgent: boolean; today: string }) {
  const open = row.state === "due" || row.state === "overdue";
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 px-4 py-3 text-sm sm:grid-cols-[7.5rem_minmax(0,1fr)_auto]">
      <div className="row-span-2 sm:row-span-1">
        <p className="font-medium tabular-nums">{formatDate(row.due_date)}</p>
        {open ? <p className={cn("text-xs", STATE_STYLE[row.state].text)}>{dueIn(row.due_date, today)}</p> : null}
      </div>
      <div className="min-w-0">
        <LeadLink href={`/leads/${row.lead_id}`} className="font-medium hover:text-primary hover:underline">
          {row.client_name}
        </LeadLink>
        <p className="truncate text-xs text-muted-foreground">
          {[row.policy_product, row.sub_product_name, row.business_type, row.group_name, showAgent ? row.agent_name : null]
            .filter(Boolean)
            .join(" · ")}
        </p>
      </div>
      <div className="col-start-2 flex flex-wrap items-center gap-2 sm:col-start-3 sm:justify-end">
        {row.premium_inr ? <span className="text-xs tabular-nums text-muted-foreground">{inr(row.premium_inr)}</span> : null}
        {row.cycle === "open" ? <StatusBadge status={row.status as LeadStatus} /> : <span className="text-xs text-muted-foreground">{row.result}</span>}
        {open && row.poc_contact_number ? (
          <a
            href={`tel:${row.poc_contact_number}`}
            className="inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs hover:border-primary hover:text-primary"
            title={row.poc_name ? `Call ${row.poc_name}` : "Call the POC"}
          >
            <Phone className="size-3" />
            Call
          </a>
        ) : null}
      </div>
    </li>
  );
}

// Renewals this month (Ash, 2026-12-17): a checklist of every renewal date in
// a month. Agents see their own leads; admins see the team with a line per
// agent and can narrow to one. On the 1st each owner also gets the list in the
// bell and on WhatsApp (src/server/data/monthly-renewals.ts).
export default async function RenewalsPage({ searchParams }: PageProps<"/renewals">) {
  const { ctx, actor } = await requireSession();
  const admin = isAdmin(actor);
  const query = await searchParams;
  const today = todayInBusinessTz();
  const thisMonth = today.slice(0, 7);
  const asked = param(query.month);
  const month = isMonth(asked) ? asked : thisMonth;
  const businessParam = param(query.business);
  const business: BusinessType | null = businessParam === "Retail" || businessParam === "Corporate" ? businessParam : null;
  const agentParam = param(query.agent);
  const team = admin ? (await listTeam(ctx, actor)).filter((m) => m.is_active) : [];
  const agent = admin && (agentParam === "unassigned" || team.some((m) => m.id === agentParam)) ? agentParam : null;

  const report = await renewalsInMonth(ctx, actor, month, { business, agent }, today);
  const { totals } = report;
  const openCount = totals.counts.due + totals.counts.overdue + totals.counts.awaiting;
  const settled = progressOf(totals.counts);

  const href = (changes: { month?: string; business?: BusinessType | null; agent?: string | null }) => {
    const m = changes.month ?? month;
    const b = changes.business === undefined ? business : changes.business;
    const a = changes.agent === undefined ? agent : changes.agent;
    const params = new URLSearchParams();
    if (m !== thisMonth) params.set("month", m);
    if (b) params.set("business", b);
    if (a) params.set("agent", a);
    const qs = params.toString();
    return qs ? `${MONTHLY_RENEWALS_PATH}?${qs}` : MONTHLY_RENEWALS_PATH;
  };
  const exportParams = new URLSearchParams({ month });
  if (business) exportParams.set("business", business);
  if (agent) exportParams.set("agent", agent);
  const idByName = new Map(team.map((m) => [m.full_name, m.id]));
  const prev = shiftMonth(month, -1);
  const next = shiftMonth(month, 1);
  const whose = admin ? (agent ? (agent === "unassigned" ? "unassigned leads" : (team.find((m) => m.id === agent)?.full_name ?? "one agent")) : "the team") : "you";

  return (
    <>
      <PageHeader
        eyebrow="Renewals"
        title={`Renewals · ${monthLabel(month)}`}
        description={
          admin
            ? "Every renewal date in the month, per agent: what is renewed, what is still due and what slipped. Each agent gets their own list on the 1st."
            : "Every renewal of yours that falls in this month, open ones first. You also get this list in the bell and on WhatsApp on the 1st."
        }
        actions={
          <Button asChild variant="outline" size="sm">
            <a href={`${MONTHLY_RENEWALS_PATH}/export?${exportParams}`} download>
              <Download />
              Excel checklist
            </a>
          </Button>
        }
      />

      <div className="mb-4 flex flex-wrap items-center gap-2">
        <nav aria-label="Month" className="flex flex-wrap items-center gap-2">
          <Button asChild variant="outline" size="sm">
            <Link href={href({ month: prev })} rel="prev">
              <ChevronLeft />
              {monthLabel(prev)}
            </Link>
          </Button>
          <Button asChild variant="outline" size="sm">
            <Link href={href({ month: next })} rel="next">
              {monthLabel(next)}
              <ChevronRight />
            </Link>
          </Button>
          {month !== thisMonth ? (
            <Button asChild variant="ghost" size="sm">
              <Link href={href({ month: thisMonth })}>This month</Link>
            </Button>
          ) : null}
        </nav>
        <form method="get" className="flex flex-wrap items-center gap-2">
          {business ? <input type="hidden" name="business" value={business} /> : null}
          <input type="month" name="month" aria-label="Pick a month" defaultValue={month} className="h-8 rounded-md border bg-card px-2 text-sm" />
          {admin ? (
            <NativeSelect name="agent" size="sm" aria-label="Agent" defaultValue={agent ?? ""} className="w-44">
              <option value="">Whole team</option>
              {team.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.full_name}
                </option>
              ))}
              <option value="unassigned">Unassigned</option>
            </NativeSelect>
          ) : null}
          <Button type="submit" size="sm" variant="secondary">
            Show
          </Button>
        </form>
      </div>

      <div role="group" aria-label="Retail or Corporate" className="mb-4 inline-flex rounded-lg border bg-card p-1">
        {([null, "Retail", "Corporate"] as const).map((side) => (
          <Link
            key={side ?? "all"}
            href={href({ business: side })}
            aria-current={business === side ? "page" : undefined}
            className={cn(
              "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
              business === side ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {side ?? "All"}
          </Link>
        ))}
      </div>

      <div className="stagger mb-4 grid grid-cols-2 gap-4 md:grid-cols-4">
        <StatCard label="Renewals this month" value={totals.total} hint={`For ${whose}`} />
        <StatCard
          label="Still open"
          value={openCount}
          tone="brand"
          hint={totals.premium_open > 0 ? `${inr(totals.premium_open)} premium at stake` : undefined}
        />
        <StatCard label="Overdue" value={totals.counts.overdue} tone="urgent" quiet={totals.counts.overdue === 0} />
        <StatCard
          label="Renewed"
          value={totals.counts.renewed}
          tone="success"
          hint={totals.premium_renewed > 0 ? `${inr(totals.premium_renewed)} premium` : undefined}
        />
      </div>

      <section aria-label="Progress" className="surface mb-6 p-4">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 text-sm">
          <p className="font-medium">{settled}% settled</p>
          <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            {RENEWAL_STATES.map((s) => (
              <li key={s} className="inline-flex items-center gap-1.5">
                <span className={cn("size-2 rounded-full", STATE_STYLE[s].dot)} />
                {RENEWAL_STATE_LABEL[s]} <span className="tabular-nums">{totals.counts[s]}</span>
              </li>
            ))}
          </ul>
        </div>
        <StateBar counts={totals.counts} total={totals.total} />
      </section>

      {admin && !agent && report.agents.length > 0 ? (
        <section aria-labelledby="by-agent" className="mb-6">
          <h2 id="by-agent" className="mb-2 text-sm font-medium">
            By agent
          </h2>
          <div className="overflow-hidden rounded-2xl border bg-card shadow-card">
            <div className="overflow-x-auto">
              <table className="w-full min-w-[720px] text-sm">
                <thead className="border-b bg-muted/50 text-left text-xs font-medium text-muted-foreground">
                  <tr>
                    <th className="px-3 py-2.5">Agent</th>
                    <th className="px-3 py-2.5 text-right">Renewals</th>
                    {RENEWAL_STATES.map((s) => (
                      <th key={s} className="px-3 py-2.5 text-right">
                        {RENEWAL_STATE_LABEL[s]}
                      </th>
                    ))}
                    <th className="w-40 px-3 py-2.5">Settled</th>
                    <th className="px-3 py-2.5 text-right">Premium open</th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {report.agents.map((a) => {
                    const id = a.agent === "Unassigned" ? "unassigned" : idByName.get(a.agent);
                    return (
                      <tr key={a.agent}>
                        <td className="px-3 py-2.5 font-medium">
                          {id ? (
                            <Link href={href({ agent: id })} className="hover:text-primary hover:underline">
                              {a.agent}
                            </Link>
                          ) : (
                            a.agent
                          )}
                        </td>
                        <td className="px-3 py-2.5 text-right tabular-nums">{a.total}</td>
                        {RENEWAL_STATES.map((s) => (
                          <td key={s} className={cn("px-3 py-2.5 text-right tabular-nums", a.counts[s] > 0 && s === "overdue" && "text-urgent font-medium")}>
                            {a.counts[s] || <span className="text-muted-foreground">0</span>}
                          </td>
                        ))}
                        <td className="px-3 py-2.5">
                          <div className="flex items-center gap-2">
                            <StateBar counts={a.counts} total={a.total} className="flex-1" />
                            <span className="w-9 text-right text-xs tabular-nums text-muted-foreground">{progressOf(a.counts)}%</span>
                          </div>
                        </td>
                        <td className="px-3 py-2.5 text-right whitespace-nowrap tabular-nums">{inr(a.premium_open) || "-"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      ) : null}

      {report.rows.length === 0 ? (
        <p className="surface p-8 text-center text-sm text-muted-foreground">No renewals fall in {monthLabel(month)} for {whose}.</p>
      ) : (
        <div className="space-y-6">
          {RENEWAL_STATES.map((state) => {
            const rows = report.rows.filter((r) => r.state === state);
            if (rows.length === 0) return null;
            return (
              <section key={state} aria-labelledby={`state-${state}`}>
                <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h2 id={`state-${state}`} className="inline-flex items-center gap-2 text-sm font-medium">
                    <span className={cn("size-2 rounded-full", STATE_STYLE[state].dot)} />
                    {RENEWAL_STATE_LABEL[state]} <span className="tabular-nums text-muted-foreground">{rows.length}</span>
                  </h2>
                  <p className="text-xs text-muted-foreground">{SECTION_HINT[state]}</p>
                </div>
                <ul className={cn("divide-y overflow-hidden rounded-2xl border bg-card shadow-card", !OPEN_RENEWAL_STATES.includes(state) && "opacity-80")}>
                  {rows.map((row) => (
                    <RenewalItem key={`${row.lead_id}-${row.due_date}-${row.cycle}`} row={row} showAgent={admin} today={today} />
                  ))}
                </ul>
              </section>
            );
          })}
          {report.truncated ? <p className="text-xs text-muted-foreground">Showing the first 5,000 renewals.</p> : null}
        </div>
      )}
    </>
  );
}
