import { leadCode } from "@/lib/codes";
import { RENEWAL_STATES, RENEWAL_STATE_LABEL, dueIn, monthLabel, progressOf } from "@/lib/monthly-renewals";
import { buildXlsx, type Cell, type Sheet } from "@/lib/xlsx";
import type { AgentRenewals, MonthlyRenewals } from "@/server/data/monthly-renewals";

import { istStamp } from "./monthly-report";

// "Renewals this month" as Excel: a Summary sheet (one line per agent, with
// progress and premium) and a Checklist sheet (every renewal in the month,
// open ones first) the agent can tick off.

const summaryLine = (a: AgentRenewals): Cell[] => [
  a.agent,
  a.total,
  ...RENEWAL_STATES.map((s) => a.counts[s]),
  `${progressOf(a.counts)}%`,
  a.premium_open,
  a.premium_renewed,
];

export function monthlyRenewalSheets(report: MonthlyRenewals, scope: string): Sheet[] {
  const summary: Cell[][] = [
    ["Agent", "Renewals", ...RENEWAL_STATES.map((s) => RENEWAL_STATE_LABEL[s]), "Settled", "Premium still open (₹)", "Premium renewed (₹)"],
    ...report.agents.map(summaryLine),
    summaryLine({ ...report.totals, agent: report.agents.length ? "All agents" : scope }),
    [],
    [`Renewal dates in ${monthLabel(report.month)} for ${scope}, as of ${istStamp(new Date().toISOString())} IST.`],
    ["Settled = renewed or lost. Overdue = the date passed with no policy yet."],
    ...(report.truncated ? [["Only the first 5,000 renewals are included."]] : []),
  ];
  const checklist: Cell[][] = [
    [
      "Done?",
      "State",
      "Renewal date",
      "When",
      "Client",
      "Group",
      "Product",
      "Sub-product",
      "Corporate / retail",
      "Status",
      "Agent",
      "Premium (₹)",
      "Insurer",
      "Policy no.",
      "Client code",
      "POC",
      "POC phone",
      "POC email",
      "Lead #",
    ],
    ...report.rows.map((r) => [
      r.state === "renewed" || r.state === "lost" ? "Yes" : "",
      RENEWAL_STATE_LABEL[r.state],
      r.due_date,
      r.state === "due" || r.state === "overdue" ? dueIn(r.due_date, report.today) : "",
      r.client_name,
      r.group_name,
      r.policy_product,
      r.sub_product_name,
      r.business_type,
      r.status,
      r.agent_name,
      r.premium_inr,
      r.insurer_name,
      r.policy_number,
      r.client_code,
      r.poc_name,
      r.poc_contact_number,
      r.poc_email_id,
      leadCode(r.lead_id),
    ]),
  ];
  return [
    { name: "Summary", rows: summary, widths: [28, 10, 10, 10, 16, 10, 10, 10, 22, 20] },
    { name: "Checklist", rows: checklist },
  ];
}

export function monthlyRenewalsXlsx(report: MonthlyRenewals, scope: string): Uint8Array {
  return buildXlsx(monthlyRenewalSheets(report, scope));
}
