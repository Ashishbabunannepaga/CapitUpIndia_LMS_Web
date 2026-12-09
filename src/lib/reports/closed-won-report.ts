import { leadCode } from "@/lib/codes";
import { buildXlsx, type Cell } from "@/lib/xlsx";
import type { ClosedWonMonth } from "@/server/data/closed-won-report";

// The Closed Won by month download (Admin > Closed Won by month).

export const VERIFICATION_LABELS: Record<string, string> = {
  verified: "Checked by AI",
  differences: "Checked, differences accepted",
  manual: "Checked by hand",
  not_checked: "Not checked",
  pending: "Waiting",
};

export function closedWonXlsx(report: ClosedWonMonth): Uint8Array {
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
  const rows: Cell[][] = report.rows.map((r) => [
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
  return buildXlsx([{ name: `Closed Won ${report.month}`, rows: [header, ...rows] }]);
}
