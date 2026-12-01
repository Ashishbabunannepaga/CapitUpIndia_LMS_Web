import { leadCode } from "@/lib/codes";
import { buildXlsx, type Cell, type Sheet } from "@/lib/xlsx";
import type { StatusReportRow } from "@/server/data/status-report";

import { istStamp } from "./monthly-report";
import { REPORT_STATUSES, REPORT_WINDOWS, STATUS_GROUP, type StatusReportFilters } from "./status-report-filters";

// The "renewals by status" workbook: a Summary (status by corporate/retail,
// then each agent's pending, won and lost with a win rate, for corporate and
// retail apart) and one sheet of full lead details per status group.

const GROUPS = [
  { key: "pending", sheet: "Pending", label: "Pending" },
  { key: "awaiting", sheet: "Awaiting policy", label: "Awaiting policy" },
  { key: "won", sheet: "Won", label: "Won" },
  { key: "lost", sheet: "Lost", label: "Lost" },
] as const;
type GroupKey = (typeof GROUPS)[number]["key"];

const DETAIL_HEADER = [
  "Renewal / due date", "Result on that date", "Company", "Group of companies", "Corporate / retail", "Cover / sub-product", "Product",
  "New / renewal", "Current status", "Lost reason", "Agent", "Premium (₹)", "Insurer", "Policy number", "Client code", "Lead code",
  "Lead source", "POC", "POC designation", "POC phone", "POC email", "POC 2", "POC 2 phone", "RM", "Notes", "Last updated (IST)",
];

function detail(r: StatusReportRow): Cell[] {
  return [
    r.due_date ?? "", r.result, r.client_name, r.group_name ?? "", r.business_type, r.sub_product_name, r.policy_product,
    r.type, r.status, r.lost_reason, r.agent_name, r.premium_inr ?? "", r.insurer_name, r.policy_number, r.client_code ?? "", leadCode(r.lead_id),
    r.lead_source, r.poc_name, r.poc_designation, r.poc_contact_number, r.poc_email_id, r.poc2_name, r.poc2_contact_number,
    r.relationship_manager, r.notes.slice(0, 2000), istStamp(r.updated_at),
  ];
}

type Counts = Record<GroupKey, number>;
const zero = (): Counts => ({ pending: 0, awaiting: 0, won: 0, lost: 0 });
const total = (c: Counts) => c.pending + c.awaiting + c.won + c.lost;
const winRate = (c: Counts) => (c.won + c.lost > 0 ? `${Math.round((c.won / (c.won + c.lost)) * 100)}%` : "");

function agentTable(title: string, rows: StatusReportRow[]): Cell[][] {
  const byAgent = new Map<string, Counts>();
  for (const r of rows) {
    const c = byAgent.get(r.agent_name) ?? zero();
    c[STATUS_GROUP[r.status] ?? "pending"]++;
    byAgent.set(r.agent_name, c);
  }
  const all = zero();
  const out: Cell[][] = [[title], ["Agent", "Pending", "Awaiting policy", "Won", "Lost", "Total", "Win rate (won ÷ won + lost)"]];
  for (const [agent, c] of [...byAgent.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    out.push([agent, c.pending, c.awaiting, c.won, c.lost, total(c), winRate(c)]);
    for (const g of GROUPS) all[g.key] += c[g.key];
  }
  out.push(["All agents", all.pending, all.awaiting, all.won, all.lost, total(all), winRate(all)]);
  return out;
}

export function statusReportSheets(
  rows: StatusReportRow[],
  filters: StatusReportFilters,
  meta: { generatedAt: string; agentLabel: string; truncated: boolean },
): Sheet[] {
  const businessLabel = filters.business ?? "Corporate and retail";
  const summary: Cell[][] = [
    ["CapitUp LMS · Renewals by status"],
    [`When: ${REPORT_WINDOWS[filters.window]}`],
    [`Status: ${REPORT_STATUSES[filters.status]}`],
    [`Type: ${businessLabel}`],
    [`Agent: ${meta.agentLabel}`],
    [`Made ${istStamp(meta.generatedAt)} IST · ${rows.length} row${rows.length === 1 ? "" : "s"}${meta.truncated ? " (cut at the row limit: narrow the filters)" : ""}`],
    [],
    ["Status", "Corporate", "Retail", "Total"],
  ];
  for (const g of GROUPS) {
    const inGroup = rows.filter((r) => (STATUS_GROUP[r.status] ?? "pending") === g.key);
    summary.push([g.label, inGroup.filter((r) => r.business_type === "Corporate").length, inGroup.filter((r) => r.business_type === "Retail").length, inGroup.length]);
  }
  summary.push(["Total", rows.filter((r) => r.business_type === "Corporate").length, rows.filter((r) => r.business_type === "Retail").length, rows.length]);
  summary.push([]);
  if (filters.business !== "Retail") summary.push(...agentTable("Corporate, by agent", rows.filter((r) => r.business_type === "Corporate")), []);
  if (filters.business !== "Corporate") summary.push(...agentTable("Retail, by agent", rows.filter((r) => r.business_type === "Retail")), []);
  summary.push(["Each status has its own sheet with the full lead details. One row per renewal date: last year's lost or missed dates stay on the calendar, so a lead can appear for last year and this year."]);

  const sheets: Sheet[] = [{ name: "Summary", rows: summary, widths: [34, 12, 16, 10, 10, 10, 26] }];
  for (const g of GROUPS) {
    if (filters.status && filters.status !== g.key) continue;
    const inGroup = rows.filter((r) => (STATUS_GROUP[r.status] ?? "pending") === g.key);
    sheets.push({ name: g.sheet, rows: [DETAIL_HEADER, ...inGroup.map(detail)] });
  }
  return sheets;
}

export function statusReportXlsx(...args: Parameters<typeof statusReportSheets>): Uint8Array {
  return buildXlsx(statusReportSheets(...args));
}
