import "server-only";

import { and, asc, count, desc, eq, getTableColumns, gte, inArray, isNull, lt, lte, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import type { BatchItem } from "drizzle-orm/batch";

import { clientCode, parseCode, policyYear } from "@/lib/codes";
import { normalizeCompanyName } from "@/lib/company-name";
import { addDays, addYears, formatDate, isIsoDate, todayInBusinessTz } from "@/lib/dates";
import {
  ACTIVE_CLIENT_STATUSES,
  CLOSED_OUTCOME_STATUSES,
  COMPANY_FIELDS,
  CLOSED_STATUSES,
  NO_OVERDUE_STATUSES,
  DEFAULT_POC_DESIGNATION,
  LOST_STATUS,
  isLeadSource,
  isLostReason,
  LEAD_STATUSES,
  POLICY_GATED_STATUS,
  canAutoRenew,
  isActiveClientStatus,
  isContactChannel,
  isLeadStatus,
  isLeadTag,
  isOneTimeProduct,
} from "@/lib/domain";
import { type LeadFilters, searchTerms, searchWords } from "@/lib/lead-filters";
import {
  CYCLE_CLOSING_STATUSES,
  MISSED_RENEWAL_GRACE_DAYS,
  OPEN_PIPELINE_STATUSES,
  closesCycle,
  nextRenewalDate,
  rolloverForStatusChange,
} from "@/lib/renewal-rollover";
import type { LeadStatus } from "@/lib/database.types";
import { isOwnCardPath } from "@/lib/visiting-cards";

import {
  appSettings,
  changeVersion,
  companyGroups,
  events,
  leadContactLogs,
  leadNoteReads,
  leadNotes,
  leadOwners,
  leadTags,
  leadTransactions,
  leads,
  notifications,
  profiles,
  renewalMilestoneOffsets,
} from "../db/schema";
import { isAdmin, assertAdmin, assertTech, type Actor } from "./actor";
import { auditInsert, changed } from "./audit";
import { closedWonAlertStatements } from "./closed-won-alerts";
import type { DataContext } from "./context";
import { deleteLeadToBin } from "./data-safety";
import { duplicateState } from "./duplicates";
import { AccessDeniedError, ConflictError, InvalidInputError, isTriggerError } from "./errors";
import { DONE_MILESTONE_PREFIX, clientWithProduct, milestoneEvents, renewalEventTitle, renewalMode } from "./milestones";
import { isStale, lastActivityAt } from "./stale";
import { coOwnerListSql, eventScope, leadScope, OWNER_ALERT_PREFIX, ownedBy, ownerIdsOf, ownersOf, ownersOfLead } from "./owners";

// Leads, their notes and contacts. These carry the rules the Supabase RLS
// policies and triggers enforced:
//   * agents see and change only leads assigned to them; admins see all;
//   * agents create leads only for themselves and cannot reassign them;
//   * duplicate flags, ownership and timestamps are set here, never taken
//     from the caller;
//   * renewal milestones follow the lead's renewal date, owner, name and product;
//   * only admins delete leads, resolve duplicates or reassign.
// A lead the caller cannot see behaves exactly like one that does not exist.

export type Lead = typeof leads.$inferSelect;
/** agent_name lists every owner ("Amit, Neha"); owner_ids has them all, first owner first. */
export type LeadWithAgent = Lead & { agent_name: string | null; owner_ids?: string[] };
export type LeadNote = typeof leadNotes.$inferSelect;
export type LeadEvent = typeof events.$inferSelect;
export type LeadContactLog = typeof leadContactLogs.$inferSelect;
export type LeadTag = (typeof leadTags.$inferSelect)["tag"];
/** A lead as the leads screens list it: with its owner's name, tags and whether it has gone stale. */
export type ListedLead = LeadWithAgent & {
  tags: LeadTag[];
  is_stale: boolean;
  last_activity_at: string;
  /** Policy cards the company has (1 for a single policy). */
  card_count: number;
  /** Its group of sister companies, if any. */
  group_name: string | null;
};

/** At most this many leads in one bulk reassignment or export. */
export const BULK_LIMIT = 200;

/** Leads per page in the table and card views. */
export const LEAD_PAGE_SIZE = 100;
/** Cards per status column on the board; column headers still show the full count. */
export const KANBAN_COLUMN_LIMIT = 50;
const NOT_FOUND = "That lead no longer exists or isn't yours.";

/** Lead fields a form can set. Everything else is decided here. */
export type LeadFields = {
  client_name: string;
  type: Lead["type"];
  business_type: Lead["business_type"];
  policy_product: Lead["policy_product"];
  sub_product_name: string;
  address: string;
  renewal_date: string | null;
  poc_name: string;
  poc_designation: string;
  poc_contact_number: string;
  poc_email_id: string;
  poc2_name: string;
  poc2_designation: string;
  poc2_contact_number: string;
  poc2_email_id: string;
  notes: string;
  relationship_manager: string;
  status: Lead["status"];
  lead_source: Lead["lead_source"];
  lost_reason: Lead["lost_reason"];
  lost_reason_detail: string;
  premium_inr: number | null;
  insurer_name: string;
  policy_number: string;
};

export type NewLead = Partial<LeadFields> & {
  client_name: string;
  assigned_agent_id?: string | null;
  /** The group of sister companies it belongs to (company_groups). */
  company_group_id?: number | null;
  visiting_card_path?: string | null;
  /** Set only by the office hand-over (admins): the capitupindia.com call request it came from. */
  office_lead_id?: string | null;
  /** Set only by the app hand-over (admins): the CapitUp app user who opted in to be contacted. */
  app_user_id?: string | null;
  /**
   * Tell the owner when someone else assigns the lead to them (default on).
   * Bulk import turns it off and sends one summary per agent instead.
   */
  notifyOwner?: boolean;
};

const FIELD_NAMES: (keyof LeadFields)[] = [
  "client_name",
  "type",
  "business_type",
  "policy_product",
  "sub_product_name",
  "address",
  "renewal_date",
  "poc_name",
  "poc_designation",
  "poc_contact_number",
  "poc_email_id",
  "poc2_name",
  "poc2_designation",
  "poc2_contact_number",
  "poc2_email_id",
  "notes",
  "relationship_manager",
  "status",
  "lead_source",
  "lost_reason",
  "lost_reason_detail",
  "premium_inr",
  "insurer_name",
  "policy_number",
];

function now(): string {
  return new Date().toISOString();
}

/** The caller's lead scope (null for admins: everything). */
function scope(actor: Actor): SQL | undefined {
  return leadScope(actor);
}

function pickFields(input: Partial<LeadFields>): Partial<LeadFields> {
  const out: Partial<LeadFields> = {};
  for (const key of FIELD_NAMES) {
    if (input[key] !== undefined) (out as Record<string, unknown>)[key] = input[key];
  }
  return out;
}

/** The same clean-up the leads_before_write trigger did. */
function tidy<T extends Partial<LeadFields>>(fields: T): T {
  const out = { ...fields };
  if (out.client_name !== undefined) out.client_name = out.client_name.trim();
  if (out.poc_email_id !== undefined) out.poc_email_id = out.poc_email_id.trim().toLowerCase();
  if (out.poc2_email_id !== undefined) out.poc2_email_id = out.poc2_email_id.trim().toLowerCase();
  if (out.poc_designation !== undefined) out.poc_designation = out.poc_designation.trim() || DEFAULT_POC_DESIGNATION;
  if (out.relationship_manager !== undefined) out.relationship_manager = out.relationship_manager.trim();
  if (out.lead_source !== undefined && out.lead_source !== "" && !isLeadSource(out.lead_source)) {
    throw new InvalidInputError("Pick where the lead came from.");
  }
  if (out.lost_reason !== undefined && out.lost_reason !== "" && !isLostReason(out.lost_reason)) {
    throw new InvalidInputError("Pick why the lead was lost.");
  }
  if (out.lost_reason_detail !== undefined) {
    out.lost_reason_detail = out.lost_reason_detail.trim();
    if (out.lost_reason_detail.length > 500) throw new InvalidInputError("Keep the lost reason under 500 characters.");
  }
  if (out.premium_inr !== undefined && out.premium_inr !== null) {
    if (!Number.isFinite(out.premium_inr) || out.premium_inr < 0 || out.premium_inr > 1e11) {
      throw new InvalidInputError("Enter the premium in rupees, for example 125000.");
    }
    out.premium_inr = Math.round(out.premium_inr * 100) / 100;
  }
  if (out.insurer_name !== undefined) {
    out.insurer_name = out.insurer_name.trim();
    if (out.insurer_name.length > 200) throw new InvalidInputError("Keep the insurer name under 200 characters.");
  }
  if (out.policy_number !== undefined) {
    out.policy_number = out.policy_number.trim();
    if (out.policy_number.length > 100) throw new InvalidInputError("Keep the policy number under 100 characters.");
  }
  return out;
}

/**
 * The lost-reason rule: moving a lead to Closed Lost needs a reason ("Other"
 * also needs a few words); leaving Closed Lost clears it (the audit log
 * keeps the old one). Changes `patch` in place.
 */
function applyLostReason(before: Pick<Lead, "status" | "lost_reason" | "lost_reason_detail">, patch: Partial<Lead>): void {
  const status = patch.status ?? before.status;
  if (status !== LOST_STATUS) {
    patch.lost_reason = "";
    patch.lost_reason_detail = "";
    return;
  }
  // Leads lost before reasons existed keep working: the rule bites when a lead
  // moves into Closed Lost, or when someone changes the reason itself.
  const entering = before.status !== LOST_STATUS;
  if (!entering && patch.lost_reason === undefined && patch.lost_reason_detail === undefined) return;
  const reason = patch.lost_reason ?? before.lost_reason;
  const detail = patch.lost_reason_detail ?? before.lost_reason_detail;
  if (!isLostReason(reason)) throw new InvalidInputError("Pick why the lead was lost.");
  if (reason === "Other" && !detail) throw new InvalidInputError("Say in a few words why the lead was lost.");
}

const AUTO_RENEW_ONLY = "Auto Renewed is only for retail term life: set the lead to Retail and the product to Life first.";
export const CLOSED_WON_NEEDS_POLICY =
  "Upload the policy to mark this lead Closed Won. Until the policy is checked, the lead is Closed Awaiting Policy.";

/**
 * The status rules: agents reach Closed Won only through the policy check
 * (src/server/data/policies.ts), admins may also set it directly (it is
 * audited); Auto Renewed is only for retail term life.
 */
export function assertStatusAllowed(
  actor: Actor,
  lead: Pick<Lead, "business_type" | "policy_product">,
  next: LeadStatus,
  current: LeadStatus | null,
): void {
  if (next === "Auto Renewed" && !canAutoRenew(lead)) throw new InvalidInputError(AUTO_RENEW_ONLY);
  if (next !== current && next === POLICY_GATED_STATUS && !isAdmin(actor)) throw new AccessDeniedError(CLOSED_WON_NEEDS_POLICY);
}

/** The highest client number given so far (0 for none). */
export async function lastClientNo(ctx: DataContext): Promise<number> {
  const [row] = await ctx.db.select({ n: sql<number | null>`max(${leads.client_no})` }).from(leads);
  return Number(row?.n ?? 0);
}

/**
 * The client number and code a lead takes for the policy year `year`: its
 * own number when it has one (a client renewing), otherwise the next one.
 */
export async function clientIdentity(ctx: DataContext, lead: Pick<Lead, "client_no">, year: number) {
  const client_no = lead.client_no ?? (await lastClientNo(ctx)) + 1;
  return { client_no, client_code: clientCode(client_no, year) };
}

/** Policy history row for a lead that became a client without a policy check (admin override, Auto Renewed). */
function uncheckedCycleRow(
  actor: Actor,
  leadId: number | SQL<number>,
  before: Pick<Lead, "client_no" | "renewal_date"> | null,
  after: Pick<Lead, "client_code" | "renewal_date" | "policy_product" | "status">,
  today: string,
  stamp: string,
): typeof leadTransactions.$inferInsert {
  return {
    lead_id: leadId as number,
    transaction_date: today,
    policy_status: "Policy Yet to Receive",
    kind: after.status === "Auto Renewed" && before?.client_no ? "auto_renewed" : before?.client_no ? "renewal" : "won",
    verification: "not_checked",
    client_code: after.client_code,
    product: after.policy_product,
    previous_renewal_date: before?.renewal_date ?? null,
    next_renewal_date: after.renewal_date,
    confirmed_at: stamp,
    confirmed_by: actor.id,
    created_by: actor.id,
    updated_by: actor.id,
    created_at: stamp,
    updated_at: stamp,
  };
}

type RenewalSettings = Awaited<ReturnType<typeof renewalSettings>>;

async function renewalSettings(ctx: DataContext) {
  const [offsets, dueTime] = await Promise.all([
    ctx.db
      .select({ milestone: renewalMilestoneOffsets.milestone, offset_seconds: renewalMilestoneOffsets.offset_seconds })
      .from(renewalMilestoneOffsets)
      .orderBy(asc(renewalMilestoneOffsets.sort_order)),
    ctx.db.query.appSettings.findFirst({ where: eq(appSettings.key, "renewal_due_time") }),
  ]);
  const time = typeof dueTime?.value === "string" && /^\d{2}:\d{2}$/.test(dueTime.value) ? dueTime.value : "10:00";
  return { offsets, dueTime: time };
}

async function assertAssignable(ctx: DataContext, agentId: string | null) {
  if (!agentId) return;
  const agent = await ctx.db.query.profiles.findFirst({ where: eq(profiles.id, agentId) });
  if (!agent?.is_active) throw new InvalidInputError("Pick an active team member.");
}

/** The group id if that group of sister companies exists (null for none). */
async function assertCompanyGroup(ctx: DataContext, groupId: number | null | undefined): Promise<number | null> {
  if (groupId == null) return null;
  const group = Number.isInteger(groupId)
    ? await ctx.db.query.companyGroups.findFirst({ columns: { id: true }, where: eq(companyGroups.id, groupId) })
    : null;
  if (!group) throw new InvalidInputError("That group of companies no longer exists. Pick another.");
  return group.id;
}

function assertCardPath(actor: Actor, path: string | null | undefined) {
  if (!path) return;
  if (!/^[0-9a-f-]{36}\/[0-9a-f-]{36}\.(jpg|png|webp)$/.test(path) || (!isAdmin(actor) && !isOwnCardPath(path, actor.id))) {
    throw new AccessDeniedError("You can only attach visiting cards you uploaded.");
  }
}

async function findVisible(ctx: DataContext, actor: Actor, id: number): Promise<Lead> {
  const lead = await ctx.db.query.leads.findFirst({ where: and(eq(leads.id, id), scope(actor)) });
  if (!lead) throw new InvalidInputError(NOT_FOUND);
  return lead;
}

function withNames<T extends { assigned_agent_id: string | null; co_owner_list?: string | null }>(
  rows: T[],
  team: Map<string, string>,
): (Omit<T, "co_owner_list"> & { agent_name: string | null; owner_ids: string[] })[] {
  return rows.map(({ co_owner_list, ...row }) => {
    const owner_ids = ownerIdsOf({ assigned_agent_id: row.assigned_agent_id, co_owner_list });
    return {
      ...row,
      owner_ids,
      agent_name: owner_ids.length ? owner_ids.map((id) => team.get(id) ?? "A former user").join(", ") : null,
    };
  });
}

/** A lead row with its co-owner list (see withNames). */
const leadWithOwners = () => ({ ...getTableColumns(leads), co_owner_list: coOwnerListSql() });

async function teamNames(ctx: DataContext): Promise<Map<string, string>> {
  const rows = await ctx.db.select({ id: profiles.id, full_name: profiles.full_name }).from(profiles);
  return new Map(rows.map((r) => [r.id, r.full_name]));
}

// --- Reads -----------------------------------------------------------------

export async function getLead(ctx: DataContext, actor: Actor, id: number): Promise<LeadWithAgent | null> {
  const [lead, team] = await Promise.all([
    ctx.db.select(leadWithOwners()).from(leads).where(and(eq(leads.id, id), scope(actor))).get(),
    teamNames(ctx),
  ]);
  if (!lead) return null;
  const [named] = withNames([lead], team);
  return named;
}

export type LeadPage = {
  lead: LeadWithAgent;
  tags: LeadTag[];
  notes: LeadNote[];
  /** Like getLeadEvents. */
  events: LeadEvent[];
  contacts: LeadContactLog[];
  team: Pick<Actor, "id" | "full_name" | "role" | "is_active">[];
  /** The caller's unread notes on this lead. */
  unreadNoteIds: number[];
  /** Transaction details (won or renewed cycles), newest first. */
  transactions: (typeof leadTransactions.$inferSelect)[];
};

/**
 * Everything the lead screen shows (bar similar companies) in one D1 round
 * trip, or null when the caller cannot see the lead. The lead's own rows are
 * read in the same batch as the access check and are only returned when the
 * lead itself came back for this caller, so the check is the same as
 * getLeadNotes / getLeadEvents / getLeadContactLog.
 */
export async function getLeadPage(ctx: DataContext, actor: Actor, id: number): Promise<LeadPage | null> {
  const [found, team, notes, leadEvents, contacts, unread, tags, transactions] = await ctx.db.batch([
    ctx.db.select(leadWithOwners()).from(leads).where(and(eq(leads.id, id), scope(actor))).limit(1),
    ctx.db
      .select({ id: profiles.id, full_name: profiles.full_name, role: profiles.role, is_active: profiles.is_active })
      .from(profiles)
      .orderBy(asc(profiles.full_name)),
    ctx.db.select().from(leadNotes).where(eq(leadNotes.lead_id, id)).orderBy(desc(leadNotes.created_at), desc(leadNotes.id)),
    ctx.db
      .select()
      .from(events)
      .where(and(eq(events.lead_id, id), eventScope(actor)))
      .orderBy(asc(events.event_timestamp)),
    ctx.db
      .select()
      .from(leadContactLogs)
      .where(eq(leadContactLogs.lead_id, id))
      .orderBy(desc(leadContactLogs.created_at), desc(leadContactLogs.id))
      .limit(20),
    ctx.db
      .select({ id: leadNotes.id })
      .from(leadNotes)
      .innerJoin(leads, eq(leads.id, leadNotes.lead_id))
      .where(unreadWhere(actor, id)),
    ctx.db.select({ tag: leadTags.tag }).from(leadTags).where(eq(leadTags.lead_id, id)).orderBy(asc(leadTags.created_at)),
    ctx.db
      .select()
      .from(leadTransactions)
      .where(eq(leadTransactions.lead_id, id))
      .orderBy(desc(leadTransactions.transaction_date), desc(leadTransactions.id)),
  ]);
  const lead = found[0];
  if (!lead) return null;
  const [named] = withNames([lead], new Map(team.map((m) => [m.id, m.full_name])));
  return {
    lead: named,
    tags: tags.map((t) => t.tag),
    notes,
    events: leadEvents,
    contacts,
    team,
    unreadNoteIds: unread.map((n) => n.id),
    transactions,
  };
}

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

function filterConditions(actor: Actor, filters: LeadFilters, today: string): SQL[] {
  const conditions: (SQL | undefined)[] = [scope(actor)];
  const terms = searchTerms(filters.q);
  if (terms.length > 0) {
    const columns = [
      leads.client_name,
      leads.poc_name,
      leads.poc2_name,
      leads.sub_product_name,
      leads.poc_contact_number,
      leads.poc2_contact_number,
      leads.poc_email_id,
      leads.poc2_email_id,
      leads.notes,
    ];
    // Phone numbers are stored as typed ("+91 98450-12345"); digit searches
    // also match them with the punctuation removed.
    const digitsOnly = (column: AnySQLiteColumn) =>
      sql`replace(replace(replace(replace(replace(replace(${column}, ' ', ''), '-', ''), '+', ''), '(', ''), ')', ''), '.', '')`;
    // Every word on its own, in any order: each must appear in some column,
    // or (punctuation and spaces ignored) in the cleaned-up company name.
    const words = searchWords(filters.q);
    const compactName = sql`replace(${leads.client_name_normalized}, ' ', '')`;
    const allWords =
      words.length > 0
        ? and(
            ...words.map(({ raw, compact }) =>
              or(
                ...(raw ? columns.map((column) => sql`${column} like ${`%${escapeLike(raw)}%`} escape '\\'`) : []),
                ...(compact ? [sql`${compactName} like ${`%${compact}%`}`] : []),
              ),
            ),
          )
        : undefined;
    conditions.push(
      or(
        allWords,
        ...terms.flatMap((term) => {
          const pattern = `%${escapeLike(term)}%`;
          const matches = columns.map((column) => sql`${column} like ${pattern} escape '\\'`);
          if (/^\d{4,}$/.test(term)) {
            matches.push(sql`${digitsOnly(leads.poc_contact_number)} like ${pattern}`, sql`${digitsOnly(leads.poc2_contact_number)} like ${pattern}`);
          }
          // "LEAD-0042" finds lead 42; any year's client code finds the client.
          const code = parseCode(term);
          if (code && "leadId" in code) matches.push(eq(leads.id, code.leadId));
          if (code && "clientNo" in code) matches.push(eq(leads.client_no, code.clientNo));
          return matches;
        }),
      ),
    );
  }
  if (filters.status) conditions.push(eq(leads.status, filters.status));
  if (filters.product) conditions.push(eq(leads.policy_product, filters.product));
  if (filters.type) conditions.push(eq(leads.type, filters.type));
  if (filters.business) conditions.push(eq(leads.business_type, filters.business));
  if (filters.agent === "unassigned") conditions.push(isNull(leads.assigned_agent_id));
  else if (filters.agent) conditions.push(ownedBy(filters.agent));
  if (filters.duplicates) conditions.push(eq(leads.is_duplicate, true));
  if (filters.group) conditions.push(eq(leads.company_group_id, filters.group));
  if (filters.stale) conditions.push(isStale);
  if (filters.tag) {
    conditions.push(sql`exists (select 1 from ${leadTags} t where t.lead_id = ${leads.id} and t.tag = ${filters.tag})`);
  }
  if (filters.outcome === "won") conditions.push(inArray(leads.status, [...ACTIVE_CLIENT_STATUSES]));
  else if (filters.outcome === "lost") conditions.push(inArray(leads.status, [...CLOSED_STATUSES]));
  else if (filters.outcome === "closed") conditions.push(inArray(leads.status, [...CLOSED_OUTCOME_STATUSES]));
  if (filters.startFrom || filters.startTo) {
    // Any of the lead's transactions (one per policy cycle) starting in the range.
    conditions.push(
      sql`exists (select 1 from ${leadTransactions} x where x.lead_id = leads.id
        and x.policy_start_date >= ${filters.startFrom ?? "0000-01-01"} and x.policy_start_date <= ${filters.startTo ?? "9999-12-31"})`,
    );
  }
  switch (filters.renewal) {
    case "overdue":
      conditions.push(lt(leads.renewal_date, today), notInArray(leads.status, [...NO_OVERDUE_STATUSES]));
      break;
    case "7":
    case "30":
    case "90":
      conditions.push(gte(leads.renewal_date, today), lte(leads.renewal_date, addDays(today, Number(filters.renewal))));
      break;
    case "none":
      conditions.push(isNull(leads.renewal_date));
      break;
  }
  return conditions.filter((c): c is SQL => c !== undefined);
}

/**
 * One page of the leads matching the filters. The board (filters.view
 * "kanban") instead gets the first KANBAN_COLUMN_LIMIT leads of every status.
 * `truncated` says more leads match than came back. Pages are kept small
 * because rendering hundreds of rows was most of a request's CPU time.
 */
export async function listLeads(
  ctx: DataContext,
  actor: Actor,
  filters: LeadFilters,
): Promise<{ leads: ListedLead[]; truncated: boolean }> {
  const where = and(...filterConditions(actor, filters, todayInBusinessTz()));
  // Tags and staleness come with the rows, so the list stays one query.
  const listed = {
    ...getTableColumns(leads),
    tag_list: sql<string | null>`(select group_concat(t.tag, '|') from ${leadTags} t where t.lead_id = ${leads.id})`,
    is_stale: sql<number>`${isStale}`,
    last_activity_at: lastActivityAt,
    card_count: sql<number>`case when ${leads.account_id} is null then 1 else (select count(*) from leads c where c.account_id = leads.account_id) end`,
    group_name: sql<string | null>`(select g.name from company_groups g where g.id = leads.company_group_id)`,
    co_owner_list: coOwnerListSql(),
  };
  const order = {
    name: [asc(leads.client_name_normalized), asc(leads.id)],
    renewal_asc: [sql`${leads.renewal_date} is null`, asc(leads.renewal_date), asc(leads.id)],
    renewal_desc: [sql`${leads.renewal_date} is null`, desc(leads.renewal_date), asc(leads.id)],
    created: [desc(leads.created_at), desc(leads.id)],
    updated: [desc(leads.updated_at), desc(leads.id)],
  }[filters.sort] ?? [desc(leads.updated_at), desc(leads.id)];

  let query;
  if (filters.view === "kanban") {
    // Rank within each status, keep one extra per column to know if it was cut.
    const ranked = ctx.db
      .select({
        id: leads.id,
        rank: sql<number>`row_number() over (partition by ${leads.status} order by ${sql.join(order, sql`, `)})`.as("rank"),
      })
      .from(leads)
      .where(where)
      .as("ranked");
    query = ctx.db
      .select(listed)
      .from(leads)
      .where(
        and(where, inArray(leads.id, ctx.db.select({ id: ranked.id }).from(ranked).where(lte(ranked.rank, KANBAN_COLUMN_LIMIT + 1)))),
      )
      .orderBy(...order);
  } else {
    query = ctx.db
      .select(listed)
      .from(leads)
      .where(where)
      .orderBy(...order)
      .limit(LEAD_PAGE_SIZE + 1)
      .offset((Math.max(filters.page, 1) - 1) * LEAD_PAGE_SIZE);
  }
  const [rows, team] = await Promise.all([query, teamNames(ctx)]);

  let kept: typeof rows;
  let truncated: boolean;
  if (filters.view === "kanban") {
    const perStatus = new Map<string, number>();
    kept = rows.filter((row) => {
      const n = (perStatus.get(row.status) ?? 0) + 1;
      perStatus.set(row.status, n);
      return n <= KANBAN_COLUMN_LIMIT;
    });
    truncated = kept.length < rows.length;
  } else {
    kept = rows.slice(0, LEAD_PAGE_SIZE);
    truncated = rows.length > LEAD_PAGE_SIZE;
  }
  const shaped = kept.map(({ tag_list, is_stale, card_count, ...lead }) => ({
    ...lead,
    card_count: Number(card_count),
    tags: (tag_list ? tag_list.split("|") : []).filter(isLeadTag),
    is_stale: Boolean(is_stale),
  }));
  return { leads: withNames(shaped, team), truncated };
}

export type LeadChoice = {
  id: number;
  client_name: string;
  /** For telling look-alike names apart in a picker. */
  business_type?: string;
  product?: string;
  group_name?: string | null;
};

/**
 * Leads the caller can see whose company name contains `query`, for linking
 * a task or meeting to a lead or picking a client as you type. Names that
 * start with what was typed come first. Agents only find their own.
 */
export async function pickLeads(ctx: DataContext, actor: Actor, query: string, limit = 8): Promise<LeadChoice[]> {
  const term = query.trim().slice(0, 100);
  if (!term) return [];
  const escaped = escapeLike(term);
  return ctx.db
    .select({
      id: leads.id,
      client_name: leads.client_name,
      business_type: leads.business_type,
      product: sql<string>`coalesce(nullif(${leads.sub_product_name}, ''), ${leads.policy_product})`,
      group_name: companyGroups.name,
    })
    .from(leads)
    .leftJoin(companyGroups, eq(companyGroups.id, leads.company_group_id))
    .where(and(scope(actor), sql`${leads.client_name} like ${`%${escaped}%`} escape '\\'`))
    .orderBy(
      sql`case when ${leads.client_name} like ${`${escaped}%`} escape '\\' then 0 else 1 end`,
      asc(leads.client_name_normalized),
      asc(leads.id),
    )
    .limit(Math.min(Math.max(limit, 1), 20));
}

/** How many leads match the filters in each status (board columns beyond the list limit). */
export async function countLeadsByStatus(ctx: DataContext, actor: Actor, filters: LeadFilters) {
  const where = and(...filterConditions(actor, { ...filters, status: null }, todayInBusinessTz()));
  const rows = await ctx.db.select({ status: leads.status, n: count() }).from(leads).where(where).groupBy(leads.status);
  const counts = Object.fromEntries(LEAD_STATUSES.map((s) => [s, 0])) as Record<Lead["status"], number>;
  for (const row of rows) {
    if (!filters.status || filters.status === row.status) counts[row.status] = row.n;
  }
  return counts;
}

export async function getLeadNotes(ctx: DataContext, actor: Actor, leadId: number): Promise<LeadNote[]> {
  await findVisible(ctx, actor, leadId);
  return ctx.db
    .select()
    .from(leadNotes)
    .where(eq(leadNotes.lead_id, leadId))
    .orderBy(desc(leadNotes.created_at), desc(leadNotes.id));
}

/** Calendar events on a lead the caller can see (the renewal due date and tasks), oldest first. */
export async function getLeadEvents(ctx: DataContext, actor: Actor, leadId: number): Promise<LeadEvent[]> {
  await findVisible(ctx, actor, leadId);
  return ctx.db
    .select()
    .from(events)
    .where(and(eq(events.lead_id, leadId), eventScope(actor)))
    .orderBy(asc(events.event_timestamp));
}

/** Every lead sharing a company name with a flagged duplicate, oldest first. Admins only. */
export async function listDuplicateGroups(ctx: DataContext, actor: Actor): Promise<Lead[]> {
  assertTech(actor);
  const flagged = ctx.db
    .selectDistinct({ name: leads.client_name_normalized })
    .from(leads)
    .where(eq(leads.is_duplicate, true))
    .limit(500);
  return ctx.db
    .select()
    .from(leads)
    .where(inArray(leads.client_name_normalized, flagged))
    .orderBy(asc(leads.created_at), asc(leads.id));
}

// --- Writes ----------------------------------------------------------------

/** Creates a lead. Agents own what they create; admins pick an owner or none. Returns the new id. */
export async function createLead(
  ctx: DataContext,
  actor: Actor,
  input: NewLead,
  /** Set only by addPolicyCard: the company (leads.account_id) the new card belongs to. */
  internal: { accountId?: number } = {},
): Promise<number> {
  const fields = tidy(pickFields(input));
  if (!fields.client_name) throw new InvalidInputError("Enter the client or company name.");
  // Created straight into Closed Lost (an import, say) without a reason.
  if (fields.status === LOST_STATUS && !fields.lost_reason) {
    fields.lost_reason = "Other";
    fields.lost_reason_detail ||= "Created as Closed Lost";
  }
  if (fields.status !== LOST_STATUS) {
    delete fields.lost_reason;
    delete fields.lost_reason_detail;
  }
  const owner = isAdmin(actor) ? (input.assigned_agent_id ?? null) : actor.id;
  if (!isAdmin(actor) && input.assigned_agent_id && input.assigned_agent_id !== actor.id) {
    throw new AccessDeniedError("Agents can only create leads for themselves.");
  }
  await assertAssignable(ctx, owner);
  assertCardPath(actor, input.visiting_card_path);
  if (input.office_lead_id && !isAdmin(actor)) throw new AccessDeniedError("Only admins can hand over office call requests.");
  if (input.app_user_id && !isAdmin(actor)) throw new AccessDeniedError("Only admins can hand over app leads.");
  const product = fields.policy_product ?? "Not Specified";
  const status = fields.status ?? "Prospect";
  assertStatusAllowed(actor, { business_type: fields.business_type ?? "Corporate", policy_product: product }, status, null);
  if (isOneTimeProduct(product)) fields.renewal_date = null;

  const groupId = await assertCompanyGroup(ctx, input.company_group_id);
  const accountId = internal.accountId ?? null;
  const [dup, renewal] = await Promise.all([duplicateState(ctx, fields.client_name, null, accountId), renewalSettings(ctx)]);
  const stamp = now();
  const today = todayInBusinessTz();
  // A lead entered as a client (an admin, or retail term life on Auto Renewed) gets its client code now.
  const client = isActiveClientStatus(status) ? await clientIdentity(ctx, { client_no: null }, Number(today.slice(0, 4))) : null;
  const row = {
    ...fields,
    client_name: fields.client_name,
    client_name_normalized: normalizeCompanyName(fields.client_name),
    assigned_agent_id: owner,
    assigned_at: owner ? stamp : null,
    visiting_card_path: input.visiting_card_path ?? null,
    office_lead_id: input.office_lead_id ?? null,
    app_user_id: input.app_user_id ?? null,
    account_id: accountId,
    company_group_id: groupId,
    created_by: actor.id,
    created_at: stamp,
    updated_at: stamp,
    ...dup,
    duplicate_resolved_at: null,
    duplicate_resolved_by: null,
    status_changed_at: stamp,
    client_no: client?.client_no ?? null,
    client_code: client?.client_code ?? null,
  };

  // One D1 batch (a transaction). Later statements find the new lead as the
  // highest id: nothing else can write in between.
  const newId = sql<number>`(select max(${leads.id}) from ${leads})`;
  const milestones = milestoneEvents(
    { client_name: row.client_name, policy_product: product, renewal_date: row.renewal_date ?? null, assigned_agent_id: owner, status },
    renewal.offsets,
    renewal.dueTime,
  );
  const [inserted] = await ctx.db.batch([
    ctx.db.insert(leads).values(row).returning({ id: leads.id }),
    ...milestones.map((event) => ctx.db.insert(events).values({ ...event, lead_id: newId })),
    auditInsert(ctx, actor, "leads", sql`(select cast(max(${leads.id}) as text) from ${leads})`, "INSERT", null, row),
    ...(client
      ? [
          ctx.db
            .insert(leadTransactions)
            .values(
              uncheckedCycleRow(actor, newId, null, { client_code: client.client_code, renewal_date: row.renewal_date ?? null, policy_product: product, status }, today, stamp),
            ),
        ]
      : []),
    // An admin creating a lead for an agent tells the agent.
    ...(owner && owner !== actor.id && input.notifyOwner !== false
      ? [ctx.db.insert(notifications).values(assignmentNotice(actor, owner, { client_name: row.client_name, policy_product: row.policy_product ?? "Not Specified", renewal_date: row.renewal_date ?? null }, newId))]
      : []),
  ]);
  return inserted[0].id;
}

/** Applies a change to a lead with everything that follows from it, in one batch. */
async function writeLead(ctx: DataContext, actor: Actor, before: Lead, patch: Partial<Lead>, opts: LeadChangeOptions = {}): Promise<void> {
  await runLeadBatch(ctx, await leadChangeStatements(ctx, actor, before, patch, opts));
}

/** Like writeLead, and copies company details (name, POCs, owner) to the company's other policy cards. */
async function writeCompanyLead(ctx: DataContext, actor: Actor, before: Lead, patch: Partial<Lead>): Promise<void> {
  await runLeadBatch(ctx, [...(await leadChangeStatements(ctx, actor, before, patch)), ...(await companyChangeStatements(ctx, actor, before, patch))]);
}

/**
 * The marker the version guard's deliberate error carries. SQLite has no
 * RAISE outside triggers, so the guard calls json() on text that is not
 * JSON, which aborts the whole batch (a D1 batch is one transaction).
 */
const LEAD_CHANGED = "malformed JSON";

/**
 * A statement that aborts its batch unless the lead still has the
 * updated_at it had when it was read: someone saved it in between, and
 * writing now would silently undo their change (lost update). Every lead
 * write puts this first, so nothing in the batch applies on a conflict.
 */
function leadVersionGuard(ctx: DataContext, id: number, expectedUpdatedAt: string): BatchItem<"sqlite"> {
  // change_version always holds exactly one row, so this select runs once.
  return ctx.db
    .select({
      ok: sql<number>`case when (select ${leads.updated_at} from ${leads} where ${leads.id} = ${id}) is ${expectedUpdatedAt}
        then 1 else json('lead changed since it was read') end`,
    })
    .from(changeVersion)
    .limit(1);
}

/** Runs lead write statements as one batch, turning a failed version guard into a ConflictError. */
export async function runLeadBatch(ctx: DataContext, statements: BatchItem<"sqlite">[]): Promise<void> {
  if (statements.length === 0) return;
  try {
    await ctx.db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  } catch (error) {
    if (isTriggerError(error, LEAD_CHANGED)) throw new ConflictError();
    throw error;
  }
}

export type LeadChangeOptions = {
  notifyOwner?: boolean;
  /** When the first owner changes, drop every co-owner too (Reassign: the lead is only theirs now). */
  clearCoOwners?: boolean;
  renewal?: RenewalSettings;
  /**
   * When the renewal date moves because a policy year closed: the title the
   * old due date keeps on the calendar as a completed entry (for example
   * "Renewed: Acme (Health) · CAP-CLI-2026-0007"), instead of disappearing.
   */
  archiveDue?: string;
  /** Adds the client's Policy history row (see becomeClient), given the lead as written. */
  cycle?: ((after: Lead, stamp: string) => BatchItem<"sqlite">) | null;
};

/** The calendar title a closed policy year leaves on its old due date. */
export function closedYearTitle(verb: string, lead: Pick<Lead, "client_name" | "policy_product">, code?: string | null): string {
  return `${verb}: ${clientWithProduct(lead.client_name, lead.policy_product)}${code ? ` · ${code}` : ""}`.slice(0, 300);
}

/**
 * The statements that make a status change into a client status (Closed Won
 * set by an admin, or Auto Renewed) give the lead its client code for this
 * year and add the year to its Policy history. Other changes need none.
 */
async function becomeClient(ctx: DataContext, actor: Actor, before: Lead, patch: Partial<Lead>) {
  const next = patch.status ?? before.status;
  if (next === before.status || !isActiveClientStatus(next) || isActiveClientStatus(before.status)) return null;
  const today = todayInBusinessTz();
  const year = policyYear(null, today);
  Object.assign(patch, await clientIdentity(ctx, before, year));
  return (after: Lead, stamp: string) =>
    ctx.db.insert(leadTransactions).values(uncheckedCycleRow(actor, before.id, before, after, today, stamp));
}

/**
 * The statements that apply a change to a lead: the row, its renewal
 * milestones, the audit row and (unless `notifyOwner` is off) the new owner's
 * bell message. Empty when nothing changes.
 */
export async function leadChangeStatements(
  ctx: DataContext,
  actor: Actor | null,
  before: Lead,
  patch: Partial<Lead>,
  { notifyOwner = true, renewal: preloaded, archiveDue, cycle, clearCoOwners = false }: LeadChangeOptions = {},
): Promise<BatchItem<"sqlite">[]> {
  // `before` is the row as the caller read it; the guard makes sure it is
  // still the row in D1 when the batch runs.
  const stamp = now();
  const after: Lead = { ...before, ...patch };
  // A one-time product (Travel) has no renewal.
  if (isOneTimeProduct(after.policy_product)) after.renewal_date = null;
  if (after.status !== before.status) after.status_changed_at = stamp;
  if (after.assigned_agent_id !== before.assigned_agent_id) after.assigned_at = after.assigned_agent_id ? stamp : null;
  after.client_name_normalized = normalizeCompanyName(after.client_name);
  if (after.client_name_normalized !== before.client_name_normalized) {
    Object.assign(after, await duplicateState(ctx, after.client_name, before.id, after.account_id), {
      duplicate_resolved_at: null,
      duplicate_resolved_by: null,
    });
  }
  if (!changed(before, after)) return [];
  after.updated_at = stamp;

  // Only the columns that change are written, so a field nobody touched can
  // never be put back to an older value.
  const { id } = after;
  const values: Partial<Lead> = {};
  for (const key of Object.keys(after) as (keyof Lead)[]) {
    if (key !== "id" && after[key] !== before[key]) (values as Record<string, unknown>)[key] = after[key];
  }
  const statements: BatchItem<"sqlite">[] = [
    leadVersionGuard(ctx, id, before.updated_at),
    ctx.db.update(leads).set(values).where(eq(leads.id, id)),
  ];
  if (after.assigned_agent_id !== before.assigned_agent_id) {
    // An unassigned lead has no co-owners; a co-owner who becomes the first
    // owner leaves the co-owner list (reassigning drops them all).
    statements.push(
      ctx.db
        .delete(leadOwners)
        .where(
          and(
            eq(leadOwners.lead_id, id),
            after.assigned_agent_id && !clearCoOwners ? eq(leadOwners.user_id, after.assigned_agent_id) : undefined,
          ),
        ),
    );
  }
  // The countdown of the current date; kept due dates of closed years ("DONE ...") stay.
  const system = and(
    eq(events.lead_id, id),
    eq(events.is_system_generated, true),
    sql`${events.milestone} not like ${DONE_MILESTONE_PREFIX + "%"}`,
  );
  const mode = renewalMode(after);

  if (after.renewal_date !== before.renewal_date || mode !== renewalMode(before)) {
    const renewal = preloaded ?? (await renewalSettings(ctx));
    if (archiveDue && before.renewal_date && after.renewal_date !== before.renewal_date) {
      // Keep last year's due date on the calendar as a completed entry.
      const kept = DONE_MILESTONE_PREFIX + before.renewal_date;
      statements.push(
        ctx.db.delete(events).where(and(eq(events.lead_id, id), eq(events.is_system_generated, true), eq(events.milestone, kept))),
        ctx.db
          .update(events)
          .set({ milestone: kept, title: archiveDue, is_completed: true, completed_at: stamp, is_background_reminder: false })
          .where(and(eq(events.lead_id, id), eq(events.is_system_generated, true), eq(events.milestone, "DUE"))),
      );
    }
    statements.push(ctx.db.delete(events).where(system));
    for (const event of milestoneEvents(after, renewal.offsets, renewal.dueTime)) {
      statements.push(ctx.db.insert(events).values({ ...event, lead_id: id }));
    }
  } else {
    if (after.assigned_agent_id !== before.assigned_agent_id) {
      statements.push(ctx.db.update(events).set({ assigned_agent_id: after.assigned_agent_id }).where(system));
    }
    if (after.client_name !== before.client_name || after.policy_product !== before.policy_product) {
      const suffix = clientWithProduct(after.client_name, after.policy_product);
      statements.push(
        ctx.db
          .update(events)
          .set({
            title: sql`substr(case when ${events.milestone} = 'DUE' then ${renewalEventTitle("DUE", after.client_name, after.policy_product, mode)}
              else ${events.milestone} || ${" renewal reminder: " + suffix} end, 1, 300)`,
          })
          .where(system),
      );
    }
  }
  statements.push(auditInsert(ctx, actor, "leads", id, "UPDATE", before, after));
  if (cycle) statements.push(cycle(after, stamp));
  // Moving into Closed Won alerts the accounts team (bell + WhatsApp).
  statements.push(...(await closedWonAlertStatements(ctx, actor, before, after)));
  if (
    notifyOwner &&
    after.assigned_agent_id &&
    after.assigned_agent_id !== before.assigned_agent_id &&
    actor &&
    after.assigned_agent_id !== actor.id
  ) {
    statements.push(ctx.db.insert(notifications).values(assignmentNotice(actor, after.assigned_agent_id, after, id)));
  }
  return statements;
}

/** One bell (and push) message for many leads given to an agent at once (bulk import). Admins only. */
export async function notifyBulkAssignment(ctx: DataContext, actor: Actor, agentId: string, count: number, source: string): Promise<void> {
  assertAdmin(actor);
  if (count <= 0 || agentId === actor.id) return;
  await ctx.db.insert(notifications).values({
    user_id: agentId,
    kind: "other",
    title: `${count} new lead${count === 1 ? "" : "s"} assigned to you`,
    body: `${actor.full_name} assigned them from ${source}. Open Leads to see them.`.slice(0, 2000),
  });
}

/** The bell (and push) message telling someone a lead was given to them by someone else. */
function assignmentNotice(
  actor: Actor,
  userId: string,
  lead: Pick<Lead, "client_name" | "policy_product" | "renewal_date">,
  leadId: number | SQL<number>,
): typeof notifications.$inferInsert {
  return {
    user_id: userId,
    kind: "other",
    title: `New lead assigned: ${clientWithProduct(lead.client_name, lead.policy_product)}`.slice(0, 300),
    body: `${actor.full_name} assigned it to you${lead.renewal_date ? `. Renews ${formatDate(lead.renewal_date)}` : ""}.`.slice(0, 2000),
    lead_id: leadId as number,
  };
}

/** The bell (and WhatsApp) message telling someone they are now an owner of a lead. */
function ownerNotice(
  actor: Actor,
  userId: string,
  lead: Pick<Lead, "client_name" | "policy_product" | "renewal_date">,
  leadId: number,
): typeof notifications.$inferInsert {
  return {
    user_id: userId,
    kind: "other",
    title: `${OWNER_ALERT_PREFIX} ${clientWithProduct(lead.client_name, lead.policy_product)}`.slice(0, 300),
    body: `${actor.full_name} made you an owner of this lead${lead.renewal_date ? `. Renews ${formatDate(lead.renewal_date)}` : ""}.`.slice(0, 2000),
    lead_id: leadId,
  };
}

/** Edits a lead's details. Only admins can change the owner. */
export async function updateLead(
  ctx: DataContext,
  actor: Actor,
  id: number,
  input: Partial<LeadFields> & { assigned_agent_id?: string | null },
  opts: { expectedUpdatedAt?: string | null } = {},
): Promise<void> {
  const before = await findVisible(ctx, actor, id);
  // A form sends the version it was opened with; anything saved since then
  // (a reassignment, a status change, another edit) must not be overwritten.
  if (opts.expectedUpdatedAt && opts.expectedUpdatedAt !== before.updated_at) throw new ConflictError();
  const patch: Partial<Lead> = tidy(pickFields(input));
  applyLostReason(before, patch);
  if (patch.client_name === "") throw new InvalidInputError("Enter the client or company name.");
  if (input.assigned_agent_id !== undefined && input.assigned_agent_id !== before.assigned_agent_id) {
    assertAdmin(actor);
    await assertAssignable(ctx, input.assigned_agent_id);
    patch.assigned_agent_id = input.assigned_agent_id;
  }
  const merged = { ...before, ...patch };
  assertStatusAllowed(actor, merged, merged.status, before.status);
  // Closing the lead on the edit form without touching the renewal date
  // rolls it to next year, like the status menu does.
  let archiveDue: string | undefined;
  if (patch.status && (patch.renewal_date === undefined || patch.renewal_date === before.renewal_date)) {
    const rolled = rolloverForStatusChange(before, patch.status, todayInBusinessTz());
    if (rolled) {
      patch.renewal_date = rolled;
      archiveDue = closedYearTitle(patch.status === "Closed Lost" ? "Closed Lost" : "Auto-renewed", merged, merged.client_code);
    }
  }
  const cycle = await becomeClient(ctx, actor, before, patch);
  if (cycle && archiveDue) archiveDue = closedYearTitle("Auto-renewed", merged, patch.client_code);
  await runLeadBatch(ctx, [
    ...(await leadChangeStatements(ctx, actor, before, patch, { archiveDue, cycle })),
    ...(await companyChangeStatements(ctx, actor, before, patch)),
  ]);
}

/**
 * The statements that copy a change to the company's details (name, POCs,
 * corporate or retail, owner) to its other policy cards, so the company
 * reads the same on every card. Only cards the caller may edit change.
 */
async function companyChangeStatements(ctx: DataContext, actor: Actor, before: Lead, patch: Partial<Lead>): Promise<BatchItem<"sqlite">[]> {
  if (before.account_id === null) return [];
  const keys = [...COMPANY_FIELDS, "assigned_agent_id"] as const;
  const changes = keys.filter((key) => patch[key] !== undefined && patch[key] !== before[key]);
  if (changes.length === 0) return [];
  const siblings = await ctx.db
    .select()
    .from(leads)
    .where(and(eq(leads.account_id, before.account_id), ne(leads.id, before.id), scope(actor)));
  const statements: BatchItem<"sqlite">[] = [];
  for (const sibling of siblings) {
    const change: Partial<Lead> = {};
    for (const key of changes) {
      if (sibling[key] !== patch[key]) (change as Record<string, unknown>)[key] = patch[key];
    }
    // Retail term life on Auto Renewed cannot become Corporate; that card keeps its type.
    if (change.business_type && sibling.status === "Auto Renewed" && !canAutoRenew({ ...sibling, ...change })) delete change.business_type;
    // One bell message for the owner is enough (the edited card sends it).
    statements.push(...(await leadChangeStatements(ctx, actor, sibling, change, { notifyOwner: false })));
  }
  return statements;
}

/**
 * Changes a lead's status. Closing it (Closed Won, Renewed or Closed Lost)
 * ends this year's policy cycle, so the renewal date moves on a year and the
 * countdown is rebuilt for the new date: to `opts.renewalDate` when the person
 * confirmed or edited it (null clears it), otherwise to next year's date
 * worked out here (see src/lib/renewal-rollover.ts).
 */
export async function setLeadStatus(
  ctx: DataContext,
  actor: Actor,
  id: number,
  status: unknown,
  opts: { renewalDate?: string | null; lostReason?: string; lostReasonDetail?: string } = {},
): Promise<void> {
  if (!isLeadStatus(status)) throw new InvalidInputError("Unknown status.");
  const before = await findVisible(ctx, actor, id);
  assertStatusAllowed(actor, before, status, before.status);
  const patch: Partial<Lead> = tidy({ status, lost_reason: (opts.lostReason ?? undefined) as Lead["lost_reason"] | undefined, lost_reason_detail: opts.lostReasonDetail });
  for (const key of ["lost_reason", "lost_reason_detail"] as const) if (patch[key] === undefined) delete patch[key];
  applyLostReason(before, patch);
  if (opts.renewalDate !== undefined && closesCycle(status)) {
    if (opts.renewalDate !== null && !isIsoDate(opts.renewalDate)) throw new InvalidInputError("Pick a valid renewal date.");
    patch.renewal_date = opts.renewalDate;
  } else {
    const rolled = rolloverForStatusChange(before, status, todayInBusinessTz());
    if (rolled) patch.renewal_date = rolled;
  }
  const cycle = await becomeClient(ctx, actor, before, patch);
  const verb = status === "Closed Lost" ? "Closed Lost" : status === "Auto Renewed" ? "Auto-renewed" : "Closed";
  const archiveDue =
    status !== before.status && patch.renewal_date !== undefined && closesCycle(status)
      ? closedYearTitle(verb, before, patch.client_code ?? before.client_code)
      : undefined;
  await writeLead(ctx, actor, before, patch, { archiveDue, cycle });
}

/** How many closed leads (won, renewed or lost) the caller can see still carry a renewal date that has passed. */
export async function countClosedLeadsToRoll(ctx: DataContext, actor: Actor, today: string = todayInBusinessTz()): Promise<number> {
  const [row] = await ctx.db
    .select({ n: count() })
    .from(leads)
    .where(and(scope(actor), inArray(leads.status, [...CYCLE_CLOSING_STATUSES]), lt(leads.renewal_date, today)));
  return row?.n ?? 0;
}

/** At most this many leads per "roll forward" press, to keep one request's CPU small. */
export const ROLL_FORWARD_BATCH = 100;

/**
 * Moves closed leads whose renewal date has passed to their next renewal
 * date (whole years on, after today) and rebuilds their countdowns: the
 * one-off catch-up for leads closed before the rollover existed. Admins only.
 * Returns how many moved and how many are left for another press.
 */
export async function rollForwardClosedLeads(
  ctx: DataContext,
  actor: Actor,
  today: string = todayInBusinessTz(),
): Promise<{ rolled: number; remaining: number }> {
  assertAdmin(actor);
  const due = and(inArray(leads.status, [...CYCLE_CLOSING_STATUSES]), lt(leads.renewal_date, today));
  const [rows, renewal] = await Promise.all([
    ctx.db.select().from(leads).where(due).orderBy(asc(leads.renewal_date), asc(leads.id)).limit(ROLL_FORWARD_BATCH),
    renewalSettings(ctx),
  ]);
  const statements: BatchItem<"sqlite">[] = [];
  for (const before of rows) {
    const next = nextRenewalDate(before.renewal_date, today);
    if (!next) continue;
    const verb = before.status === "Auto Renewed" ? "Auto-renewed" : "Closed Lost";
    const archiveDue = closedYearTitle(verb, before, before.client_code);
    statements.push(...(await leadChangeStatements(ctx, actor, before, { renewal_date: next }, { renewal, archiveDue })));
  }
  await runLeadBatch(ctx, statements);
  return { rolled: rows.length, remaining: await countClosedLeadsToRoll(ctx, actor, today) };
}

/**
 * The nightly move of Auto Renewed (retail term life) policies: each one whose
 * renewal date has passed renewed itself, so its date moves on a year, its
 * client code moves to the new policy year, the year is added to its Policy
 * history and the passed date stays on the calendar as "Auto-renewed". Run by
 * the cron as the system (no actor). Returns how many moved.
 */
export async function rollAutoRenewals(ctx: DataContext, today: string = todayInBusinessTz(), limit = ROLL_FORWARD_BATCH): Promise<number> {
  const [rows, renewal] = await Promise.all([
    ctx.db
      .select()
      .from(leads)
      .where(and(eq(leads.status, "Auto Renewed"), lt(leads.renewal_date, today)))
      .orderBy(asc(leads.renewal_date), asc(leads.id))
      .limit(limit),
    renewalSettings(ctx),
  ]);
  let next = await lastClientNo(ctx);
  const statements: BatchItem<"sqlite">[] = [];
  const stamp = now();
  for (const before of rows) {
    const rolled = nextRenewalDate(before.renewal_date, today);
    if (!rolled || !before.renewal_date) continue;
    // The policy year that just began started on the passed renewal date.
    const start = addYears(rolled, -1);
    const clientNo = before.client_no ?? ++next;
    const code = clientCode(clientNo, policyYear(start, today));
    const patch: Partial<Lead> = { renewal_date: rolled, client_no: clientNo, client_code: code };
    statements.push(
      ...(await leadChangeStatements(ctx, null, before, patch, {
        renewal,
        archiveDue: closedYearTitle("Auto-renewed", before, code),
        cycle: () =>
          ctx.db.insert(leadTransactions).values({
            lead_id: before.id,
            transaction_date: today,
            policy_start_date: start,
            policy_end_date: rolled,
            policy_status: "Policy Yet to Receive",
            kind: "auto_renewed",
            verification: "not_checked",
            client_code: code,
            product: before.policy_product,
            previous_renewal_date: before.renewal_date,
            next_renewal_date: rolled,
            confirmed_at: stamp,
            created_at: stamp,
            updated_at: stamp,
          }),
      })),
    );
  }
  await runLeadBatch(ctx, statements);
  return rows.length;
}

/**
 * The automatic move of passed renewals to next year (run by the cron as the
 * system, no actor), so last year's lost or missed renewals show on next
 * year's calendar without anyone moving them:
 *   * Closed Lost: as soon as the date passes;
 *   * still open (Prospect, Quoted, Follow-up): once the date is more than
 *     MISSED_RENEWAL_GRACE_DAYS past, so the team still sees it overdue first.
 * The passed due date stays on the calendar as a completed entry ("Closed
 * Lost: ..." or "Missed renewal: ..."). Closed Won and Closed Awaiting Policy
 * are left alone: their next date comes from the policy upload, and an
 * overdue client is a warning to act on. Returns how many moved.
 */
export async function rollMissedRenewals(ctx: DataContext, today: string = todayInBusinessTz(), limit = ROLL_FORWARD_BATCH): Promise<number> {
  const missedBefore = addDays(today, -MISSED_RENEWAL_GRACE_DAYS);
  const [rows, renewal] = await Promise.all([
    ctx.db
      .select()
      .from(leads)
      .where(
        or(
          and(eq(leads.status, LOST_STATUS), lt(leads.renewal_date, today)),
          and(inArray(leads.status, [...OPEN_PIPELINE_STATUSES]), lt(leads.renewal_date, missedBefore)),
        ),
      )
      .orderBy(asc(leads.renewal_date), asc(leads.id))
      .limit(limit),
    renewalSettings(ctx),
  ]);
  const statements: BatchItem<"sqlite">[] = [];
  let moved = 0;
  for (const before of rows) {
    const next = nextRenewalDate(before.renewal_date, today);
    if (!next) continue;
    const archiveDue = closedYearTitle(before.status === LOST_STATUS ? "Closed Lost" : "Missed renewal", before, before.client_code);
    statements.push(...(await leadChangeStatements(ctx, null, before, { renewal_date: next }, { renewal, archiveDue })));
    moved++;
  }
  await runLeadBatch(ctx, statements);
  return moved;
}

/** Gives a lead to an active team member, or unassigns it. Admins only. */
export async function assignLead(ctx: DataContext, actor: Actor, id: number, agentId: string | null): Promise<void> {
  assertAdmin(actor);
  await assertAssignable(ctx, agentId);
  // The company's other policy cards go with it, so one agent works the account.
  const before = await findVisible(ctx, actor, id);
  const patch = { assigned_agent_id: agentId };
  await runLeadBatch(ctx, [...(await leadChangeStatements(ctx, actor, before, patch)), ...(await companyChangeStatements(ctx, actor, before, patch))]);
}

/**
 * Gives many leads to one active team member (or unassigns them) in a single
 * batch, with an audit row per lead and one bell message for the new owner.
 * Admins only. Returns how many leads changed hands.
 */
export async function reassignLeads(ctx: DataContext, actor: Actor, ids: number[], agentId: string | null): Promise<number> {
  assertAdmin(actor);
  const unique = [...new Set(ids)].filter((id) => Number.isInteger(id) && id > 0);
  if (unique.length === 0) throw new InvalidInputError("Select at least one lead.");
  if (unique.length > BULK_LIMIT) throw new InvalidInputError(`Reassign at most ${BULK_LIMIT} leads at a time.`);
  await assertAssignable(ctx, agentId);
  const befores = await ctx.db.select().from(leads).where(inArray(leads.id, unique));
  const statements: BatchItem<"sqlite">[] = [];
  let moved = 0;
  for (const before of befores) {
    if (before.assigned_agent_id === agentId) continue;
    statements.push(
      ...(await leadChangeStatements(ctx, actor, before, { assigned_agent_id: agentId }, { notifyOwner: false, clearCoOwners: true })),
    );
    moved++;
  }
  if (moved === 0) return 0;
  if (agentId && agentId !== actor.id) {
    statements.push(
      ctx.db.insert(notifications).values({
        user_id: agentId,
        kind: "other",
        title: moved === 1 ? "1 lead reassigned to you" : `${moved} leads reassigned to you`,
        body: `${actor.full_name} reassigned them to you. Open Leads to see them.`.slice(0, 2000),
      }),
    );
  }
  await runLeadBatch(ctx, statements);
  return moved;
}

/** At most this many owners on one lead. */
export const MAX_LEAD_OWNERS = 6;

async function assertActiveMembers(ctx: DataContext, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const found = await ctx.db
    .select({ id: profiles.id })
    .from(profiles)
    .where(and(inArray(profiles.id, ids), eq(profiles.is_active, true)));
  if (found.length !== ids.length) throw new InvalidInputError("Pick active team members only.");
}

/**
 * Sets every owner of a lead at once (equal co-owners). The current first
 * owner stays first while they remain an owner; otherwise the first person
 * listed takes their place (and its renewal entries). No owners = unassigned.
 * New owners get a bell message; an audit row records the change. Admins only.
 */
export async function setLeadOwners(ctx: DataContext, actor: Actor, id: number, ownerIds: string[]): Promise<string[]> {
  assertAdmin(actor);
  const wanted = [...new Set(ownerIds.filter((o) => typeof o === "string" && o))];
  if (wanted.length > MAX_LEAD_OWNERS) throw new InvalidInputError(`A lead can have at most ${MAX_LEAD_OWNERS} owners.`);
  await assertActiveMembers(ctx, wanted);
  const before = await findVisible(ctx, actor, id);
  const current = await ownersOfLead(ctx, id);
  const first = wanted.length === 0 ? null : before.assigned_agent_id && wanted.includes(before.assigned_agent_id) ? before.assigned_agent_id : wanted[0];
  const coOwners = wanted.filter((o) => o !== first);
  const next = first ? [first, ...coOwners] : [];
  if (next.length === current.length && next.every((o) => current.includes(o)) && first === before.assigned_agent_id) return current;

  const statements: BatchItem<"sqlite">[] = [
    ...(await leadChangeStatements(ctx, actor, before, { assigned_agent_id: first }, { notifyOwner: false })),
    ctx.db
      .delete(leadOwners)
      .where(and(eq(leadOwners.lead_id, id), coOwners.length ? notInArray(leadOwners.user_id, coOwners) : undefined)),
    ...coOwners.map((userId) => ctx.db.insert(leadOwners).values({ lead_id: id, user_id: userId, added_by: actor.id }).onConflictDoNothing()),
    auditInsert(ctx, actor, "lead_owners", id, "UPDATE", { owners: current }, { owners: next }),
  ];
  for (const userId of next) {
    if (current.includes(userId) || userId === actor.id) continue;
    statements.push(ctx.db.insert(notifications).values(ownerNotice(actor, userId, before, id)));
  }
  await runLeadBatch(ctx, statements);
  return next;
}

/**
 * Adds one person as an owner of many leads (bulk "Add co-owner"): an
 * unassigned lead becomes theirs, any other lead gains them as a co-owner.
 * One bell message. Admins only. Returns how many leads gained them.
 */
export async function addLeadOwner(ctx: DataContext, actor: Actor, ids: number[], userId: string): Promise<number> {
  assertAdmin(actor);
  const unique = [...new Set(ids)].filter((i) => Number.isInteger(i) && i > 0);
  if (unique.length === 0) throw new InvalidInputError("Select at least one lead.");
  if (unique.length > BULK_LIMIT) throw new InvalidInputError(`Change at most ${BULK_LIMIT} leads at a time.`);
  if (!userId) throw new InvalidInputError("Pick who to add.");
  await assertActiveMembers(ctx, [userId]);
  const befores = await ctx.db.select().from(leads).where(inArray(leads.id, unique));
  const owners = await ownersOf(ctx, unique);
  const statements: BatchItem<"sqlite">[] = [];
  let added = 0;
  let lastAdded = 0;
  for (const before of befores) {
    const current = owners.get(before.id) ?? [];
    if (current.includes(userId)) continue;
    if (current.length >= MAX_LEAD_OWNERS) continue;
    if (!before.assigned_agent_id) {
      statements.push(...(await leadChangeStatements(ctx, actor, before, { assigned_agent_id: userId }, { notifyOwner: false })));
    } else {
      statements.push(
        ctx.db.insert(leadOwners).values({ lead_id: before.id, user_id: userId, added_by: actor.id }).onConflictDoNothing(),
        auditInsert(ctx, actor, "lead_owners", before.id, "UPDATE", { owners: current }, { owners: [...current, userId] }),
      );
    }
    added++;
    lastAdded = before.id;
  }
  if (added === 0) return 0;
  if (userId !== actor.id) {
    statements.push(
      ctx.db.insert(notifications).values({
        user_id: userId,
        kind: "other",
        title: `${OWNER_ALERT_PREFIX} ${added === 1 ? "you now own 1 more lead" : `you now own ${added} more leads`}`,
        body: `${actor.full_name} added you as an owner. Open Leads to see them.`.slice(0, 2000),
        // One lead: link it, so WhatsApp can carry the lead's link.
        ...(added === 1 ? { lead_id: lastAdded } : {}),
      }),
    );
  }
  await runLeadBatch(ctx, statements);
  return added;
}

/**
 * Shares many leads out across several active team members in turn, earliest
 * renewal first, so each gets an even count and a fair mix of urgent ones.
 * One batch, an audit row per lead that changes hands, one bell message per
 * agent. Admins only. Returns how many leads each agent received (by id; a
 * lead already theirs is not counted).
 */
export async function distributeLeads(
  ctx: DataContext,
  actor: Actor,
  ids: number[],
  agentIds: string[],
): Promise<Record<string, number>> {
  assertAdmin(actor);
  const unique = [...new Set(ids)].filter((id) => Number.isInteger(id) && id > 0);
  if (unique.length === 0) throw new InvalidInputError("Select at least one lead.");
  if (unique.length > BULK_LIMIT) throw new InvalidInputError(`Share out at most ${BULK_LIMIT} leads at a time.`);
  const agents = [...new Set(agentIds.filter((id) => typeof id === "string" && id))];
  if (agents.length === 0) throw new InvalidInputError("Pick at least one agent to share the leads with.");
  const activeAgents = await ctx.db
    .select({ id: profiles.id })
    .from(profiles)
    .where(and(inArray(profiles.id, agents), eq(profiles.is_active, true)));
  if (activeAgents.length !== agents.length) throw new InvalidInputError("Pick active team members only.");

  const befores = await ctx.db.select().from(leads).where(inArray(leads.id, unique));
  // Earliest renewal first (no date last), then oldest lead: the order the turns go in.
  befores.sort(
    (a, b) =>
      (a.renewal_date ?? "9999-12-31").localeCompare(b.renewal_date ?? "9999-12-31") || a.id - b.id,
  );
  const statements: BatchItem<"sqlite">[] = [];
  const given: Record<string, number> = Object.fromEntries(agents.map((id) => [id, 0]));
  for (const [i, before] of befores.entries()) {
    const agentId = agents[i % agents.length];
    if (before.assigned_agent_id === agentId) continue;
    statements.push(
      ...(await leadChangeStatements(ctx, actor, before, { assigned_agent_id: agentId }, { notifyOwner: false, clearCoOwners: true })),
    );
    given[agentId]++;
  }
  for (const agentId of agents) {
    const n = given[agentId];
    if (n === 0 || agentId === actor.id) continue;
    statements.push(
      ctx.db.insert(notifications).values({
        user_id: agentId,
        kind: "other",
        title: n === 1 ? "1 lead assigned to you" : `${n} leads assigned to you`,
        body: `${actor.full_name} shared them out across the team. Open Leads to see them.`.slice(0, 2000),
      }),
    );
  }
  await runLeadBatch(ctx, statements);
  return given;
}

/** What someone leaving the team still holds: their leads and their open tasks and meetings. */
export async function countBook(ctx: DataContext, actor: Actor, userId: string): Promise<{ leads: number; tasks: number }> {
  assertAdmin(actor);
  const [[leadCount], [taskCount]] = await ctx.db.batch([
    ctx.db.select({ n: count() }).from(leads).where(ownedBy(userId)),
    ctx.db
      .select({ n: count() })
      .from(events)
      .where(and(eq(events.assigned_agent_id, userId), eq(events.is_system_generated, false), eq(events.is_completed, false))),
  ]);
  return { leads: leadCount?.n ?? 0, tasks: taskCount?.n ?? 0 };
}

/** Leads moved per D1 batch when handing over a whole book. */
const HANDOVER_BATCH = 100;

/**
 * Moves everything a person holds to someone else (or leaves the leads
 * unassigned): every lead assigned to them, with its renewal reminders and
 * an audit row each, and their open tasks and meetings. Used when an agent
 * leaves (users.deactivateUser). Admins only. The receiver gets one bell
 * message. Returns what moved.
 */
export async function handOverBook(
  ctx: DataContext,
  actor: Actor,
  fromId: string,
  toId: string | null,
): Promise<{ leads: number; tasks: number }> {
  assertAdmin(actor);
  if (toId === fromId) throw new InvalidInputError("Pick someone else to take over.");
  await assertAssignable(ctx, toId);
  const renewal = await renewalSettings(ctx);
  let moved = 0;
  // Each round takes the next batch still assigned to them, so a retry after
  // a failure carries on where it stopped.
  for (;;) {
    const befores = await ctx.db
      .select()
      .from(leads)
      .where(eq(leads.assigned_agent_id, fromId))
      .orderBy(asc(leads.id))
      .limit(HANDOVER_BATCH);
    if (befores.length === 0) break;
    const statements: BatchItem<"sqlite">[] = [];
    const owners = await ownersOf(ctx, befores.map((b) => b.id));
    for (const before of befores) {
      // With nobody named to take over, a lead someone else co-owns stays with them.
      const next = toId ?? owners.get(before.id)?.find((id) => id !== fromId) ?? null;
      statements.push(...(await leadChangeStatements(ctx, actor, before, { assigned_agent_id: next }, { notifyOwner: false, renewal })));
    }
    await runLeadBatch(ctx, statements);
    moved += befores.length;
  }

  // Leads they co-owned: the receiver takes their place (unless already an owner).
  const coOwned = await ctx.db
    .select({ lead_id: leadOwners.lead_id, first: leads.assigned_agent_id })
    .from(leadOwners)
    .innerJoin(leads, eq(leads.id, leadOwners.lead_id))
    .where(eq(leadOwners.user_id, fromId));
  if (coOwned.length > 0) {
    const steps: BatchItem<"sqlite">[] = [];
    if (toId) {
      for (const row of coOwned.filter((r) => r.first !== toId)) {
        steps.push(ctx.db.insert(leadOwners).values({ lead_id: row.lead_id, user_id: toId, added_by: actor.id }).onConflictDoNothing());
      }
    }
    steps.push(ctx.db.delete(leadOwners).where(eq(leadOwners.user_id, fromId)));
    steps.push(
      auditInsert(ctx, actor, "lead_owners", `handover:${fromId}`, "UPDATE", { co_owner: fromId, leads: coOwned.length }, { co_owner: toId, leads: coOwned.length }),
    );
    await ctx.db.batch(steps as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
    moved += coOwned.length;
  }

  const open = and(eq(events.assigned_agent_id, fromId), eq(events.is_system_generated, false), eq(events.is_completed, false));
  const openTasks = await ctx.db.select({ id: events.id, title: events.title }).from(events).where(open);
  // Unassigned tasks would vanish from every My Day, so with no new owner
  // they go to the admin doing the handover.
  const taskOwner = toId ?? actor.id;
  if (openTasks.length > 0) {
    await ctx.db.batch([
      ctx.db.update(events).set({ assigned_agent_id: taskOwner, reminder_sent_at: null }).where(open),
      auditInsert(ctx, actor, "events", `handover:${fromId}`, "UPDATE", { assigned_agent_id: fromId, tasks: openTasks.length }, { assigned_agent_id: taskOwner, tasks: openTasks.length }),
    ]);
  }

  const receiver = toId ?? (openTasks.length > 0 ? actor.id : null);
  if (receiver && receiver !== actor.id && (moved > 0 || openTasks.length > 0)) {
    const parts = [moved ? `${moved} lead${moved === 1 ? "" : "s"}` : "", openTasks.length ? `${openTasks.length} open task${openTasks.length === 1 ? "" : "s"}` : ""].filter(Boolean);
    await ctx.db.insert(notifications).values({
      user_id: receiver,
      kind: "other",
      title: `${parts.join(" and ")} handed over to you`.slice(0, 300),
      body: `${actor.full_name} moved them to you from a team member who left. Open Leads and My Day to see them.`.slice(0, 2000),
    });
  }
  return { leads: moved, tasks: openTasks.length };
}

/** A lead as exports write it: owner name, tags and its newest transaction (won or renewed cycle). */
export type ExportedLead = LeadWithAgent & {
  tags: LeadTag[];
  transaction: {
    transaction_date: string;
    policy_start_date: string | null;
    policy_end_date: string | null;
    premium: number | null;
    insurer: string;
    policy_number: string;
    policy_status: string;
    verification: string;
  } | null;
};

/** At most this many leads in one filtered export (one Excel file). */
export const EXPORT_LIMIT = 5000;

// Tags and the newest transaction come with each row, so an export is one
// query whatever its size (D1 caps bound parameters, so no long id lists).
// `leads.id` is written out: in a select list Drizzle leaves a column of the
// only table unqualified, and a bare "id" inside the subquery would be x.id.
const exportColumns = () => ({
  ...getTableColumns(leads),
  co_owner_list: coOwnerListSql(),
  tag_list: sql<string | null>`(select group_concat(t.tag, '|') from ${leadTags} t where t.lead_id = ${leads.id})`,
  tx: sql<string | null>`(select json_object('transaction_date', x.transaction_date, 'policy_start_date', x.policy_start_date,
    'policy_end_date', x.policy_end_date, 'premium', x.premium, 'insurer', x.insurer, 'policy_number', x.policy_number,
    'policy_status', x.policy_status, 'verification', x.verification) from ${leadTransactions} x
    where x.lead_id = leads.id and x.verification != 'pending'
    order by x.transaction_date desc, x.id desc limit 1)`,
});

function shapeExport(rows: (Lead & { tag_list: string | null; tx: string | null; co_owner_list: string | null })[], team: Map<string, string>): ExportedLead[] {
  return withNames(
    rows.map(({ tag_list, tx, ...lead }) => ({
      ...lead,
      tags: (tag_list ? tag_list.split("|") : []).filter(isLeadTag),
      transaction: tx ? (JSON.parse(tx) as ExportedLead["transaction"]) : null,
    })),
    team,
  );
}

/** Leads by id for an Excel export, in the order given, with owner names and tags. Admins only. */
export async function leadsForExport(ctx: DataContext, actor: Actor, ids: number[]): Promise<ExportedLead[]> {
  assertAdmin(actor);
  const unique = [...new Set(ids)].filter((id) => Number.isInteger(id) && id > 0);
  if (unique.length === 0) throw new InvalidInputError("Select at least one lead.");
  if (unique.length > BULK_LIMIT) throw new InvalidInputError(`Export at most ${BULK_LIMIT} leads at a time.`);
  const chunks: number[][] = [];
  for (let i = 0; i < unique.length; i += 90) chunks.push(unique.slice(i, i + 90));
  const [team, ...parts] = await Promise.all([
    teamNames(ctx),
    ...chunks.map((chunk) => ctx.db.select(exportColumns()).from(leads).where(inArray(leads.id, chunk))),
  ]);
  const order = new Map(unique.map((id, i) => [id, i]));
  return shapeExport(parts.flat(), team).sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
}

/**
 * Every lead matching the leads screen's filters (status, product, closed
 * outcome, policy start dates...), in the screen's sort order, for an Excel
 * export. Admins only. `truncated` says more matched than EXPORT_LIMIT.
 */
export async function leadsForFilteredExport(
  ctx: DataContext,
  actor: Actor,
  filters: LeadFilters,
): Promise<{ leads: ExportedLead[]; truncated: boolean }> {
  assertAdmin(actor);
  const where = and(...filterConditions(actor, filters, todayInBusinessTz()));
  const order = {
    name: [asc(leads.client_name_normalized), asc(leads.id)],
    renewal_asc: [sql`${leads.renewal_date} is null`, asc(leads.renewal_date), asc(leads.id)],
    renewal_desc: [sql`${leads.renewal_date} is null`, desc(leads.renewal_date), asc(leads.id)],
    created: [desc(leads.created_at), desc(leads.id)],
    updated: [desc(leads.updated_at), desc(leads.id)],
  }[filters.sort] ?? [desc(leads.updated_at), desc(leads.id)];
  const [rows, team] = await Promise.all([
    ctx.db.select(exportColumns()).from(leads).where(where).orderBy(...order).limit(EXPORT_LIMIT + 1),
    teamNames(ctx),
  ]);
  return { leads: shapeExport(rows.slice(0, EXPORT_LIMIT), team), truncated: rows.length > EXPORT_LIMIT };
}

/**
 * Replaces a lead's tags. Anyone who can see the lead can tag it; the change
 * is audited so it shows in the lead's history.
 */
export async function setLeadTags(ctx: DataContext, actor: Actor, leadId: number, tags: unknown[]): Promise<LeadTag[]> {
  if (!Array.isArray(tags) || !tags.every(isLeadTag)) throw new InvalidInputError("Unknown tag.");
  const next = [...new Set(tags)] as LeadTag[];
  await findVisible(ctx, actor, leadId);
  const current = (await ctx.db.select({ tag: leadTags.tag }).from(leadTags).where(eq(leadTags.lead_id, leadId))).map((t) => t.tag);
  const added = next.filter((t) => !current.includes(t));
  const removed = current.filter((t) => !next.includes(t));
  if (added.length === 0 && removed.length === 0) return current;
  const statements: BatchItem<"sqlite">[] = [];
  if (removed.length > 0) {
    statements.push(ctx.db.delete(leadTags).where(and(eq(leadTags.lead_id, leadId), inArray(leadTags.tag, removed))));
  }
  if (added.length > 0) {
    statements.push(ctx.db.insert(leadTags).values(added.map((tag) => ({ lead_id: leadId, tag, created_by: actor.id }))));
  }
  statements.push(auditInsert(ctx, actor, "lead_tags", leadId, "UPDATE", { tags: current }, { tags: next }));
  await ctx.db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  return next;
}

/** Clears a lead's duplicate flag and records who did it. Admins only. */
export async function resolveDuplicate(ctx: DataContext, actor: Actor, id: number): Promise<void> {
  assertAdmin(actor);
  const before = await findVisible(ctx, actor, id);
  if (!before.is_duplicate) return;
  await writeLead(ctx, actor, before, {
    is_duplicate: false,
    duplicate_label: "",
    duplicate_resolved_at: now(),
    duplicate_resolved_by: actor.id,
  });
}

/** Deletes a lead with its notes and events, keeping a restorable copy in the bin. Admins only. */
export async function deleteLead(ctx: DataContext, actor: Actor, id: number): Promise<void> {
  // Into the bin (Admin > Deleted & exports), restorable for BIN_DAYS.
  await deleteLeadToBin(ctx, actor, id);
}

export type ContactResult = "poc1" | "poc2" | "notes" | "existing";

function isBlankPoc(name: string, phone: string, email: string): boolean {
  return (name.trim() === "" || name.trim().toLowerCase() === "contact person") && phone.trim() === "" && email.trim() === "";
}

const digitsOf = (value: string) => value.replace(/\D/g, "");

/**
 * Adds a contact to a lead: into the first empty POC slot, else as a line in
 * the notes. A contact already on the lead (same name, email or phone) is left alone.
 */
export async function addLeadContact(
  ctx: DataContext,
  actor: Actor,
  id: number,
  contact: { name?: string; designation?: string; phone?: string; email?: string },
): Promise<ContactResult> {
  let name = (contact.name ?? "").trim();
  const designation = (contact.designation ?? "").trim() || DEFAULT_POC_DESIGNATION;
  const phone = (contact.phone ?? "").trim();
  const email = (contact.email ?? "").trim().toLowerCase();
  if (!name && !phone && !email) throw new InvalidInputError("A contact needs a name, phone or email.");
  if (!name) name = "Contact Person";

  const lead = await findVisible(ctx, actor, id);
  const digits = digitsOf(phone).slice(-10);
  const lowerName = name.toLowerCase();
  if (
    (lowerName !== "contact person" && [lead.poc_name, lead.poc2_name].some((n) => n.trim().toLowerCase() === lowerName)) ||
    (email !== "" && [lead.poc_email_id, lead.poc2_email_id].includes(email)) ||
    (digits.length >= 8 && [lead.poc_contact_number, lead.poc2_contact_number].some((n) => digitsOf(n).includes(digits)))
  ) {
    return "existing";
  }
  if (isBlankPoc(lead.poc_name, lead.poc_contact_number, lead.poc_email_id)) {
    await writeCompanyLead(ctx, actor, lead, { poc_name: name, poc_designation: designation, poc_contact_number: phone, poc_email_id: email });
    return "poc1";
  }
  if (isBlankPoc(lead.poc2_name, lead.poc2_contact_number, lead.poc2_email_id)) {
    await writeCompanyLead(ctx, actor, lead, { poc2_name: name, poc2_designation: designation, poc2_contact_number: phone, poc2_email_id: email });
    return "poc2";
  }
  const reach = [phone, email].filter(Boolean).join(", ");
  const line = `[Additional Contact: ${name} (${designation})${reach ? ` - ${reach}` : ""}]`;
  const notes = lead.notes.trim() === "" ? line : `${lead.notes}\n${line}`;
  if (notes.length > 20000) throw new InvalidInputError("The lead's notes are full. Edit them before adding more contacts.");
  await writeLead(ctx, actor, lead, { notes });
  return "notes";
}

/** Adds a note, signed with the caller's name. */
export async function addLeadNote(ctx: DataContext, actor: Actor, leadId: number, content: string): Promise<LeadNote> {
  const text = content.trim();
  if (!text) throw new InvalidInputError("Write a note first.");
  if (text.length > 5000) throw new InvalidInputError("Keep notes under 5000 characters.");
  await findVisible(ctx, actor, leadId);
  const [note] = await ctx.db
    .insert(leadNotes)
    .values({ lead_id: leadId, content: text, agent_id: actor.id, agent_name: actor.full_name })
    .returning();
  return note;
}

/**
 * Rewrites a note's text. Agents edit only their own notes on leads they can
 * see; admins edit anyone's. The writer and time stay; edited_at records the
 * change and the audit log keeps the old text.
 */
export async function editLeadNote(ctx: DataContext, actor: Actor, noteId: number, content: string): Promise<LeadNote> {
  const text = content.trim();
  if (!text) throw new InvalidInputError("A note can't be empty. Ask an admin to delete it instead.");
  if (text.length > 5000) throw new InvalidInputError("Keep notes under 5000 characters.");
  const note = await ctx.db.query.leadNotes.findFirst({ where: eq(leadNotes.id, noteId) });
  if (!note) throw new InvalidInputError("That note no longer exists.");
  await findVisible(ctx, actor, note.lead_id);
  if (!isAdmin(actor) && note.agent_id !== actor.id) throw new AccessDeniedError("You can only edit your own notes.");
  if (text === note.content) return note;
  const after = { ...note, content: text, edited_at: now() };
  const [[updated]] = await ctx.db.batch([
    ctx.db.update(leadNotes).set({ content: after.content, edited_at: after.edited_at }).where(eq(leadNotes.id, noteId)).returning(),
    auditInsert(ctx, actor, "lead_notes", noteId, "UPDATE", note, after),
  ]);
  return updated;
}

/** Deletes a note. Admins only. */
export async function deleteLeadNote(ctx: DataContext, actor: Actor, noteId: number): Promise<void> {
  assertAdmin(actor);
  const note = await ctx.db.query.leadNotes.findFirst({ where: eq(leadNotes.id, noteId) });
  if (!note) return;
  await ctx.db.batch([
    ctx.db.delete(leadNotes).where(eq(leadNotes.id, noteId)),
    auditInsert(ctx, actor, "lead_notes", noteId, "DELETE", note, null),
  ]);
}

// --- Contact log ------------------------------------------------------------

/** Records a Call, WhatsApp or Email press on a lead the caller can see. */
export async function logLeadContact(
  ctx: DataContext,
  actor: Actor,
  leadId: number,
  channel: unknown,
  withDraft = false,
): Promise<void> {
  if (!isContactChannel(channel)) throw new InvalidInputError("Unknown contact channel.");
  await findVisible(ctx, actor, leadId);
  await ctx.db
    .insert(leadContactLogs)
    .values({ lead_id: leadId, agent_id: actor.id, agent_name: actor.full_name, channel, with_draft: withDraft });
}

/** The latest contact presses on a lead the caller can see, newest first. */
export async function getLeadContactLog(
  ctx: DataContext,
  actor: Actor,
  leadId: number,
  limit = 20,
): Promise<LeadContactLog[]> {
  await findVisible(ctx, actor, leadId);
  return ctx.db
    .select()
    .from(leadContactLogs)
    .where(eq(leadContactLogs.lead_id, leadId))
    .orderBy(desc(leadContactLogs.created_at), desc(leadContactLogs.id))
    .limit(limit);
}

// --- Unread notes from teammates ---------------------------------------------

function unreadWhere(actor: Actor, leadId?: number | null) {
  return and(
    or(isNull(leadNotes.agent_id), ne(leadNotes.agent_id, actor.id)),
    sql`not exists (select 1 from ${leadNoteReads} r where r.note_id = ${leadNotes.id} and r.user_id = ${actor.id})`,
    leadId ? eq(leadNotes.lead_id, leadId) : undefined,
    scope(actor),
  );
}

export type UnreadNote = {
  id: number;
  lead_id: number;
  client_name: string;
  agent_id: string | null;
  agent_name: string;
  content: string;
  created_at: string;
};

/** Teammates' notes on the caller's leads that the caller has not read, newest first. */
export async function unreadLeadNotes(ctx: DataContext, actor: Actor, limit = 50): Promise<UnreadNote[]> {
  return unreadLeadNotesQuery(ctx, actor, limit);
}

/** The query behind unreadLeadNotes, for callers that batch it with others. */
export function unreadLeadNotesQuery(ctx: DataContext, actor: Actor, limit = 50) {
  return ctx.db
    .select({
      id: leadNotes.id,
      lead_id: leadNotes.lead_id,
      client_name: leads.client_name,
      agent_id: leadNotes.agent_id,
      agent_name: leadNotes.agent_name,
      content: leadNotes.content,
      created_at: leadNotes.created_at,
    })
    .from(leadNotes)
    .innerJoin(leads, eq(leads.id, leadNotes.lead_id))
    .where(unreadWhere(actor))
    .orderBy(desc(leadNotes.created_at), desc(leadNotes.id))
    .limit(Math.min(Math.max(limit, 1), 200));
}

export async function countUnreadLeadNotes(ctx: DataContext, actor: Actor): Promise<number> {
  const [row] = await countUnreadLeadNotesQuery(ctx, actor);
  return row?.n ?? 0;
}

/** The query behind countUnreadLeadNotes, for callers that batch it with others. */
export function countUnreadLeadNotesQuery(ctx: DataContext, actor: Actor) {
  return ctx.db
    .select({ n: count().as("n") })
    .from(leadNotes)
    .innerJoin(leads, eq(leads.id, leadNotes.lead_id))
    .where(unreadWhere(actor));
}

/** Marks teammates' notes as read, on one lead or all. Returns how many. */
export async function markLeadNotesRead(ctx: DataContext, actor: Actor, leadId: number | null = null): Promise<number> {
  const unread = await ctx.db
    .select({ id: leadNotes.id })
    .from(leadNotes)
    .innerJoin(leads, eq(leads.id, leadNotes.lead_id))
    .where(unreadWhere(actor, leadId));
  if (unread.length === 0) return 0;
  // D1 caps bound parameters per statement; insert in chunks.
  const ids = unread.map((n) => n.id);
  const statements: BatchItem<"sqlite">[] = [];
  for (let i = 0; i < ids.length; i += 40) {
    statements.push(
      ctx.db
        .insert(leadNoteReads)
        .values(ids.slice(i, i + 40).map((note_id) => ({ note_id, user_id: actor.id })))
        .onConflictDoNothing(),
    );
  }
  await ctx.db.batch(statements as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
  return ids.length;
}



// --- Policy cards of one company ---------------------------------------------
//
// A company can hold several policies with us (GMC, GPA, WC...). Each policy is
// a card: a lead row with its own product, renewal date, status, reminders and
// policy history, and every card of the company shares leads.account_id. The
// company's details (name, POCs, owner, corporate or retail) are kept the same
// on all its cards (companyChangeStatements), and its cards never flag each
// other as duplicates.

/** What one new policy card can be given; the company's details come from the card it is added to. */
export type PolicyCardInput = Partial<
  Pick<
    LeadFields,
    | "type"
    | "policy_product"
    | "sub_product_name"
    | "renewal_date"
    | "status"
    | "premium_inr"
    | "insurer_name"
    | "policy_number"
    | "relationship_manager"
    | "lost_reason"
    | "lost_reason_detail"
  >
>;

export type PolicyCard = {
  id: number;
  policy_product: Lead["policy_product"];
  sub_product_name: string;
  type: Lead["type"];
  status: Lead["status"];
  renewal_date: string | null;
  premium_inr: number | null;
  client_code: string | null;
  assigned_agent_name: string;
  /** False when the card belongs to someone else: only its product and owner are shown. */
  visible: boolean;
};

/** All policy cards of the lead's company, the lead's own included, oldest first. */
export async function listPolicyCards(ctx: DataContext, actor: Actor, leadId: number): Promise<PolicyCard[]> {
  const lead = await findVisible(ctx, actor, leadId);
  const rows =
    lead.account_id === null
      ? [lead]
      : await ctx.db.select().from(leads).where(eq(leads.account_id, lead.account_id)).orderBy(asc(leads.id));
  const [team, owners] = await Promise.all([teamNames(ctx), ownersOf(ctx, rows.map((r) => r.id))]);
  return rows.map((row) => {
    const rowOwners = owners.get(row.id) ?? [];
    const visible = isAdmin(actor) || rowOwners.includes(actor.id);
    return {
      id: row.id,
      policy_product: row.policy_product,
      sub_product_name: row.sub_product_name,
      type: row.type,
      status: visible ? row.status : "Prospect",
      renewal_date: visible ? row.renewal_date : null,
      premium_inr: visible ? row.premium_inr : null,
      client_code: visible ? row.client_code : null,
      assigned_agent_name: rowOwners.length ? rowOwners.map((id) => team.get(id) ?? "A former user").join(", ") : "Unassigned",
      visible,
    };
  });
}

/**
 * Adds a policy card to the company of `leadId`: a new lead with the
 * company's name, POCs, owner, source and group, and the card's own policy
 * details. Returns the new card's id.
 */
export async function addPolicyCard(ctx: DataContext, actor: Actor, leadId: number, card: PolicyCardInput): Promise<number> {
  let source = await findVisible(ctx, actor, leadId);
  if (source.account_id === null) {
    // The company's first card becomes the account every later card points at.
    await writeLead(ctx, actor, source, { account_id: source.id });
    source = await findVisible(ctx, actor, leadId);
  }
  const accountId = source.account_id ?? source.id;
  const company: NewLead = {
    client_name: source.client_name,
    business_type: source.business_type,
    address: source.address,
    poc_name: source.poc_name,
    poc_designation: source.poc_designation,
    poc_contact_number: source.poc_contact_number,
    poc_email_id: source.poc_email_id,
    poc2_name: source.poc2_name,
    poc2_designation: source.poc2_designation,
    poc2_contact_number: source.poc2_contact_number,
    poc2_email_id: source.poc2_email_id,
    lead_source: source.lead_source,
    company_group_id: source.company_group_id,
    assigned_agent_id: source.assigned_agent_id,
    // The owner already heard about the company; one more card is no news.
    notifyOwner: false,
  };
  return createLead(ctx, actor, { ...company, ...card }, { accountId });
}

/**
 * Makes `otherId` (and any cards already with it) policy cards of the same
 * company as `leadId`: for leads that were entered separately, one per
 * product. They take this lead's company name and group, and stop being
 * flagged as duplicates of each other. Agents can link only their own leads.
 */
export async function linkPolicyCards(ctx: DataContext, actor: Actor, leadId: number, otherId: number): Promise<void> {
  if (leadId === otherId) throw new InvalidInputError("Pick another lead to link.");
  const [lead, other] = [await findVisible(ctx, actor, leadId), await findVisible(ctx, actor, otherId)];
  const accountId = lead.account_id ?? lead.id;
  if (other.account_id !== null && other.account_id === accountId) return;
  const moving = other.account_id === null ? [other] : await ctx.db.select().from(leads).where(eq(leads.account_id, other.account_id));
  const movingOwners = isAdmin(actor) ? null : await ownersOf(ctx, moving.map((row) => row.id));
  if (movingOwners && moving.some((row) => !movingOwners.get(row.id)?.includes(actor.id))) {
    throw new AccessDeniedError("Some cards of that company belong to someone else. Ask your admin to link them.");
  }
  const statements: BatchItem<"sqlite">[] = [];
  if (lead.account_id === null) statements.push(...(await leadChangeStatements(ctx, actor, lead, { account_id: accountId })));
  for (const row of moving) {
    statements.push(
      ...(await leadChangeStatements(
        ctx,
        actor,
        row,
        { account_id: accountId, client_name: lead.client_name, company_group_id: lead.company_group_id },
        { notifyOwner: false },
      )),
    );
  }
  await runLeadBatch(ctx, statements);
  await refreshDuplicateFlags(ctx, actor, accountId);
}

/** Recomputes the duplicate flag of every card of one company (after cards joined it). */
async function refreshDuplicateFlags(ctx: DataContext, actor: Actor, accountId: number): Promise<void> {
  const cards = await ctx.db.select().from(leads).where(eq(leads.account_id, accountId));
  const statements: BatchItem<"sqlite">[] = [];
  for (const card of cards) {
    const dup = await duplicateState(ctx, card.client_name, card.id, accountId);
    if (dup.is_duplicate === card.is_duplicate && dup.duplicate_label === card.duplicate_label) continue;
    statements.push(...(await leadChangeStatements(ctx, actor, card, dup, { notifyOwner: false })));
  }
  await runLeadBatch(ctx, statements);
}
