import "server-only";

import { and, asc, desc, eq, gte, inArray, isNull, lte, or, sql } from "drizzle-orm";

import {
  AMOUNT_MAX,
  DAILY_DUE_PREFIX,
  DAILY_MISSED_PREFIX,
  DAILY_SENT_PREFIX,
  dayState,
  deadlineOf,
  isOpenDay,
  isWorkingDay,
  ITEM_CLIENT_MAX,
  ITEM_NOTE_MAX,
  ITEMS_PER_DAY_MAX,
  LABEL_COLORS,
  LABEL_NAME_MAX,
  MOODS,
  rupees,
  streakOf,
  SUMMARY_MAX,
  WORK_STAGE_LABELS,
  WORK_STAGES,
  type DayState,
  type ItemSource,
  type LabelColor,
  type Mood,
  type UpdateStatus,
  type WorkStage,
} from "@/lib/daily-updates";
import { addDays, formatDate, isIsoDate, startOfBusinessDay, todayInBusinessTz } from "@/lib/dates";

import {
  appSettings,
  businessHolidays,
  dailyLabels,
  dailyUpdateItems,
  dailyUpdates,
  leads,
  leadTransactions,
  notifications,
  profiles,
} from "../db/schema";
import { queryActivity } from "./activity";
import { assertTech, isAdmin, isTech, type Actor } from "./actor";
import { auditInsert } from "./audit";
import type { DataContext } from "./context";
import { AccessDeniedError, InvalidInputError } from "./errors";
import { leadScope } from "./owners";

// The daily update desk (Ash, 2026-12-11): each agent sends a short update
// of their day, made of labelled lines, instead of the Excel Daily Register.
//
// Who sees what (enforced here, whatever the screen shows):
//   * Everyone sees and writes only their own updates.
//   * Reviewers read everyone's: the admins picked on Admin > Daily updates
//     ("daily_update_reviewers" in app_settings), or every active admin while
//     none are picked. The tech team always can. Other admins cannot.
//   * Team labels are made by admins and offered to all; a personal label is
//     seen only by the person who made it.
//
// The day rules (deadline, Late, Missed, days off) are in src/lib/daily-updates.ts.
// Reminders at 17:00 and 20:30 and the missed list at 00:05 run from the
// per-minute cron (src/worker/scheduled.ts) as daily jobs.

export const REVIEWERS_SETTING = "daily_update_reviewers";
/** How far back the history and streak look. */
const HISTORY_DAYS = 30;
const STREAK_DAYS = 120;
/** How far ahead or back leave can be marked. */
const LEAVE_WINDOW_DAYS = 60;
/** The longest export, in days. */
const EXPORT_MAX_DAYS = 93;

// --- Reviewers -------------------------------------------------------------

async function configuredReviewers(ctx: DataContext): Promise<string[]> {
  const row = await ctx.db.query.appSettings.findFirst({ where: eq(appSettings.key, REVIEWERS_SETTING) });
  const value = row?.value;
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/** The people who read everyone's updates: the picked admins still active, else every active admin. */
export async function reviewerIds(ctx: DataContext): Promise<string[]> {
  const [chosen, admins] = await Promise.all([
    configuredReviewers(ctx),
    ctx.db
      .select({ id: profiles.id })
      .from(profiles)
      .where(and(eq(profiles.role, "ADMIN"), eq(profiles.is_active, true))),
  ]);
  const active = admins.map((a) => a.id);
  const picked = chosen.filter((id) => active.includes(id));
  return picked.length > 0 ? picked : active;
}

/** Whether `actor` may read everyone's daily updates. */
export async function canReviewDaily(ctx: DataContext, actor: Actor): Promise<boolean> {
  if (!actor.is_active || !isAdmin(actor)) return false;
  if (isTech(actor)) return true;
  return (await reviewerIds(ctx)).includes(actor.id);
}

async function assertReviewer(ctx: DataContext, actor: Actor): Promise<void> {
  if (!(await canReviewDaily(ctx, actor))) throw new AccessDeniedError("Only the people picked to review daily updates can see the team's updates.");
}

export type ReviewerSetup = { chosen: string[]; admins: { id: string; full_name: string }[] };

/** Who is picked to review, and the admins who could be. Tech team only. */
export async function reviewerSetup(ctx: DataContext, actor: Actor): Promise<ReviewerSetup> {
  assertTech(actor);
  const [chosen, admins] = await Promise.all([
    configuredReviewers(ctx),
    ctx.db
      .select({ id: profiles.id, full_name: profiles.full_name })
      .from(profiles)
      .where(and(eq(profiles.role, "ADMIN"), eq(profiles.is_active, true)))
      .orderBy(asc(profiles.full_name)),
  ]);
  return { chosen: chosen.filter((id) => admins.some((a) => a.id === id)), admins };
}

/** Picks the reviewers. An empty list means every active admin. Tech team only. */
export async function setReviewers(ctx: DataContext, actor: Actor, ids: string[]): Promise<string[]> {
  assertTech(actor);
  const unique = [...new Set(ids.map((id) => String(id).trim()).filter(Boolean))];
  if (unique.length > 0) {
    const found = await ctx.db
      .select({ id: profiles.id })
      .from(profiles)
      .where(and(inArray(profiles.id, unique), eq(profiles.role, "ADMIN"), eq(profiles.is_active, true)));
    if (found.length !== unique.length) throw new InvalidInputError("Only active admins can review daily updates.");
  }
  const old = await configuredReviewers(ctx);
  await ctx.db.batch([
    ctx.db
      .insert(appSettings)
      .values({ key: REVIEWERS_SETTING, value: unique, description: "Admins who read every agent's daily update (empty: all admins).", updated_by: actor.id })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: unique, updated_at: new Date().toISOString(), updated_by: actor.id } }),
    auditInsert(ctx, actor, "app_settings", REVIEWERS_SETTING, "UPDATE", { value: old }, { value: unique }),
  ]);
  return unique;
}

// --- Days off ----------------------------------------------------------------

async function holidaysBetween(ctx: DataContext, from: string, to: string): Promise<Set<string>> {
  const rows = await ctx.db
    .select({ date: businessHolidays.date })
    .from(businessHolidays)
    .where(and(gte(businessHolidays.date, from), lte(businessHolidays.date, to)));
  return new Set(rows.map((r) => r.date));
}

// --- Labels ------------------------------------------------------------------

export type DailyLabel = { id: number; name: string; stage: WorkStage | null; color: LabelColor; team: boolean };

function toLabel(row: typeof dailyLabels.$inferSelect): DailyLabel {
  return { id: row.id, name: row.name, stage: row.stage, color: row.color, team: row.owner_id === null };
}

/** The labels `actor` can use: team labels first, then their own. */
export async function listLabels(ctx: DataContext, actor: Actor): Promise<DailyLabel[]> {
  const rows = await ctx.db
    .select()
    .from(dailyLabels)
    .where(and(eq(dailyLabels.hidden, false), or(isNull(dailyLabels.owner_id), eq(dailyLabels.owner_id, actor.id))))
    .orderBy(sql`${dailyLabels.owner_id} is not null`, asc(dailyLabels.id));
  return rows.map(toLabel);
}

function cleanLabelName(name: string): string {
  const clean = String(name ?? "").replace(/\s+/g, " ").trim();
  if (!clean) throw new InvalidInputError("Name the label.");
  if (clean.length > LABEL_NAME_MAX) throw new InvalidInputError(`Keep the label under ${LABEL_NAME_MAX} characters.`);
  return clean;
}

function cleanStage(stage: unknown): WorkStage | null {
  if (stage === null || stage === undefined || stage === "") return null;
  if (!WORK_STAGES.includes(stage as WorkStage)) throw new InvalidInputError("Pick a stage from the list.");
  return stage as WorkStage;
}

/**
 * Makes a label. Agents make personal labels; admins can make team labels.
 * A label with the same name already offered to the person is returned instead.
 */
export async function createLabel(
  ctx: DataContext,
  actor: Actor,
  input: { name: string; stage?: string | null; color?: string; team?: boolean },
): Promise<DailyLabel> {
  const name = cleanLabelName(input.name);
  const stage = cleanStage(input.stage);
  const color: LabelColor = LABEL_COLORS.includes(input.color as LabelColor) ? (input.color as LabelColor) : "slate";
  if (input.team && !isAdmin(actor)) throw new AccessDeniedError("Only admins can make team labels.");
  const owner = input.team ? null : actor.id;

  const same = await ctx.db
    .select()
    .from(dailyLabels)
    .where(
      and(
        sql`lower(${dailyLabels.name}) = lower(${name})`,
        owner === null ? isNull(dailyLabels.owner_id) : or(isNull(dailyLabels.owner_id), eq(dailyLabels.owner_id, owner)),
      ),
    );
  const visible = same.find((l) => !l.hidden);
  if (visible) return toLabel(visible);
  const hidden = same.find((l) => l.owner_id === owner);
  if (hidden) {
    const [row] = await ctx.db.update(dailyLabels).set({ hidden: false, stage, color }).where(eq(dailyLabels.id, hidden.id)).returning();
    return toLabel(row);
  }
  const [row] = await ctx.db.insert(dailyLabels).values({ owner_id: owner, name, stage, color }).returning();
  return toLabel(row);
}

/** Stops offering a label (lines that used it keep its name). Your own, or a team label if you are an admin. */
export async function hideLabel(ctx: DataContext, actor: Actor, id: number): Promise<void> {
  const label = await ctx.db.query.dailyLabels.findFirst({ where: eq(dailyLabels.id, id) });
  if (!label) throw new InvalidInputError("That label no longer exists.");
  if (label.owner_id === null ? !isAdmin(actor) : label.owner_id !== actor.id) throw new AccessDeniedError("You can only remove your own labels.");
  await ctx.db.update(dailyLabels).set({ hidden: true }).where(eq(dailyLabels.id, id));
}

// --- Updates and their lines ------------------------------------------------

type UpdateRow = typeof dailyUpdates.$inferSelect;

export type DailyItem = {
  id: number;
  label_id: number | null;
  label: string;
  stage: WorkStage | null;
  lead_id: number | null;
  lead_name: string | null;
  client: string;
  amount: number | null;
  note: string;
  source: ItemSource;
  auto_key: string | null;
};

export type DailyUpdateView = {
  id: number;
  status: UpdateStatus;
  late: boolean;
  submitted_at: string | null;
  summary: string;
  mood: Mood | null;
  leave_by_other: boolean;
};

function toView(row: UpdateRow): DailyUpdateView {
  return {
    id: row.id,
    status: row.status,
    late: row.late,
    submitted_at: row.submitted_at,
    summary: row.summary,
    mood: row.mood,
    leave_by_other: row.leave_by !== null && row.leave_by !== row.user_id,
  };
}

async function itemsOf(ctx: DataContext, updateIds: number[]): Promise<Map<number, DailyItem[]>> {
  const out = new Map<number, DailyItem[]>();
  if (updateIds.length === 0) return out;
  const rows = await ctx.db
    .select({
      update_id: dailyUpdateItems.update_id,
      id: dailyUpdateItems.id,
      label_id: dailyUpdateItems.label_id,
      label: dailyUpdateItems.label,
      stage: dailyUpdateItems.stage,
      lead_id: dailyUpdateItems.lead_id,
      lead_name: leads.client_name,
      client: dailyUpdateItems.client,
      amount: dailyUpdateItems.amount,
      note: dailyUpdateItems.note,
      source: dailyUpdateItems.source,
      auto_key: dailyUpdateItems.auto_key,
    })
    .from(dailyUpdateItems)
    .leftJoin(leads, eq(leads.id, dailyUpdateItems.lead_id))
    .where(inArray(dailyUpdateItems.update_id, updateIds))
    .orderBy(asc(dailyUpdateItems.id));
  for (const { update_id, ...item } of rows) {
    const list = out.get(update_id) ?? [];
    list.push(item);
    out.set(update_id, list);
  }
  return out;
}

async function findUpdate(ctx: DataContext, userId: string, date: string): Promise<UpdateRow | undefined> {
  return ctx.db.query.dailyUpdates.findFirst({ where: and(eq(dailyUpdates.user_id, userId), eq(dailyUpdates.date, date)) });
}

async function ensureUpdate(ctx: DataContext, userId: string, date: string): Promise<UpdateRow> {
  await ctx.db.insert(dailyUpdates).values({ user_id: userId, date }).onConflictDoNothing();
  const row = await findUpdate(ctx, userId, date);
  if (!row) throw new Error("Daily update row missing after insert");
  return row;
}

function checkDate(date: string): string {
  if (!isIsoDate(date)) throw new InvalidInputError("Pick a valid date.");
  return date;
}

function assertOpen(date: string, at: Date): void {
  const today = todayInBusinessTz(at);
  if (date > today) throw new InvalidInputError("You can't write an update for a day that hasn't started.");
  if (!isOpenDay(date, today, at)) throw new InvalidInputError(`The update for ${formatDate(date)} is closed. Updates can be sent late until 10:00 AM the next morning.`);
}

// --- Suggestions from the day's own LMS work --------------------------------

export type Suggestion = {
  auto_key: string;
  label: string;
  label_id: number | null;
  stage: WorkStage | null;
  lead_id: number | null;
  client: string;
  amount: number | null;
  note: string;
};

/** Which label a status move suggests. */
const STATUS_LABELS: Record<string, string> = {
  Quoted: "Quote / Lead shared",
  "Follow-up": "Follow-up",
  "Closed Awaiting Policy": "Payment link sent",
  "Closed Won": "Policy issued",
  "Auto Renewed": "Policy issued",
  "Closed Lost": "Lost / Cancelled",
};

/**
 * Lines the LMS can already fill in from what the person did that day (lead
 * moves, new leads, notes, follow-ups done, calls), one per lead and kind,
 * minus those already on the update. Only the person's own actions.
 */
export async function suggestionsFor(
  ctx: DataContext,
  userId: string,
  date: string,
  taken: ReadonlySet<string>,
  labels: DailyLabel[],
): Promise<Suggestion[]> {
  const actions = await queryActivity(ctx, {
    agentId: userId,
    from: startOfBusinessDay(date),
    to: startOfBusinessDay(addDays(date, 1)),
    limit: 300,
  });
  const byName = new Map(labels.filter((l) => l.team).map((l) => [l.name.toLowerCase(), l]));
  const pick = (name: string) => byName.get(name.toLowerCase()) ?? null;
  const out = new Map<string, Suggestion>();
  // Newest first, so the first action of each key is the latest.
  for (const a of actions) {
    if (!a.lead_exists && a.kind !== "contact") continue;
    let key: string;
    let labelName: string;
    let note = "";
    switch (a.kind) {
      case "status_changed": {
        const to = a.detail.split("→").pop()?.trim() ?? "";
        const name = STATUS_LABELS[to];
        if (!name) continue;
        key = `status:${a.lead_id}:${to}`;
        labelName = name;
        note = a.detail;
        break;
      }
      case "lead_created":
        key = `new:${a.lead_id}`;
        labelName = "New lead added";
        break;
      case "note_added":
        key = `note:${a.lead_id}`;
        labelName = "Follow-up";
        note = a.detail;
        break;
      case "task_completed":
        key = `done:${a.lead_id}`;
        labelName = "Follow-up";
        note = a.detail ? `Done: ${a.detail}` : "Follow-up done";
        break;
      case "contact":
        key = `contact:${a.lead_id}`;
        labelName = a.detail.startsWith("Call") ? "Calls made" : "Follow-up";
        note = a.detail;
        break;
      default:
        continue;
    }
    if (taken.has(key) || out.has(key)) continue;
    const label = pick(labelName);
    out.set(key, {
      auto_key: key,
      label: label?.name ?? labelName,
      label_id: label?.id ?? null,
      stage: label?.stage ?? null,
      lead_id: a.lead_id,
      client: a.lead_name,
      amount: null,
      note: note.slice(0, ITEM_NOTE_MAX),
    });
  }
  const list = [...out.values()];
  // A policy issued carries its premium, from the lead's latest policy year.
  const won = list.filter((s) => s.stage === "issued" && s.lead_id !== null).map((s) => s.lead_id!);
  if (won.length > 0) {
    const years = await ctx.db
      .select({ lead_id: leadTransactions.lead_id, premium: leadTransactions.premium })
      .from(leadTransactions)
      .where(inArray(leadTransactions.lead_id, won))
      .orderBy(desc(leadTransactions.transaction_date), desc(leadTransactions.id));
    const premium = new Map<number, number | null>();
    for (const y of years) if (!premium.has(y.lead_id)) premium.set(y.lead_id, y.premium);
    for (const s of list) if (s.stage === "issued" && s.lead_id !== null) s.amount = premium.get(s.lead_id) ?? null;
  }
  return list.reverse();
}

// --- The person's own desk ----------------------------------------------------

export type DeskDay = {
  date: string;
  state: DayState;
  working: boolean;
  open: boolean;
  update: DailyUpdateView | null;
  items: DailyItem[];
  suggestions: Suggestion[];
};

export type HistoryDay = { date: string; state: DayState; update: DailyUpdateView; items: DailyItem[] };

export type Desk = {
  today: DeskDay;
  /** Yesterday, while it can still be sent late and was not sent. */
  yesterday: DeskDay | null;
  labels: DailyLabel[];
  streak: number;
  history: HistoryDay[];
  /** Whether reminders and Missed apply to this person (agents). */
  expected: boolean;
  deadline: string;
};

async function deskDay(
  ctx: DataContext,
  actor: Actor,
  date: string,
  at: Date,
  holidays: Set<string>,
  row: UpdateRow | undefined,
  labels: DailyLabel[],
): Promise<DeskDay> {
  const items = row ? ((await itemsOf(ctx, [row.id])).get(row.id) ?? []) : [];
  const open = isOpenDay(date, todayInBusinessTz(at), at);
  const taken = new Set(items.map((i) => i.auto_key).filter((k): k is string => k !== null));
  const suggestions = open && row?.status !== "leave" ? await suggestionsFor(ctx, actor.id, date, taken, labels) : [];
  const working = isWorkingDay(date, holidays);
  return { date, state: dayState(row, date, at, working), working, open, update: row ? toView(row) : null, items, suggestions };
}

/** Everything the Daily update page shows the signed-in person. */
export async function myDesk(ctx: DataContext, actor: Actor, at: Date = new Date()): Promise<Desk> {
  const today = todayInBusinessTz(at);
  const yesterday = addDays(today, -1);
  const from = addDays(today, -STREAK_DAYS);
  const [rows, holidays, labels] = await Promise.all([
    ctx.db
      .select()
      .from(dailyUpdates)
      .where(and(eq(dailyUpdates.user_id, actor.id), gte(dailyUpdates.date, from), lte(dailyUpdates.date, today)))
      .orderBy(desc(dailyUpdates.date)),
    holidaysBetween(ctx, from, today),
    listLabels(ctx, actor),
  ]);
  const byDate = new Map(rows.map((r) => [r.date, r]));
  const todayDay = await deskDay(ctx, actor, today, at, holidays, byDate.get(today), labels);
  const yRow = byDate.get(yesterday);
  const yOpen = isOpenDay(yesterday, today, at) && yRow?.status !== "submitted" && yRow?.status !== "leave" && isWorkingDay(yesterday, holidays);
  const yesterdayDay = yOpen ? await deskDay(ctx, actor, yesterday, at, holidays, yRow, labels) : null;

  const past = rows.filter((r) => r.date < today && r.date >= addDays(today, -HISTORY_DAYS) && r.status !== "draft");
  const pastItems = await itemsOf(
    ctx,
    past.map((r) => r.id),
  );
  const history = past.map((r) => ({
    date: r.date,
    state: dayState(r, r.date, at, isWorkingDay(r.date, holidays)),
    update: toView(r),
    items: pastItems.get(r.id) ?? [],
  }));
  return {
    today: todayDay,
    yesterday: yesterdayDay,
    labels,
    streak: streakOf(byDate, today, at, holidays, STREAK_DAYS),
    history,
    expected: actor.role === "AGENT",
    deadline: deadlineOf(today),
  };
}

export type ItemInput = {
  date: string;
  label_id?: number | null;
  /** A label name: used when no label_id; made as a personal label if new. */
  label?: string;
  lead_id?: number | null;
  client?: string;
  amount?: number | null;
  note?: string;
  source?: ItemSource;
  auto_key?: string | null;
};

async function resolveLabel(ctx: DataContext, actor: Actor, input: { label_id?: number | null; label?: string }): Promise<DailyLabel> {
  if (input.label_id) {
    const label = await ctx.db.query.dailyLabels.findFirst({ where: eq(dailyLabels.id, input.label_id) });
    if (!label || label.hidden || (label.owner_id !== null && label.owner_id !== actor.id)) throw new InvalidInputError("Pick a label from your list.");
    return toLabel(label);
  }
  return createLabel(ctx, actor, { name: input.label ?? "" });
}

async function resolveLead(ctx: DataContext, actor: Actor, leadId: number | null | undefined): Promise<{ id: number; client_name: string } | null> {
  if (!leadId) return null;
  const [lead] = await ctx.db
    .select({ id: leads.id, client_name: leads.client_name })
    .from(leads)
    .where(and(eq(leads.id, leadId), leadScope(actor)));
  if (!lead) throw new InvalidInputError("That lead isn't one of yours.");
  return lead;
}

function cleanAmount(amount: number | null | undefined): number | null {
  if (amount === null || amount === undefined || Number.isNaN(amount)) return null;
  if (!Number.isFinite(amount) || amount < 0 || amount > AMOUNT_MAX) throw new InvalidInputError("Check the amount.");
  return Math.round(amount * 100) / 100;
}

function cleanText(value: string | undefined, max: number, what: string): string {
  const clean = String(value ?? "").trim();
  if (clean.length > max) throw new InvalidInputError(`Keep the ${what} under ${max.toLocaleString("en-IN")} characters.`);
  return clean;
}

/** Adds a line to the person's update for `date` (today, or yesterday until 10:00). */
export async function addItem(ctx: DataContext, actor: Actor, input: ItemInput, at: Date = new Date()): Promise<DailyItem> {
  const date = checkDate(input.date);
  assertOpen(date, at);
  const [label, lead] = await Promise.all([resolveLabel(ctx, actor, input), resolveLead(ctx, actor, input.lead_id)]);
  const note = cleanText(input.note, ITEM_NOTE_MAX, "note");
  const client = cleanText(input.client, ITEM_CLIENT_MAX, "client name") || lead?.client_name.slice(0, ITEM_CLIENT_MAX) || "";
  const amount = cleanAmount(input.amount);
  const update = await ensureUpdate(ctx, actor.id, date);
  const [{ count }] = await ctx.db
    .select({ count: sql<number>`count(*)` })
    .from(dailyUpdateItems)
    .where(eq(dailyUpdateItems.update_id, update.id));
  if (count >= ITEMS_PER_DAY_MAX) throw new InvalidInputError(`One day holds up to ${ITEMS_PER_DAY_MAX} lines.`);
  const auto_key = input.auto_key ? String(input.auto_key).slice(0, 80) : null;
  const [row] = await ctx.db
    .insert(dailyUpdateItems)
    .values({
      update_id: update.id,
      label_id: label.id,
      label: label.name,
      stage: label.stage,
      lead_id: lead?.id ?? null,
      client,
      amount,
      note,
      source: input.source === "auto" ? "auto" : "typed",
      auto_key,
    })
    .onConflictDoNothing()
    .returning();
  if (!row) throw new InvalidInputError("That line is already on your update.");
  await ctx.db.update(dailyUpdates).set({ updated_at: at.toISOString() }).where(eq(dailyUpdates.id, update.id));
  return { ...row, lead_name: lead?.client_name ?? null };
}

async function ownItem(ctx: DataContext, actor: Actor, id: number) {
  const [row] = await ctx.db
    .select({ item: dailyUpdateItems, date: dailyUpdates.date, user_id: dailyUpdates.user_id })
    .from(dailyUpdateItems)
    .innerJoin(dailyUpdates, eq(dailyUpdates.id, dailyUpdateItems.update_id))
    .where(eq(dailyUpdateItems.id, id));
  // Someone else's line looks the same as a missing one.
  if (!row || row.user_id !== actor.id) throw new InvalidInputError("That line no longer exists.");
  return row;
}

/** Changes a line of your own update while its day is open. */
export async function updateItem(
  ctx: DataContext,
  actor: Actor,
  id: number,
  patch: Omit<ItemInput, "date" | "auto_key" | "source">,
  at: Date = new Date(),
): Promise<void> {
  const { item, date } = await ownItem(ctx, actor, id);
  assertOpen(date, at);
  const label = patch.label_id !== undefined || patch.label !== undefined ? await resolveLabel(ctx, actor, patch) : null;
  const lead = patch.lead_id !== undefined ? await resolveLead(ctx, actor, patch.lead_id) : undefined;
  await ctx.db
    .update(dailyUpdateItems)
    .set({
      ...(label ? { label_id: label.id, label: label.name, stage: label.stage } : {}),
      ...(lead !== undefined ? { lead_id: lead?.id ?? null } : {}),
      ...(patch.client !== undefined ? { client: cleanText(patch.client, ITEM_CLIENT_MAX, "client name") || lead?.client_name || "" } : {}),
      ...(patch.amount !== undefined ? { amount: cleanAmount(patch.amount) } : {}),
      ...(patch.note !== undefined ? { note: cleanText(patch.note, ITEM_NOTE_MAX, "note") } : {}),
    })
    .where(eq(dailyUpdateItems.id, item.id));
}

/** Removes a line of your own update while its day is open. */
export async function removeItem(ctx: DataContext, actor: Actor, id: number, at: Date = new Date()): Promise<void> {
  const { item, date } = await ownItem(ctx, actor, id);
  assertOpen(date, at);
  await ctx.db.delete(dailyUpdateItems).where(eq(dailyUpdateItems.id, item.id));
}

/**
 * Sends the update for `date`. The first send stamps the time and whether it
 * was late, and tells the reviewers in their bell (not WhatsApp). Sending
 * again while the day is open saves the summary and mood only.
 */
export async function submitDay(
  ctx: DataContext,
  actor: Actor,
  input: { date: string; summary?: string; mood?: string | null },
  at: Date = new Date(),
): Promise<{ late: boolean; first: boolean }> {
  const date = checkDate(input.date);
  assertOpen(date, at);
  const summary = cleanText(input.summary, SUMMARY_MAX, "summary");
  const mood = MOODS.includes(input.mood as Mood) ? (input.mood as Mood) : null;
  const update = await ensureUpdate(ctx, actor.id, date);
  const items = (await itemsOf(ctx, [update.id])).get(update.id) ?? [];
  if (items.length === 0 && !summary) throw new InvalidInputError("Add at least one line, or write in the summary why today had nothing to report.");

  const first = update.status !== "submitted";
  const late = first ? at.getTime() >= Date.parse(deadlineOf(date)) : update.late;
  const stamp = at.toISOString();
  await ctx.db
    .update(dailyUpdates)
    .set({
      status: "submitted",
      summary,
      mood,
      late,
      submitted_at: first ? stamp : update.submitted_at,
      leave_by: null,
      updated_at: stamp,
    })
    .where(eq(dailyUpdates.id, update.id));

  if (first) {
    const reviewers = (await reviewerIds(ctx)).filter((id) => id !== actor.id);
    const total = items.reduce((sum, i) => sum + (i.amount ?? 0), 0);
    const title =
      `${DAILY_SENT_PREFIX} ${actor.full_name}, ${items.length} line${items.length === 1 ? "" : "s"}` +
      (total > 0 ? `, ${rupees(total)}` : "") +
      (late ? ` (late, for ${formatDate(date)})` : "");
    const body = (summary || items.map((i) => `${i.label}${i.client ? `: ${i.client}` : ""}`).join(" · ")).slice(0, 2000);
    const rows = reviewers.map((user_id) => ({ user_id, kind: "other" as const, title: title.slice(0, 300), body, created_at: stamp }));
    for (let i = 0; i < rows.length; i += 10) await ctx.db.insert(notifications).values(rows.slice(i, i + 10));
  }
  return { late, first };
}

/**
 * Marks a day as leave. You can mark your own (today, an open past day, or up
 * to 60 days ahead); a reviewer can mark anyone's within 60 days either way.
 * A day already sent can't be leave.
 */
export async function markLeave(
  ctx: DataContext,
  actor: Actor,
  input: { date: string; userId?: string; on: boolean },
  at: Date = new Date(),
): Promise<void> {
  const date = checkDate(input.date);
  const today = todayInBusinessTz(at);
  const userId = input.userId ?? actor.id;
  const self = userId === actor.id;
  if (self) {
    if (date < today) assertOpen(date, at);
  } else {
    await assertReviewer(ctx, actor);
    const person = await ctx.db.query.profiles.findFirst({ where: eq(profiles.id, userId) });
    if (!person) throw new InvalidInputError("That person no longer exists.");
  }
  if (date > addDays(today, LEAVE_WINDOW_DAYS) || date < addDays(today, -LEAVE_WINDOW_DAYS)) {
    throw new InvalidInputError(`Leave can be marked up to ${LEAVE_WINDOW_DAYS} days either way.`);
  }
  const row = await findUpdate(ctx, userId, date);
  if (row?.status === "submitted") throw new InvalidInputError("That day's update was already sent.");
  if (!input.on) {
    if (row?.status === "leave") {
      await ctx.db.update(dailyUpdates).set({ status: "draft", leave_by: null, updated_at: at.toISOString() }).where(eq(dailyUpdates.id, row.id));
    }
    return;
  }
  const update = row ?? (await ensureUpdate(ctx, userId, date));
  await ctx.db
    .update(dailyUpdates)
    .set({ status: "leave", leave_by: actor.id, updated_at: at.toISOString() })
    .where(eq(dailyUpdates.id, update.id));
  if (!self) await auditInsert(ctx, actor, "daily_updates", update.id, "UPDATE", { status: update.status }, { status: "leave", user_id: userId, date });
}

// --- Reviewers' screens --------------------------------------------------------

export type TeamDayRow = {
  user_id: string;
  full_name: string;
  expected: boolean;
  state: DayState;
  update: DailyUpdateView | null;
  items: DailyItem[];
};

/** Everyone's day: each active agent (and anyone else who wrote one), with their update. Reviewers only. */
export async function teamDay(ctx: DataContext, actor: Actor, date: string, at: Date = new Date()): Promise<{ date: string; working: boolean; rows: TeamDayRow[] }> {
  await assertReviewer(ctx, actor);
  checkDate(date);
  const [people, rows, holidays] = await Promise.all([
    ctx.db
      .select({ id: profiles.id, full_name: profiles.full_name, role: profiles.role, is_active: profiles.is_active })
      .from(profiles)
      .orderBy(asc(profiles.full_name)),
    ctx.db.select().from(dailyUpdates).where(eq(dailyUpdates.date, date)),
    holidaysBetween(ctx, date, date),
  ]);
  const byUser = new Map(rows.map((r) => [r.user_id, r]));
  const items = await itemsOf(
    ctx,
    rows.filter((r) => r.status !== "draft").map((r) => r.id),
  );
  const working = isWorkingDay(date, holidays);
  const out: TeamDayRow[] = [];
  for (const p of people) {
    const row = byUser.get(p.id);
    const expected = p.is_active && p.role === "AGENT";
    if (!expected && (!row || row.status === "draft")) continue;
    // A draft is still private: reviewers see that it isn't sent, not what it says.
    const shown = row && row.status !== "draft" ? row : null;
    out.push({
      user_id: p.id,
      full_name: p.full_name,
      expected,
      state: dayState(row, date, at, working && expected),
      update: shown ? toView(shown) : null,
      items: shown ? (items.get(shown.id) ?? []) : [],
    });
  }
  const order: Record<DayState, number> = { missed: 0, pending: 1, late: 2, submitted: 3, leave: 4, off: 5 };
  out.sort((a, b) => order[a.state] - order[b.state] || a.full_name.localeCompare(b.full_name));
  return { date, working, rows: out };
}

export type MonthGrid = {
  month: string;
  days: string[];
  rows: { user_id: string; full_name: string; states: (DayState | null)[]; sent: number; late: number; missed: number }[];
};

/** Agents by days of a month, each day's state (null for days still ahead). Reviewers only. */
export async function teamMonth(ctx: DataContext, actor: Actor, month: string, at: Date = new Date()): Promise<MonthGrid> {
  await assertReviewer(ctx, actor);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new InvalidInputError("Pick a valid month.");
  const first = `${month}-01`;
  const days: string[] = [];
  for (let d = first; d.startsWith(month); d = addDays(d, 1)) days.push(d);
  const last = days[days.length - 1];
  const today = todayInBusinessTz(at);
  const [people, rows, holidays] = await Promise.all([
    ctx.db
      .select({ id: profiles.id, full_name: profiles.full_name, created_at: profiles.created_at })
      .from(profiles)
      .where(and(eq(profiles.role, "AGENT"), eq(profiles.is_active, true)))
      .orderBy(asc(profiles.full_name)),
    ctx.db
      .select({ user_id: dailyUpdates.user_id, date: dailyUpdates.date, status: dailyUpdates.status, late: dailyUpdates.late })
      .from(dailyUpdates)
      .where(and(gte(dailyUpdates.date, first), lte(dailyUpdates.date, last))),
    holidaysBetween(ctx, first, last),
  ]);
  const key = (u: string, d: string) => `${u}|${d}`;
  const byKey = new Map(rows.map((r) => [key(r.user_id, r.date), r]));
  return {
    month,
    days,
    rows: people.map((p) => {
      const joined = p.created_at.slice(0, 10);
      const states = days.map((d) => (d > today ? null : dayState(byKey.get(key(p.id, d)), d, at, isWorkingDay(d, holidays) && d >= joined)));
      return {
        user_id: p.id,
        full_name: p.full_name,
        states,
        sent: states.filter((s) => s === "submitted").length,
        late: states.filter((s) => s === "late").length,
        missed: states.filter((s) => s === "missed").length,
      };
    }),
  };
}

export type RegisterRow = {
  date: string;
  employee: string;
  client: string;
  policy_type: string;
  insurer: string;
  partner_agent: string;
  progress: string;
  policy_start: string;
  policy_end: string;
  policy_number: string;
  premium: number | null;
  remarks: string;
  label: string;
  status: string;
};

/**
 * Sent updates between two dates as rows of the old Excel Daily Register
 * (one row per line), with policy details from each linked lead's latest
 * policy year. Reviewers only.
 */
export async function registerRows(ctx: DataContext, actor: Actor, from: string, to: string): Promise<RegisterRow[]> {
  await assertReviewer(ctx, actor);
  checkDate(from);
  checkDate(to);
  if (to < from) throw new InvalidInputError("The end date is before the start date.");
  if (addDays(from, EXPORT_MAX_DAYS) < to) throw new InvalidInputError(`Download up to ${EXPORT_MAX_DAYS} days at a time.`);
  const updates = await ctx.db
    .select({ update: dailyUpdates, name: profiles.full_name })
    .from(dailyUpdates)
    .innerJoin(profiles, eq(profiles.id, dailyUpdates.user_id))
    .where(and(gte(dailyUpdates.date, from), lte(dailyUpdates.date, to), sql`${dailyUpdates.status} <> 'draft'`))
    .orderBy(asc(dailyUpdates.date), asc(profiles.full_name));
  const items = await itemsOf(
    ctx,
    updates.map((u) => u.update.id),
  );
  const leadIds = [...new Set([...items.values()].flat().map((i) => i.lead_id).filter((id): id is number => id !== null))];
  const policy = new Map<number, { product: string; insurer: string; number: string; start: string; end: string; premium: number | null }>();
  for (let i = 0; i < leadIds.length; i += 90) {
    const chunk = leadIds.slice(i, i + 90);
    const [leadRows, years] = await Promise.all([
      ctx.db
        .select({ id: leads.id, product: sql<string>`coalesce(nullif(${leads.sub_product_name}, ''), ${leads.policy_product})` })
        .from(leads)
        .where(inArray(leads.id, chunk)),
      ctx.db
        .select()
        .from(leadTransactions)
        .where(inArray(leadTransactions.lead_id, chunk))
        .orderBy(desc(leadTransactions.transaction_date), desc(leadTransactions.id)),
    ]);
    for (const l of leadRows) policy.set(l.id, { product: l.product, insurer: "", number: "", start: "", end: "", premium: null });
    const seen = new Set<number>();
    for (const y of years) {
      if (seen.has(y.lead_id)) continue;
      seen.add(y.lead_id);
      const p = policy.get(y.lead_id);
      if (p) Object.assign(p, { insurer: y.insurer, number: y.policy_number, start: y.policy_start_date ?? "", end: y.policy_end_date ?? "", premium: y.premium });
    }
  }
  const out: RegisterRow[] = [];
  for (const { update, name } of updates) {
    const status = update.status === "leave" ? "On leave" : update.late ? "Sent late" : "Sent on time";
    const lines = items.get(update.id) ?? [];
    const blank = { client: "", policy_type: "", insurer: "", partner_agent: "", policy_start: "", policy_end: "", policy_number: "", premium: null };
    if (lines.length === 0) {
      out.push({ date: update.date, employee: name, ...blank, progress: "", remarks: update.status === "leave" ? "On leave" : update.summary, label: "", status });
      continue;
    }
    for (const line of lines) {
      const p = line.lead_id !== null ? policy.get(line.lead_id) : undefined;
      out.push({
        date: update.date,
        employee: name,
        client: line.lead_name ?? line.client,
        policy_type: p?.product ?? "",
        insurer: p?.insurer ?? "",
        partner_agent: "",
        progress: line.stage ? WORK_STAGE_LABELS[line.stage] : "",
        policy_start: p?.start ?? "",
        policy_end: p?.end ?? "",
        policy_number: p?.number ?? "",
        premium: line.amount ?? (line.stage === "issued" ? (p?.premium ?? null) : null),
        remarks: [line.note, update.summary && line === lines[0] ? `Summary: ${update.summary}` : ""].filter(Boolean).join(" · "),
        label: line.label,
        status,
      });
    }
  }
  return out;
}

// --- Cron jobs ---------------------------------------------------------------

/** People expected to send an update: active agents. */
async function expectedPeople(ctx: DataContext, date: string) {
  const people = await ctx.db
    .select({ id: profiles.id, full_name: profiles.full_name, created_at: profiles.created_at })
    .from(profiles)
    .where(and(eq(profiles.role, "AGENT"), eq(profiles.is_active, true)));
  // Someone added after the day ended wasn't expected that day.
  return people.filter((p) => p.created_at < deadlineOf(date));
}

async function notDone(ctx: DataContext, date: string) {
  const [people, rows] = await Promise.all([
    expectedPeople(ctx, date),
    ctx.db
      .select({ user_id: dailyUpdates.user_id })
      .from(dailyUpdates)
      .where(and(eq(dailyUpdates.date, date), inArray(dailyUpdates.status, ["submitted", "leave"]))),
  ]);
  const done = new Set(rows.map((r) => r.user_id));
  return people.filter((p) => !done.has(p.id));
}

export const REMINDER_TITLES = {
  first: `${DAILY_DUE_PREFIX} send today's update by midnight`,
  last: `${DAILY_DUE_PREFIX} last call, send it before midnight`,
} as const;

/**
 * The 17:00 ("first") and 20:30 ("last") reminders: a bell message (and
 * push, and WhatsApp for people who have it on) to each agent who has not
 * sent today's update. Nothing on days off. Returns how many were sent.
 */
export async function remindDailyUpdates(ctx: DataContext, round: "first" | "last", at: Date = new Date()): Promise<number> {
  const today = todayInBusinessTz(at);
  const holidays = await holidaysBetween(ctx, today, today);
  if (!isWorkingDay(today, holidays)) return 0;
  const pending = await notDone(ctx, today);
  if (pending.length === 0) return 0;
  const title = REMINDER_TITLES[round];
  const already = await ctx.db
    .select({ user_id: notifications.user_id })
    .from(notifications)
    .where(and(eq(notifications.title, title), gte(notifications.created_at, startOfBusinessDay(today))));
  const told = new Set(already.map((n) => n.user_id));
  const body =
    round === "first"
      ? "Your LMS work today is already listed for you on Daily update. Check it, add anything else, and send it before midnight."
      : "Today's daily update isn't sent yet. It takes a minute: open Daily update, check the lines and press Send.";
  const rows = pending
    .filter((p) => !told.has(p.id))
    .map((p) => ({ user_id: p.id, kind: "other" as const, title, body, created_at: at.toISOString() }));
  for (let i = 0; i < rows.length; i += 10) await ctx.db.insert(notifications).values(rows.slice(i, i + 10));
  return rows.length;
}

/**
 * Just after midnight: tells the reviewers who did not send yesterday's
 * update (bell, push in the morning, and WhatsApp). Nothing for a day off or
 * when everyone sent. Returns how many reviewers were told.
 */
export async function reportMissedDailyUpdates(ctx: DataContext, at: Date = new Date()): Promise<number> {
  const date = addDays(todayInBusinessTz(at), -1);
  const holidays = await holidaysBetween(ctx, date, date);
  if (!isWorkingDay(date, holidays)) return 0;
  const missed = await notDone(ctx, date);
  if (missed.length === 0) return 0;
  const names = missed.map((p) => p.full_name).sort((a, b) => a.localeCompare(b));
  const title = `${DAILY_MISSED_PREFIX} ${names.join(", ")} (${formatDate(date)})`.slice(0, 300);
  const body = `Not sent by midnight: ${names.join(", ")}. They can still send it, marked late, until ${formatDate(addDays(date, 1))} 10:00 AM.`.slice(0, 2000);
  const reviewers = await reviewerIds(ctx);
  const rows = reviewers.map((user_id) => ({ user_id, kind: "other" as const, title, body, created_at: at.toISOString() }));
  for (let i = 0; i < rows.length; i += 10) await ctx.db.insert(notifications).values(rows.slice(i, i + 10));
  return rows.length;
}

export type DailyNudge = { state: DayState; lines: number; working: boolean };

/** Today's daily update at a glance, for the person's own My Day banner. One query. */
export async function myDailyNudge(ctx: DataContext, actor: Actor, at: Date = new Date()): Promise<DailyNudge> {
  const today = todayInBusinessTz(at);
  const [row] = await ctx.db.all<{ status: UpdateStatus | null; late: number | null; lines: number; holiday: number }>(sql`
    select u.status as status, u.late as late,
      (select count(*) from ${dailyUpdateItems} i where i.update_id = u.id) as lines,
      exists (select 1 from ${businessHolidays} h where h.date = ${today}) as holiday
    from (select 1) one
    left join ${dailyUpdates} u on u.user_id = ${actor.id} and u.date = ${today}`);
  const working = isWorkingDay(today, row?.holiday ? new Set([today]) : new Set());
  const update = row?.status ? { status: row.status, late: Boolean(row.late) } : null;
  return { state: dayState(update, today, at, working), lines: Number(row?.lines ?? 0), working };
}
