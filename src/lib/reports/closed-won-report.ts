import { leadCode } from "@/lib/codes";
import { buildXlsx, type Cell, type Sheet } from "@/lib/xlsx";
import { summarizeClosings, type ClosedWonMonth, type ClosedWonRow, type ClosedWonTotals } from "@/server/data/closed-won-report";

// The Closed Won by month download (Admin > Closed Won by month): sheet 1 a
// dashboard of the month (all, Retail, Corporate side by side), sheet 2 every
// Retail closing, sheet 3 every Corporate closing.

export const VERIFICATION_LABELS: Record<string, string> = {
  verified: "Checked by AI",
  differences: "Checked, differences accepted",
  manual: "Checked by hand",
  not_checked: "Not checked",
  pending: "Waiting",
};

function listRows(list: ClosedWonRow[]): Cell[][] {
  const header: Cell[] = [
    "Closed on",
    "Client code",
    "Lead",
    "Client",
    "New / Renewal",
    "Corporate / Retail",
    "Product",
    "Sub-product",
    "Agent",
    "Insurer",
    "Policy number",
    "Policy start",
    "Policy end",
    "Premium (INR)",
    "Sum insured (INR)",
    "POC",
    "POC phone",
    "POC email",
    "Policy check",
    "Policy copy",
    "Status now",
  ];
  const rows: Cell[][] = list.map((r) => [
    r.transaction_date,
    r.client_code ?? "",
    leadCode(r.lead_id),
    r.client_name,
    r.kind === "renewal" ? "Renewal" : "New client",
    r.business_type,
    r.product,
    r.sub_product,
    r.agent_name ?? "Unassigned",
    r.insurer,
    r.policy_number,
    r.policy_start_date ?? "",
    r.policy_end_date ?? "",
    r.premium ?? "",
    r.sum_insured ?? "",
    r.poc_name,
    r.poc_contact_number,
    r.poc_email_id,
    VERIFICATION_LABELS[r.verification] ?? r.verification,
    r.has_policy_doc ? r.policy_doc_name || "Yes" : "Not uploaded",
    r.current_status,
  ]);
  return [header, ...rows];
}

const monthLabel = (month: string) =>
  new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`));

/** One line per value of `key`, counting closings for all, Retail and Corporate; biggest first. */
function breakdown(title: string, rows: ClosedWonRow[], key: (r: ClosedWonRow) => string, sortByKey = false): Cell[][] {
  const keys = [...new Set(rows.map(key))];
  const count = (k: string, business?: string) => rows.filter((r) => key(r) === k && (!business || r.business_type === business)).length;
  keys.sort(sortByKey ? (a, b) => a.localeCompare(b) : (a, b) => count(b) - count(a) || a.localeCompare(b));
  return [[], [title, "All", "Retail", "Corporate"], ...keys.map((k) => [k, count(k), count(k, "Retail"), count(k, "Corporate")])];
}

function dashboardRows(report: ClosedWonMonth): Cell[][] {
  const retail = report.rows.filter((r) => r.business_type === "Retail");
  const corporate = report.rows.filter((r) => r.business_type === "Corporate");
  const sides = [report.totals, summarizeClosings(retail), summarizeClosings(corporate)];
  const line = (label: string, value: (t: ClosedWonTotals) => number): Cell[] => [label, ...sides.map(value)];
  return [
    [`Closed Won · ${monthLabel(report.month)}`, "All", "Retail", "Corporate"],
    line("Closings (policies closed as Closed Won)", (t) => t.closings),
    line("New clients", (t) => t.newClients),
    line("Renewals", (t) => t.renewals),
    line("Premium (INR)", (t) => t.premium),
    line("Sum insured (INR)", (t) => t.sumInsured),
    line("Policy copies uploaded", (t) => t.withPolicyDoc),
    line("Policy checked (AI or by hand)", (t) => t.closings - t.notChecked),
    line("Not checked (set directly by an admin, or brought in by an import)", (t) => t.notChecked),
    ...breakdown("By close date", report.rows, (r) => r.transaction_date, true),
    ...breakdown("By product", report.rows, (r) => r.product),
    ...breakdown("By agent", report.rows, (r) => r.agent_name ?? "Unassigned"),
    ...breakdown("By policy check", report.rows, (r) => VERIFICATION_LABELS[r.verification] ?? r.verification),
  ];
}

export function closedWonSheets(report: ClosedWonMonth): Sheet[] {
  return [
    { name: "Dashboard", rows: dashboardRows(report), widths: [58, 14, 14, 14] },
    { name: "Retail", rows: listRows(report.rows.filter((r) => r.business_type === "Retail")) },
    { name: "Corporate", rows: listRows(report.rows.filter((r) => r.business_type === "Corporate")) },
  ];
}

export function closedWonXlsx(report: ClosedWonMonth): Uint8Array {
  return buildXlsx(closedWonSheets(report));
}
