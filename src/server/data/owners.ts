import "server-only";

import { and, eq, inArray, or, sql, type SQL } from "drizzle-orm";

import { events, leadOwners, leads } from "../db/schema";
import { isAdmin, type Actor } from "./actor";
import type { DataContext } from "./context";

// Equal co-owners of a lead (Ash, 2026-12-10). A lead's owners are its
// assigned_agent_id (the first owner; null = unassigned) plus the rows in
// lead_owners. Every rule that asked "is this the agent's lead?" asks
// "is the agent one of its owners?" through these helpers.

/** SQL: the lead (leads table, unaliased) is owned by this person. */
export function ownedBy(userId: string): SQL {
  return or(
    eq(leads.assigned_agent_id, userId),
    sql`exists (select 1 from lead_owners lo where lo.lead_id = ${leads.id} and lo.user_id = ${userId})`,
  )!;
}

/** SQL for raw queries that alias leads: the lead `alias` is owned by this person. */
export function ownedByRaw(alias: string, userId: SQL | string): SQL {
  const who = typeof userId === "string" ? sql`${userId}` : userId;
  const table = sql.raw(alias);
  return sql`(${table}.assigned_agent_id = ${who} or exists (select 1 from lead_owners lo where lo.lead_id = ${table}.id and lo.user_id = ${who}))`;
}

/** The caller's lead scope: everything for admins, the leads they own for agents. */
export function leadScope(actor: Actor): SQL | undefined {
  return isAdmin(actor) ? undefined : ownedBy(actor.id);
}

/**
 * A person's calendar entries: their own tasks and meetings, plus every
 * renewal entry (made by the server) of a lead they co-own. Renewal entries
 * carry the first owner, so co-owners reach them through the lead.
 */
export function ownEvents(userId: string): SQL {
  return or(
    eq(events.assigned_agent_id, userId),
    and(
      eq(events.is_system_generated, true),
      sql`exists (select 1 from lead_owners lo where lo.lead_id = ${events.lead_id} and lo.user_id = ${userId})`,
    ),
  )!;
}

/** The caller's calendar scope: everything for admins, their own entries (see ownEvents) for agents. */
export function eventScope(actor: Actor): SQL | undefined {
  return isAdmin(actor) ? undefined : ownEvents(actor.id);
}

/**
 * SQL: the names of every owner of the lead `alias` (or the unaliased leads
 * table), first owner first, joined with ", "; null when unassigned.
 */
export function ownerNamesSql(alias?: string): SQL<string | null> {
  const id = alias ? sql.raw(`${alias}.id`) : sql`${leads.id}`;
  const first = alias ? sql.raw(`${alias}.assigned_agent_id`) : sql`${leads.assigned_agent_id}`;
  return sql<string | null>`(select group_concat(n, ', ') from (
    select p.full_name as n, 0 as k, '' as t from profiles p where p.id = ${first}
    union all
    select p.full_name, 1, lo.created_at from lead_owners lo join profiles p on p.id = lo.user_id where lo.lead_id = ${id}
    order by k, t))`;
}

/** Every owner of each lead, first owner first, co-owners by when they were added. */
export async function ownersOf(ctx: DataContext, leadIds: number[]): Promise<Map<number, string[]>> {
  const out = new Map<number, string[]>();
  const ids = [...new Set(leadIds)];
  if (ids.length === 0) return out;
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const [firsts, cos] = await ctx.db.batch([
      ctx.db.select({ id: leads.id, owner: leads.assigned_agent_id }).from(leads).where(inArray(leads.id, chunk)),
      ctx.db
        .select({ id: leadOwners.lead_id, owner: leadOwners.user_id })
        .from(leadOwners)
        .where(inArray(leadOwners.lead_id, chunk))
        .orderBy(leadOwners.created_at, leadOwners.user_id),
    ]);
    for (const row of firsts) out.set(row.id, row.owner ? [row.owner] : []);
    for (const row of cos) {
      const list = out.get(row.id);
      if (list && !list.includes(row.owner)) list.push(row.owner);
    }
  }
  return out;
}

/** Every owner of one lead (empty when unassigned). */
export async function ownersOfLead(ctx: DataContext, leadId: number): Promise<string[]> {
  return (await ownersOf(ctx, [leadId])).get(leadId) ?? [];
}

/** Whether this person is one of the lead's owners. */
export async function isOwner(ctx: DataContext, leadId: number, userId: string): Promise<boolean> {
  return (await ownersOfLead(ctx, leadId)).includes(userId);
}

/**
 * Select-list SQL: the lead's co-owner ids joined with "|" (null for none),
 * oldest first. `leads.id` is written out because Drizzle leaves a column of
 * the only table unqualified in a select list.
 */
export function coOwnerListSql(): SQL<string | null> {
  return sql<string | null>`(select group_concat(user_id, '|') from (
    select lo.user_id from lead_owners lo where lo.lead_id = leads.id order by lo.created_at, lo.user_id))`;
}

/** Every owner id of a row read with coOwnerListSql: the first owner, then the co-owners. */
export function ownerIdsOf(row: { assigned_agent_id: string | null; co_owner_list?: string | null }): string[] {
  if (!row.assigned_agent_id) return [];
  const co = row.co_owner_list ? row.co_owner_list.split("|").filter((id) => id && id !== row.assigned_agent_id) : [];
  return [row.assigned_agent_id, ...co];
}

/** Title start of the bell message a new lead owner gets; these also go to WhatsApp. */
export const OWNER_ALERT_PREFIX = "Lead owner:";
