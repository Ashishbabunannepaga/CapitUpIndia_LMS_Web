import type { Metadata } from "next";
import Link from "next/link";
import { ChevronLeft, ChevronRight, Download, FileText } from "lucide-react";

import { StatCard } from "@/components/analytics/charts";
import { PageHeader } from "@/components/app-shell/page-header";
import { StatusBadge } from "@/components/leads/lead-badges";
import { LeadLink } from "@/components/leads/lead-link";
import { Button } from "@/components/ui/button";
import { requireSession } from "@/lib/auth";
import { leadCode } from "@/lib/codes";
import type { LeadStatus } from "@/lib/database.types";
import { formatDate } from "@/lib/dates";
import { VERIFICATION_LABELS } from "@/lib/reports/closed-won-report";
import { cn } from "@/lib/utils";
import { closedWonInMonth, currentMonth, isMonth, shiftMonth } from "@/server/data/closed-won-report";

export const metadata: Metadata = { title: "Closed Won by month" };

const param = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";
const inr = (n: number | null) => (n === null ? "" : `₹${n.toLocaleString("en-IN", { maximumFractionDigits: 0 })}`);
const monthLabel = (month: string) =>
  new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`));

// Every policy closed as Closed Won in a month (Ash, 2026-12-09, for Satish):
// the count card on My Day opens this page. The admin layout requires an
// admin; closedWonInMonth checks again. Policy copies download through the
// lead's existing policy route.
export default async function ClosedWonPage({ searchParams }: PageProps<"/admin/closed-won">) {
  const { ctx, actor } = await requireSession();
  const query = await searchParams;
  const thisMonth = currentMonth();
  const asked = param(query.month);
  const month = isMonth(asked) && asked <= thisMonth ? asked : thisMonth;
  const report = await closedWonInMonth(ctx, actor, month);
  const { totals, rows } = report;
  const prev = shiftMonth(month, -1);
  const next = shiftMonth(month, 1);

  return (
    <>
      <PageHeader
        eyebrow="Admin"
        title={`Closed Won · ${monthLabel(month)}`}
        description="Every policy closed as Closed Won this month: new clients and renewals, dated by the day the deal was done, with the policy copy where one was uploaded."
        actions={
          <Button asChild variant="outline" size="sm">
            <a href={`/admin/closed-won/export?month=${month}`} download>
              <Download />
              Excel
            </a>
          </Button>
        }
      />

      <nav aria-label="Month" className="mb-4 flex flex-wrap items-center gap-2">
        <Button asChild variant="outline" size="sm">
          <Link href={`/admin/closed-won?month=${prev}`} rel="prev">
            <ChevronLeft />
            {monthLabel(prev)}
          </Link>
        </Button>
        <form method="get" className="flex items-center gap-2">
          <input
            type="month"
            name="month"
            aria-label="Pick a month"
            defaultValue={month}
            max={thisMonth}
            className="h-8 rounded-md border bg-card px-2 text-sm"
          />
          <Button type="submit" size="sm" variant="secondary">
            Show
          </Button>
        </form>
        {month < thisMonth ? (
          <Button asChild variant="outline" size="sm">
            <Link href={`/admin/closed-won?month=${next}`} rel="next">
              {monthLabel(next)}
              <ChevronRight />
            </Link>
          </Button>
        ) : null}
        {month !== thisMonth ? (
          <Button asChild variant="ghost" size="sm">
            <Link href="/admin/closed-won">This month</Link>
          </Button>
        ) : null}
      </nav>

      <div className="stagger mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
        <StatCard label="Closed Won" value={totals.closings} tone="success" quiet={totals.closings === 0} />
        <StatCard label="New clients · Renewals" value={`${totals.newClients} · ${totals.renewals}`} />
        <StatCard label="Premium" value={inr(totals.premium) || "₹0"} tone="gold" />
        <StatCard label="Policy copies uploaded" value={`${totals.withPolicyDoc} of ${totals.closings}`} />
      </div>

      <div className="overflow-hidden rounded-2xl border bg-card shadow-card">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[1100px] text-sm">
            <thead className="border-b bg-muted/50 text-left text-xs font-medium text-muted-foreground">
              <tr>
                <th className="px-4 py-3">Closed on</th>
                <th className="px-4 py-3">Client</th>
                <th className="px-4 py-3">Product</th>
                <th className="px-4 py-3">Agent</th>
                <th className="px-4 py-3">Insurer · Policy no.</th>
                <th className="px-4 py-3">Policy period</th>
                <th className="px-4 py-3 text-right">Premium</th>
                <th className="px-4 py-3 text-right">Sum insured</th>
                <th className="px-4 py-3">POC</th>
                <th className="px-4 py-3">Status now</th>
                <th className="px-4 py-3">Policy copy</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={11} className="px-4 py-10 text-center text-sm text-muted-foreground">
                    No policies closed as Closed Won in {monthLabel(month)} yet.
                  </td>
                </tr>
              ) : (
                rows.map((r) => (
                  <tr key={r.transaction_id} className="align-top">
                    <td className="px-4 py-3 whitespace-nowrap tabular-nums">{formatDate(r.transaction_date)}</td>
                    <td className="max-w-64 px-4 py-3">
                      <LeadLink href={`/leads/${r.lead_id}`} className="font-medium hover:text-primary hover:underline">
                        {r.client_name}
                      </LeadLink>
                      <span className="block text-xs text-muted-foreground tabular-nums">
                        {[r.client_code, leadCode(r.lead_id)].filter(Boolean).join(" · ")}
                      </span>
                      <span
                        className={cn(
                          "mt-1 inline-block rounded px-1.5 py-0.5 text-[11px] font-medium",
                          r.kind === "renewal" ? "bg-sky-50 text-sky-700" : "bg-emerald-50 text-emerald-700",
                        )}
                      >
                        {r.kind === "renewal" ? "Renewal" : "New client"}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      {r.product}
                      <span className="block text-xs text-muted-foreground">
                        {[r.business_type, r.sub_product].filter(Boolean).join(" · ")}
                      </span>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">{r.agent_name ?? <span className="text-muted-foreground">Unassigned</span>}</td>
                    <td className="max-w-56 px-4 py-3">
                      {r.insurer || <span className="text-muted-foreground">-</span>}
                      {r.policy_number ? <span className="block text-xs break-all text-muted-foreground">{r.policy_number}</span> : null}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap tabular-nums">
                      {r.policy_start_date || r.policy_end_date ? (
                        <>
                          {formatDate(r.policy_start_date)} – {formatDate(r.policy_end_date)}
                        </>
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                      <span className="block text-xs text-muted-foreground">{VERIFICATION_LABELS[r.verification] ?? r.verification}</span>
                    </td>
                    <td className="px-4 py-3 text-right whitespace-nowrap tabular-nums">{inr(r.premium) || "-"}</td>
                    <td className="px-4 py-3 text-right whitespace-nowrap tabular-nums">{inr(r.sum_insured) || "-"}</td>
                    <td className="max-w-52 px-4 py-3">
                      {r.poc_name || <span className="text-muted-foreground">-</span>}
                      {r.poc_contact_number ? (
                        <a href={`tel:${r.poc_contact_number}`} className="block text-xs text-muted-foreground hover:text-primary">
                          {r.poc_contact_number}
                        </a>
                      ) : null}
                      {r.poc_email_id ? <span className="block text-xs break-all text-muted-foreground">{r.poc_email_id}</span> : null}
                    </td>
                    <td className="px-4 py-3">
                      <StatusBadge status={r.current_status as LeadStatus} />
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      {r.has_policy_doc ? (
                        <a
                          href={`/leads/${r.lead_id}/policy?t=${r.transaction_id}`}
                          download
                          className="inline-flex items-center gap-1.5 text-xs font-medium text-primary hover:underline"
                          title={r.policy_doc_name}
                        >
                          <FileText className="size-3.5" />
                          Download
                        </a>
                      ) : (
                        <span className="text-xs text-muted-foreground">Not uploaded</span>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
