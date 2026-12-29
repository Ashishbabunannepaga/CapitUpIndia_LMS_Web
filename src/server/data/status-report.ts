import "server-only";

import { and, asc, eq, inArray, isNull, like, or, sql, type SQL } from "drizzle-orm";

import { addDays, todayInBusinessTz } from "@/lib/dates";
import { STATUS_GROUP, windowRange, type StatusReportFilters } from "@/lib/reports/status-report-filters";

import { companyGroups, events, leads, profiles } from "../db/schema";
import { isAdmin, type Actor } from "./actor";
import type { DataContext } from "./context";
import { leadScope, ownedBy, ownerNamesSql } from "./owners";
import { DONE_MILESTONE_PREFIX } from "./milestones";

// The "renewals by status" download on Calendar and Leads: every renewal due
// date on the calendar (this cycle's, and past years' kept as done entries)
// in the chosen window, with the lead's details, so admins see what was lost
// and what is still pending and can reassign. Agents get their own leads.

export const STATUS_REPORT_LIMIT = 5000;

export type StatusReportRow = {
  lead_id: number;
  due_date: string | null;
  /** What happened on that date: a past year's result ("Closed Lost", "Missed renewal", "Renewed"...), or Upcoming / Overdue. */
  result: string;
  /** "open": the lead's current renewal date; "closed": a past year's, kept on the calendar as done. */
  cycle: "open" | "closed";
  client_name: string;
  group_name: string | null;
  business_type: string;
  type: string;
  policy_product: string;
  sub_product_name: string;
  status: string;
  lost_reason: string;
  premium_inr: number | null;
  insurer_name: string;
  policy_number: string;
  client_code: string | null;
  agent_name: string;
  lead_source: string;
  poc_name: string;
  poc_designation: string;
  poc_contact_number: string;
  poc_email_id: string;
  poc2_name: string;
  poc2_contact_number: string;
  relationship_manager: string;
  notes: string;
  updated_at: string;
};

const STATUSES_OF: Record<string, string[]> = {
  pending: ["Prospect", "Quoted", "Follow-up"],
  awaiting: ["Closed Awaiting Policy"],
  won: ["Closed Won", "Auto Renewed"],
  lost: ["Closed Lost"],
};

export async function statusReport(
  ctx: DataContext,
  actor: Actor,
  filters: StatusReportFilters,
  today: string = todayInBusinessTz(),
  /** A date range (inclusive) in place of the filters' window, e.g. one calendar month. */
  dates?: { from: string; to: string },
): Promise<{ rows: StatusReportRow[]; truncated: boolean }> {
  const dueDate = sql<string>`case when ${events.milestone} = 'DUE' then ${leads.renewal_date} else substr(${events.milestone}, ${DONE_MILESTONE_PREFIX.length + 1}, 10) end`;
  const leadWhere: (SQL | undefined)[] = [
    leadScope(actor),
    filters.status ? inArray(leads.status, STATUSES_OF[filters.status] as never[]) : undefined,
    filters.business ? eq(leads.business_type, filters.business) : undefined,
    isAdmin(actor) && filters.agent ? (filters.agent === "unassigned" ? isNull(leads.assigned_agent_id) : ownedBy(filters.agent)) : undefined,
  ];
  const range = dates ?? windowRange(filters.window, today, addDays);
  const columns = {
    lead_id: leads.id,
    client_name: leads.client_name,
    group_name: companyGroups.name,
    business_type: leads.business_type,
    type: leads.type,
    policy_product: leads.policy_product,
    sub_product_name: leads.sub_product_name,
    status: leads.status,
    lost_reason: leads.lost_reason,
    premium_inr: leads.premium_inr,
    insurer_name: leads.insurer_name,
    policy_number: leads.policy_number,
    client_code: leads.client_code,
    agent_name: ownerNamesSql(),
    lead_source: leads.lead_source,
    poc_name: leads.poc_name,
    poc_designation: leads.poc_designation,
    poc_contact_number: leads.poc_contact_number,
    poc_email_id: leads.poc_email_id,
    poc2_name: leads.poc2_name,
    poc2_contact_number: leads.poc2_contact_number,
    relationship_manager: leads.relationship_manager,
    notes: leads.notes,
    updated_at: leads.updated_at,
  };
  const dueRows = await ctx.db
    .select({ ...columns, due_date: dueDate, milestone: events.milestone, title: events.title })
    .from(events)
    .innerJoin(leads, eq(leads.id, events.lead_id))
    .leftJoin(profiles, eq(profiles.id, leads.assigned_agent_id))
    .leftJoin(companyGroups, eq(companyGroups.id, leads.company_group_id))
    .where(
      and(
        eq(events.is_system_generated, true),
        or(eq(events.milestone, "DUE"), like(events.milestone, `${DONE_MILESTONE_PREFIX}%`)),
        ...leadWhere,
        range ? sql`${dueDate} between ${range.from} and ${range.to}` : undefined,
      ),
    )
    .orderBy(asc(dueDate), asc(leads.client_name_normalized))
    .limit(STATUS_REPORT_LIMIT + 1);

  // With no date window, leads without a renewal date are in the report too (at the end).
  const undated = range
    ? []
    : await ctx.db
        .select(columns)
        .from(leads)
        .leftJoin(profiles, eq(profiles.id, leads.assigned_agent_id))
        .leftJoin(companyGroups, eq(companyGroups.id, leads.company_group_id))
        .where(and(isNull(leads.renewal_date), ...leadWhere))
        .orderBy(asc(leads.client_name_normalized))
        .limit(STATUS_REPORT_LIMIT + 1);

  const rows: StatusReportRow[] = [
    ...dueRows.map(({ milestone, title, ...r }) => ({
      ...r,
      agent_name: r.agent_name ?? "Unassigned",
      cycle: milestone === "DUE" ? ("open" as const) : ("closed" as const),
      result:
        milestone === "DUE"
          ? r.due_date && r.due_date < today
            ? STATUS_GROUP[r.status] === "won" || STATUS_GROUP[r.status] === "lost"
              ? r.status
              : "Overdue"
            : "Upcoming"
          : (title.split(":")[0] ?? "Done"),
    })),
    ...undated.map((r) => ({ ...r, agent_name: r.agent_name ?? "Unassigned", due_date: null, cycle: "open" as const, result: "No renewal date" })),
  ];
  return { rows: rows.slice(0, STATUS_REPORT_LIMIT), truncated: rows.length > STATUS_REPORT_LIMIT };
}
