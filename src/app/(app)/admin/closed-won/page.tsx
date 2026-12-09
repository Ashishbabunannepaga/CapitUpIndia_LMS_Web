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
import {
  closedWonInMonth,
  currentMonth,
  filterByBusiness,
  isMonth,
  parseBusinessFilter,
  shiftMonth,
  summarizeClosings,
  type BusinessFilter,
} from "@/server/data/closed-won-report";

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
  const business = parseBusinessFilter(param(query.business));
  const report = await closedWonInMonth(ctx, actor, month);
  const rows = filterByBusiness(report.rows, business);
  const totals = summarizeClosings(rows);
  const prev = shiftMonth(month, -1);
  const next = shiftMonth(month, 1);
  const href = (m: string, b: BusinessFilter = business) => {
    const params = new URLSearchParams();
    if (m !== thisMonth) params.set("month", m);
    if (b) params.set("business", b);
    const qs = params.toString();
    return qs ? `/admin/closed-won?${qs}` : "/admin/closed-won";
  };
  const sides: { label: string; value: BusinessFilter; count: number }[] = [
    { label: "All", value: null, count: report.rows.length },
    { label: "Retail", value: "Retail", count: filterByBusiness(report.rows, "Retail").length },
    { label: "Corporate", value: "Corporate", count: filterByBusiness(report.rows, "Corporate").length },
  ];
  const which = business ? `${business.toLowerCase()} ` : "";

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
              Excel (dashboard, retail, corporate)
            </a>
          </Button>
        }
      />

      <nav aria-label="Month" className="mb-4 flex flex-wrap items-center gap-2">
        <Button asChild variant="outline" size="sm">
          <Link href={href(prev)} rel="prev">
            <ChevronLeft />
            {monthLabel(prev)}
          </Link>
        </Button>
        <form method="get" className="flex items-center gap-2">
          {business ? <input type="hidden" name="business" value={business} /> : null}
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
            <Link href={href(next)} rel="next">
              {monthLabel(next)}
              <ChevronRight />
            </Link>
          </Button>
        ) : null}
        {month !== thisMonth ? (
          <Button asChild variant="ghost" size="sm">
            <Link href={href(thisMonth)}>This month</Link>
          </Button>
        ) : null}
      </nav>

      <div role="group" aria-label="Retail or Corporate" className="mb-4 inline-flex rounded-lg border bg-card p-1">
        {sides.map((side) => (
          <Link
            key={side.label}
            href={href(month, side.value)}
            aria-current={business === side.value ? "page" : undefined}
            className={cn(
              "rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
              business === side.value ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {side.label} <span className="tabular-nums opacity-80">{side.count}</span>
          </Link>
        ))}
      </div>

      <div className="stagger mb-6 grid grid-cols-2 gap-4 md:grid-cols-4">
        <StatCard label="Closed Won" value={totals.closings} tone="success" quiet={totals.closings === 0} />
        <StatCard label="New clients · Renewals" value={`${totals.newClients} · ${totals.renewals}`} />
        <StatCard label="Premium" value={inr(totals.premium) || "₹0"} tone="gold" />
        <StatCard label="Policy copies uploaded" value={`${totals.withPolicyDoc} of ${totals.closings}`} />
      </div>

      {/* Phones: one card per closing; wider screens get the table. */}
      <ul className="space-y-3 md:hidden">
        {rows.length === 0 ? (
          <li className="surface p-6 text-center text-sm text-muted-foreground">No {which}policies closed as Closed Won in {monthLabel(month)} yet.</li>
        ) : (
          rows.map((r) => (
            <li key={r.transaction_id} className="surface space-y-2 p-4 text-sm">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <LeadLink href={`/leads/${r.lead_id}`} className="font-medium hover:text-primary hover:underline">
                    {r.client_name}
                  </LeadLink>
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {[r.client_code, leadCode(r.lead_id)].filter(Boolean).join(" · ")}
                  </p>
                </div>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{formatDate(r.transaction_date)}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <StatusBadge status={r.current_status as LeadStatus} />
                <span
                  className={cn(
                    "rounded px-1.5 py-0.5 text-[11px] font-medium",
                    r.kind === "renewal" ? "bg-sky-50 text-sky-700" : "bg-emerald-50 text-emerald-700",
                  )}
                >
                  {r.kind === "renewal" ? "Renewal" : "New client"}
                </span>
              </div>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
                <dt className="text-muted-foreground">Product</dt>
                <dd>{[r.product, r.business_type, r.sub_product].filter(Boolean).join(" · ")}</dd>
                <dt className="text-muted-foreground">Agent</dt>
                <dd>{r.agent_name ?? "Unassigned"}</dd>
                <dt className="text-muted-foreground">Policy</dt>
                <dd className="break-words">
                  {[r.insurer, r.policy_number].filter(Boolean).join(" · ") || "Not recorded"}
                  {r.policy_start_date || r.policy_end_date ? (
                    <span className="block tabular-nums">
                      {formatDate(r.policy_start_date)} – {formatDate(r.policy_end_date)}
                    </span>
                  ) : null}
                  <span className="block text-muted-foreground">{VERIFICATION_LABELS[r.verification] ?? r.verification}</span>
                </dd>
                <dt className="text-muted-foreground">Premium</dt>
                <dd className="tabular-nums">
                  {inr(r.premium) || "-"}
                  {r.sum_insured !== null ? <span className="text-muted-foreground"> · SI {inr(r.sum_insured)}</span> : null}
                </dd>
                <dt className="text-muted-foreground">POC</dt>
                <dd className="break-words">
                  {r.poc_name || "-"}
                  {r.poc_contact_number ? (
                    <a href={`tel:${r.poc_contact_number}`} className="block text-primary tabular-nums">
                      {r.poc_contact_number}
                    </a>
                  ) : null}
                </dd>
              </dl>
              {r.has_policy_doc ? (
                <Button asChild variant="outline" size="sm" className="w-full">
                  <a href={`/leads/${r.lead_id}/policy?t=${r.transaction_id}`} download title={r.policy_doc_name}>
                    <FileText />
                    Download policy
                  </a>
                </Button>
              ) : (
                <p className="text-xs text-muted-foreground">Policy copy not uploaded</p>
              )}
            </li>
          ))
        )}
      </ul>

      <div className="hidden overflow-hidden rounded-2xl border bg-card shadow-card md:block">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[980px] text-sm">
            <thead className="border-b bg-muted/50 text-left text-xs font-medium text-muted-foreground">
              <tr>
                <th className="px-3 py-3">Closed on</th>
                <th className="px-3 py-3">Client</th>
                <th className="px-3 py-3">Product</th>
                <th className="px-3 py-3">Agent</th>
                <th className="px-3 py-3">Policy</th>
                <th className="px-3 py-3 text-right">Premium · Sum insured</th>
                <th className="px-3 py-3">POC</th>
                <th className="px-3 py-3">Policy copy</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-sm text-muted-foreground">
                    No {which}policies closed as Closed Won in {monthLabel(month)} yet.
                  </td>
                </tr>
              ) : (
                rows.map((r) => (
                  <tr key={r.transaction_id} className="align-top">
                    <td className="px-3 py-3 whitespace-nowrap">
                      <span className="tabular-nums">{formatDate(r.transaction_date)}</span>
                      <StatusBadge status={r.current_status as LeadStatus} className="mt-1.5 flex w-fit" />
                    </td>
                    <td className="max-w-60 px-3 py-3">
                      <LeadLink href={`/leads/${r.lead_id}`} className="font-medium hover:text-primary hover:underline">
                        {r.client_name}
                      </LeadLink>
                      {r.client_code ? <span className="block text-xs whitespace-nowrap text-muted-foreground tabular-nums">{r.client_code}</span> : null}
                      <span className="block text-xs whitespace-nowrap text-muted-foreground tabular-nums">{leadCode(r.lead_id)}</span>
                      <span
                        className={cn(
                          "mt-1 inline-block rounded px-1.5 py-0.5 text-[11px] font-medium",
                          r.kind === "renewal" ? "bg-sky-50 text-sky-700" : "bg-emerald-50 text-emerald-700",
                        )}
                      >
                        {r.kind === "renewal" ? "Renewal" : "New client"}
                      </span>
                    </td>
                    <td className="px-3 py-3">
                      {r.product}
                      <span className="block text-xs text-muted-foreground">
                        {[r.business_type, r.sub_product].filter(Boolean).join(" · ")}
                      </span>
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap">{r.agent_name ?? <span className="text-muted-foreground">Unassigned</span>}</td>
                    <td className="max-w-64 px-3 py-3">
                      {r.insurer || <span className="text-muted-foreground">Insurer not recorded</span>}
                      {r.policy_number ? <span className="block text-xs break-all text-muted-foreground">{r.policy_number}</span> : null}
                      {r.policy_start_date || r.policy_end_date ? (
                        <span className="block text-xs whitespace-nowrap tabular-nums">
                          {formatDate(r.policy_start_date)} – {formatDate(r.policy_end_date)}
                        </span>
                      ) : null}
                      <span className="block text-xs text-muted-foreground">{VERIFICATION_LABELS[r.verification] ?? r.verification}</span>
                    </td>
                    <td className="px-3 py-3 text-right whitespace-nowrap tabular-nums">
                      {inr(r.premium) || "-"}
                      <span className="block text-xs text-muted-foreground">{r.sum_insured === null ? "" : `SI ${inr(r.sum_insured)}`}</span>
                    </td>
                    <td className="max-w-48 px-3 py-3">
                      {r.poc_name || <span className="text-muted-foreground">-</span>}
                      {r.poc_contact_number ? (
                        <a href={`tel:${r.poc_contact_number}`} className="block text-xs text-muted-foreground tabular-nums hover:text-primary">
                          {r.poc_contact_number}
                        </a>
                      ) : null}
                      {r.poc_email_id ? (
                        <a href={`mailto:${r.poc_email_id}`} title={r.poc_email_id} className="block truncate text-xs text-muted-foreground hover:text-primary">
                          {r.poc_email_id}
                        </a>
                      ) : null}
                    </td>
                    <td className="px-3 py-3 whitespace-nowrap">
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
