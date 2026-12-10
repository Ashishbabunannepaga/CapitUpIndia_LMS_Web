import "server-only";

import { and, asc, count, eq, inArray, ne, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";

import { normalizeCompanyName } from "@/lib/company-name";

import { COMPANY_GROUP_KINDS, companyGroups, leads, profiles } from "../db/schema";
import { isAdmin, type Actor } from "./actor";
import { auditInsert } from "./audit";
import type { DataContext } from "./context";
import { coOwnerListSql, isOwner, leadScope, ownerIdsOf, ownerNamesSql } from "./owners";
import { AccessDeniedError, InvalidInputError } from "./errors";
import { leadChangeStatements, runLeadBatch } from "./leads";

// Groups of sister companies (Navami Ventures, Nivaas, Essen and Susan under
// Navanavami Consulting) and families (relatives who each hold policies, or a
// family that owns several companies: kind "family"). A group is a name (and, when the parent company is
// in the CRM too, its lead as the main company); companies join it through
// leads.company_group_id, with all their policy cards. Anyone can create a
// group or put a lead they may edit into one, so agents can group while
// adding a lead. Group names are visible to the whole team (they are picked
// from a list); a member company someone else handles shows only its name
// and owner, as duplicate warnings do.

const NOT_FOUND = "That group no longer exists.";

export type CompanyGroupKind = (typeof COMPANY_GROUP_KINDS)[number];

/** "company" unless the value is exactly one of the kinds. */
export function parseGroupKind(value: unknown): CompanyGroupKind {
  return (COMPANY_GROUP_KINDS as readonly unknown[]).includes(value) ? (value as CompanyGroupKind) : "company";
}

export type CompanyGroupChoice = { id: number; name: string; kind: CompanyGroupKind; companies: number };

export type CompanyGroupMember = {
  lead_id: number;
  /** The company's policy cards share it (leads.account_id); a single-card company uses its own id. */
  company_key: number;
  client_name: string;
  policy_product: string;
  sub_product_name: string;
  status: string;
  renewal_date: string | null;
  assigned_agent_name: string;
  /** False when the caller does not handle it: name, product and owner only. */
  visible: boolean;
};

export type CompanyGroupView = {
  id: number;
  name: string;
  kind: CompanyGroupKind;
  main_lead_id: number | null;
  can_manage: boolean;
  members: CompanyGroupMember[];
};

function tidyName(name: unknown): string {
  const value = String(name ?? "").replace(/\s+/g, " ").trim();
  if (!value) throw new InvalidInputError("Enter the group's name, for example the parent company.");
  if (value.length > 200) throw new InvalidInputError("Keep the group name under 200 characters.");
  return value;
}

/** Every group, A to Z, with how many companies are in it. For the pickers on the lead form. */
export async function listCompanyGroups(ctx: DataContext, actor: Actor): Promise<CompanyGroupChoice[]> {
  void actor;
  const rows = await ctx.db
    .select({
      id: companyGroups.id,
      name: companyGroups.name,
      kind: companyGroups.kind,
      companies: sql<number>`(select count(distinct coalesce(l.account_id, l.id)) from leads l where l.company_group_id = company_groups.id)`,
    })
    .from(companyGroups)
    .orderBy(asc(companyGroups.name_normalized));
  return rows.map((r) => ({ ...r, companies: Number(r.companies) }));
}

/**
 * The group with this name (ignoring case and "Pvt Ltd"-style endings),
 * created if it is new, as a group of companies or a family. An existing
 * group keeps its kind. Returns its id.
 */
export async function ensureCompanyGroup(ctx: DataContext, actor: Actor, name: unknown, kind: unknown = "company"): Promise<number> {
  const clean = tidyName(name);
  const normalized = normalizeCompanyName(clean) || clean.toLowerCase();
  const existing = await ctx.db.query.companyGroups.findFirst({ where: eq(companyGroups.name_normalized, normalized) });
  if (existing) return existing.id;
  const stamp = new Date().toISOString();
  const row = { name: clean, name_normalized: normalized, kind: parseGroupKind(kind), created_by: actor.id, created_at: stamp, updated_at: stamp };
  const [inserted] = await ctx.db.batch([
    ctx.db.insert(companyGroups).values(row).onConflictDoNothing().returning({ id: companyGroups.id }),
    auditInsert(ctx, actor, "company_groups", sql`(select cast(id as text) from company_groups where name_normalized = ${normalized})`, "INSERT", null, row),
  ]);
  if (inserted[0]) return inserted[0].id;
  // Someone created it at the same moment.
  const again = await ctx.db.query.companyGroups.findFirst({ where: eq(companyGroups.name_normalized, normalized) });
  if (!again) throw new InvalidInputError("Could not create that group. Try again.");
  return again.id;
}

async function findGroup(ctx: DataContext, groupId: number) {
  const group = Number.isInteger(groupId) ? await ctx.db.query.companyGroups.findFirst({ where: eq(companyGroups.id, groupId) }) : null;
  if (!group) throw new InvalidInputError(NOT_FOUND);
  return group;
}

/**
 * Puts the lead's company (all its policy cards the caller may edit) into a
 * group, or takes it out (null). `main` makes this company the group's
 * parent. Agents can group only leads they handle.
 */
export async function setLeadCompanyGroup(
  ctx: DataContext,
  actor: Actor,
  leadId: number,
  groupId: number | null,
  opts: { main?: boolean } = {},
): Promise<void> {
  const scope = leadScope(actor);
  const lead = await ctx.db.query.leads.findFirst({ where: and(eq(leads.id, leadId), scope) });
  if (!lead) throw new InvalidInputError("That lead no longer exists or isn't yours.");
  const group = groupId === null ? null : await findGroup(ctx, groupId);
  const cards =
    lead.account_id === null ? [lead] : await ctx.db.select().from(leads).where(and(eq(leads.account_id, lead.account_id), scope));
  const statements: BatchItem<"sqlite">[] = [];
  for (const card of cards) {
    statements.push(...(await leadChangeStatements(ctx, actor, card, { company_group_id: group?.id ?? null }, { notifyOwner: false })));
  }
  const stamp = new Date().toISOString();
  if (group && opts.main && group.main_lead_id !== lead.id) {
    statements.push(
      ctx.db.update(companyGroups).set({ main_lead_id: lead.id, updated_at: stamp }).where(eq(companyGroups.id, group.id)),
      auditInsert(ctx, actor, "company_groups", group.id, "UPDATE", { main_lead_id: group.main_lead_id }, { main_lead_id: lead.id }),
    );
  }
  // Leaving a group (or moving to another) stops the company being the old group's main company.
  if (lead.company_group_id !== null && lead.company_group_id !== (group?.id ?? null)) {
    const cardIds = cards.map((c) => c.id);
    statements.push(
      ctx.db
        .update(companyGroups)
        .set({ main_lead_id: null, updated_at: stamp })
        .where(and(eq(companyGroups.id, lead.company_group_id), inArray(companyGroups.main_lead_id, cardIds))),
    );
  }
  await runLeadBatch(ctx, statements);
}

/** The group and its companies, with what the caller may see of each. */
export async function getCompanyGroup(ctx: DataContext, actor: Actor, groupId: number): Promise<CompanyGroupView | null> {
  const group = Number.isInteger(groupId) ? await ctx.db.query.companyGroups.findFirst({ where: eq(companyGroups.id, groupId) }) : null;
  if (!group) return null;
  const rows = await ctx.db
    .select({
      id: leads.id,
      account_id: leads.account_id,
      client_name: leads.client_name,
      policy_product: leads.policy_product,
      sub_product_name: leads.sub_product_name,
      status: leads.status,
      renewal_date: leads.renewal_date,
      assigned_agent_id: leads.assigned_agent_id,
      agent_name: ownerNamesSql(),
      co_owner_list: coOwnerListSql(),
    })
    .from(leads)
    .leftJoin(profiles, eq(profiles.id, leads.assigned_agent_id))
    .where(eq(leads.company_group_id, group.id))
    .orderBy(asc(leads.client_name_normalized), asc(leads.id));
  const admin = isAdmin(actor);
  return {
    id: group.id,
    name: group.name,
    kind: group.kind,
    main_lead_id: group.main_lead_id,
    can_manage: admin || group.created_by === actor.id,
    members: rows.map((r) => {
      const visible = admin || ownerIdsOf(r).includes(actor.id);
      return {
        lead_id: r.id,
        company_key: r.account_id ?? r.id,
        client_name: r.client_name,
        policy_product: r.policy_product,
        sub_product_name: r.sub_product_name,
        status: visible ? r.status : "",
        renewal_date: visible ? r.renewal_date : null,
        assigned_agent_name: r.agent_name ?? "Unassigned",
        visible,
      };
    }),
  };
}

function assertCanManage(actor: Actor, group: { created_by: string | null }, what: string): void {
  if (!isAdmin(actor) && group.created_by !== actor.id) throw new AccessDeniedError(`Only an admin or the person who made this group can ${what}.`);
}

/** Renames a group (admins, or whoever created it). */
export async function renameCompanyGroup(ctx: DataContext, actor: Actor, groupId: number, name: unknown): Promise<void> {
  const group = await findGroup(ctx, groupId);
  assertCanManage(actor, group, "rename it");
  const clean = tidyName(name);
  const normalized = normalizeCompanyName(clean) || clean.toLowerCase();
  const [{ n }] = await ctx.db
    .select({ n: count() })
    .from(companyGroups)
    .where(and(eq(companyGroups.name_normalized, normalized), ne(companyGroups.id, group.id)));
  if (n > 0) throw new InvalidInputError("Another group already has that name.");
  await ctx.db.batch([
    ctx.db.update(companyGroups).set({ name: clean, name_normalized: normalized, updated_at: new Date().toISOString() }).where(eq(companyGroups.id, group.id)),
    auditInsert(ctx, actor, "company_groups", group.id, "UPDATE", { name: group.name }, { name: clean }),
  ]);
}

/** Makes a group a family or a group of companies (admins, or whoever created it). */
export async function setCompanyGroupKind(ctx: DataContext, actor: Actor, groupId: number, kind: unknown): Promise<void> {
  const group = await findGroup(ctx, groupId);
  assertCanManage(actor, group, "change it");
  if (!(COMPANY_GROUP_KINDS as readonly unknown[]).includes(kind)) throw new InvalidInputError("Pick a group of companies or a family.");
  const next = kind as CompanyGroupKind;
  if (next === group.kind) return;
  await ctx.db.batch([
    ctx.db.update(companyGroups).set({ kind: next, updated_at: new Date().toISOString() }).where(eq(companyGroups.id, group.id)),
    auditInsert(ctx, actor, "company_groups", group.id, "UPDATE", { kind: group.kind }, { kind: next }),
  ]);
}

/**
 * Makes the lead's company the group's main one (the parent company, or the
 * head of the family), or clears the main company when `leadId` is null.
 * Admins, whoever created the group, or the agent who handles that lead.
 */
export async function setCompanyGroupMain(ctx: DataContext, actor: Actor, groupId: number, leadId: number | null): Promise<void> {
  const group = await findGroup(ctx, groupId);
  if (leadId === null) {
    assertCanManage(actor, group, "change its main member");
    if (group.main_lead_id === null) return;
    await ctx.db.batch([
      ctx.db.update(companyGroups).set({ main_lead_id: null, updated_at: new Date().toISOString() }).where(eq(companyGroups.id, group.id)),
      auditInsert(ctx, actor, "company_groups", group.id, "UPDATE", { main_lead_id: group.main_lead_id }, { main_lead_id: null }),
    ]);
    return;
  }
  const lead = await ctx.db.query.leads.findFirst({ where: and(eq(leads.id, leadId), eq(leads.company_group_id, group.id)) });
  if (!lead) throw new InvalidInputError("That lead is not in this group.");
  if (!isAdmin(actor) && group.created_by !== actor.id && !(await isOwner(ctx, lead.id, actor.id))) {
    throw new AccessDeniedError("Only an admin, the person who made this group or the lead's owner can make it the main one.");
  }
  if (group.main_lead_id === lead.id) return;
  await ctx.db.batch([
    ctx.db.update(companyGroups).set({ main_lead_id: lead.id, updated_at: new Date().toISOString() }).where(eq(companyGroups.id, group.id)),
    auditInsert(ctx, actor, "company_groups", group.id, "UPDATE", { main_lead_id: group.main_lead_id }, { main_lead_id: lead.id }),
  ]);
}

/** Removes a group; its companies stay, ungrouped. Admins only. */
export async function deleteCompanyGroup(ctx: DataContext, actor: Actor, groupId: number): Promise<void> {
  if (!isAdmin(actor)) throw new AccessDeniedError("Only admins can remove a group of companies.");
  const group = await findGroup(ctx, groupId);
  const members = await ctx.db.select().from(leads).where(eq(leads.company_group_id, group.id));
  const statements: BatchItem<"sqlite">[] = [];
  for (const lead of members) statements.push(...(await leadChangeStatements(ctx, actor, lead, { company_group_id: null }, { notifyOwner: false })));
  statements.push(
    ctx.db.delete(companyGroups).where(eq(companyGroups.id, group.id)),
    auditInsert(ctx, actor, "company_groups", group.id, "DELETE", { name: group.name, main_lead_id: group.main_lead_id }, null),
  );
  await runLeadBatch(ctx, statements);
}
