import "server-only";

import { and, eq, getTableColumns, sql } from "drizzle-orm";

import { daysBetween, formatDate, todayInBusinessTz, businessDateOf } from "@/lib/dates";
import { AWAITING_POLICY_STATUS } from "@/lib/domain";

import { leads, notifications, profiles } from "../db/schema";
import type { DataContext } from "./context";
import { clientWithProduct } from "./milestones";
import { coOwnerListSql, ownerIdsOf } from "./owners";

// Deals won but still "Closed Awaiting Policy" (bug A6 in the 2026-12-10
// review): nothing chased them, because stale-lead checks skip every closed
// outcome. Once a day, a lead that has waited AWAITING_POLICY_NUDGE_DAYS for
// its policy reminds its owners (bell, and WhatsApp for people who turned it
// on), and again every AWAITING_POLICY_NUDGE_DAYS while it keeps waiting.

/** Days a lead waits for its policy before its owners are reminded, and between reminders. */
export const AWAITING_POLICY_NUDGE_DAYS = 7;
/** Title start of the reminder; these also go to WhatsApp. */
export const AWAITING_POLICY_ALERT_PREFIX = "Policy pending:";
/** Leads reminded per run; the rest wait for the next day. */
const NUDGE_BATCH = 200;

/**
 * Reminds the owners of every lead that has been Closed Awaiting Policy for
 * AWAITING_POLICY_NUDGE_DAYS or more and was not reminded in that time. An
 * unassigned lead (or one whose owners are all disabled) reminds every active
 * admin instead. Safe to run more than once a day. Returns notifications created.
 */
export async function nudgeAwaitingPolicy(ctx: DataContext, at: Date = new Date()): Promise<number> {
  const cutoff = new Date(at.getTime() - AWAITING_POLICY_NUDGE_DAYS * 86_400_000).toISOString();
  const waitingSince = sql<string>`coalesce(${leads.status_changed_at}, ${leads.updated_at})`;
  const [waiting, team] = await Promise.all([
    ctx.db
      .select({ ...getTableColumns(leads), waiting_since: waitingSince, co_owner_list: coOwnerListSql() })
      .from(leads)
      .where(
        and(
          eq(leads.status, AWAITING_POLICY_STATUS),
          sql`${waitingSince} <= ${cutoff}`,
          sql`not exists (select 1 from ${notifications} n where n.lead_id = "leads"."id"
            and n.title like ${`${AWAITING_POLICY_ALERT_PREFIX}%`} and n.created_at > ${cutoff})`,
        ),
      )
      .orderBy(waitingSince)
      .limit(NUDGE_BATCH),
    ctx.db.select({ id: profiles.id, role: profiles.role, is_active: profiles.is_active }).from(profiles),
  ]);
  if (waiting.length === 0) return 0;

  const active = new Set(team.filter((p) => p.is_active).map((p) => p.id));
  const admins = team.filter((p) => p.is_active && p.role === "ADMIN").map((p) => p.id);
  const today = todayInBusinessTz(at);
  const rows: (typeof notifications.$inferInsert)[] = [];
  for (const lead of waiting) {
    const owners = ownerIdsOf(lead).filter((id) => active.has(id));
    const recipients = owners.length > 0 ? owners : admins;
    const closedOn = businessDateOf(lead.waiting_since);
    const days = daysBetween(closedOn, today);
    const title = `${AWAITING_POLICY_ALERT_PREFIX} ${clientWithProduct(lead.client_name, lead.policy_product)}, closed ${days} days ago`;
    const body =
      `Closed Awaiting Policy since ${formatDate(closedOn)} and no policy has been uploaded yet. ` +
      "Upload the policy on the lead to finish the close." +
      (owners.length === 0 ? " This lead has no active owner." : "");
    for (const user_id of recipients) {
      rows.push({ user_id, kind: "other", title: title.slice(0, 300), body: body.slice(0, 2000), lead_id: lead.id, created_at: at.toISOString() });
    }
  }
  for (let i = 0; i < rows.length; i += 10) {
    await ctx.db.insert(notifications).values(rows.slice(i, i + 10));
  }
  return rows.length;
}
