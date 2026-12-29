import { buildXlsx, type Cell } from "@/lib/xlsx";
import type { RegisterRow } from "@/server/data/daily-updates";

// Admin > Daily updates download: the sent updates as the old Excel Daily
// Register (the same 12 columns, in the same order), one row per line, plus
// the label the agent used and whether the update was on time.

export const REGISTER_HEADER = [
  "Log / Work Date",
  "Employee Name",
  "Client Name",
  "Policy Type",
  "Insurer Name",
  "Agent Name & Code",
  "Policy Progress",
  "Policy Start Date",
  "Policy End Date",
  "Policy Number",
  "Gross Premium (₹)",
  "Next Follow-Up & Remarks",
  "Label",
  "Update",
] as const;

export function dailyRegisterXlsx(rows: RegisterRow[]): Uint8Array {
  const body: Cell[][] = rows.map((r) => [
    r.date,
    r.employee,
    r.client,
    r.policy_type,
    r.insurer,
    r.partner_agent,
    r.progress,
    r.policy_start,
    r.policy_end,
    r.policy_number,
    r.premium,
    r.remarks,
    r.label,
    r.status,
  ]);
  return buildXlsx([{ name: "Daily Register", rows: [[...REGISTER_HEADER], ...body], widths: [14, 18, 28, 16, 18, 18, 30, 14, 14, 18, 16, 48, 22, 14] }]);
}
