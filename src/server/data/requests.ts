import "server-only";

import { and, eq, gte, inArray, or, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";

import {
  compareQueue,
  inQueue,
  isRequestCategory,
  isRequestDecision,
  isRequestImpact,
  isRequestUrgency,
  requestScore,
  scorePriority,
  REQUEST_DECISION_LABELS,
  type RequestCategory,
  type RequestDecision,
  type RequestImpact,
  type RequestUrgency,
  type ScoreParts,
} from "@/lib/requests";
import type { TaskPriority, TaskStatus } from "@/lib/work-tasks";

import { appSettings, notifications, profiles, workRequests, workTaskMessages, workTasks } from "../db/schema";
import { assertAdmin, type Actor } from "./actor";
import { auditInsert } from "./audit";
import type { DataContext } from "./context";
import { AccessDeniedError, InvalidInputError } from "./errors";
import { createWorkTask } from "./work-tasks";

// Requests desk: the team sends the desk owner (the tech lead) requests from a
// QR code; the approver (the boss) approves, holds or declines them and puts
// them in his order; the owner works the queue top down.
//
// Each request is an ordinary Task Grid task given to the owner (so its
// thread, status, reminders and alerts work as usual) plus a work_requests row.
//
// Who sees what (enforced here):
//   * The owner and the approver see the whole queue: title, details, who
//     asked, score and decision. The form tells the requester so. This is
//     the one place an assigned task is seen by someone other than its two
//     people, and it shows the request, not the task's thread.
//   * A requester sees their own requests, their decision and their place in
//     the queue (a number), never anyone else's.
//   * Only the approver decides and orders. With no approver set up, requests
//     are approved as they come in and the owner works them by score.
//   * Only an admin sets who the owner and approver are.

export const DESK_SETTING_KEY = "requests_desk";
export const DECISION_NOTE_MAX = 500;
/** Closed requests (done or declined) shown for this long. */
const RECENT_CLOSED_DAYS = 30;

export type DeskSettings = { owner_id: string; approver_id: string | null };
export type DeskMember = { id: string; full_name: string };
export type Desk = { owner: DeskMember; approver: DeskMember | null };
export type DeskRole = "owner" | "approver" | "member";

function parseSettings(value: unknown): DeskSettings | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (typeof v.owner_id !== "string" || !v.owner_id) return null;
  return { owner_id: v.owner_id, approver_id: typeof v.approver_id === "string" && v.approver_id ? v.approver_id : null };
}

/** Who runs the desk, or null before an admin sets it up (or once the owner is deactivated). */
export async function getDesk(ctx: DataContext): Promise<Desk | null> {
  const row = await ctx.db.query.appSettings.findFirst({ where: eq(appSettings.key, DESK_SETTING_KEY) });
  const settings = parseSettings(row?.value);
  if (!settings) return null;
  const ids = [settings.owner_id, ...(settings.approver_id ? [settings.approver_id] : [])];
  const people = await ctx.db
    .select({ id: profiles.id, full_name: profiles.full_name, is_active: profiles.is_active })
    .from(profiles)
    .where(inArray(profiles.id, ids));
  const owner = people.find((p) => p.id === settings.owner_id && p.is_active);
  if (!owner) return null;
  const approver = settings.approver_id ? people.find((p) => p.id === settings.approver_id && p.is_active) : undefined;
  return {
    owner: { id: owner.id, full_name: owner.full_name },
    approver: approver ? { id: approver.id, full_name: approver.full_name } : null,
  };
}

export function deskRole(desk: Desk | null, actor: Actor): DeskRole {
  if (!desk) return "member";
  if (desk.owner.id === actor.id) return "owner";
  if (desk.approver?.id === actor.id) return "approver";
  return "member";
}

/** Whether the caller decides and orders requests: the approver, or the owner when there is none. */
function decides(desk: Desk, actor: Actor): boolean {
  return desk.approver ? desk.approver.id === actor.id : desk.owner.id === actor.id;
}

async function requireDesk(ctx: DataContext): Promise<Desk> {
  const desk = await getDesk(ctx);
  if (!desk) throw new InvalidInputError("The requests desk isn't set up yet. Ask an admin to pick who runs it.");
  return desk;
}

/** An admin picks the owner (who works the requests) and, optionally, the approver. */
export async function saveDesk(ctx: DataContext, actor: Actor, input: { owner_id: string; approver_id?: string | null }): Promise<Desk> {
  assertAdmin(actor);
  const ownerId = input.owner_id.trim();
  const approverId = input.approver_id?.trim() || null;
  if (!ownerId) throw new InvalidInputError("Pick who works the requests.");
  if (approverId === ownerId) throw new InvalidInputError("Pick a different person to approve, or leave it empty.");
  const ids = [ownerId, ...(approverId ? [approverId] : [])];
  const people = await ctx.db.select({ id: profiles.id, is_active: profiles.is_active }).from(profiles).where(inArray(profiles.id, ids));
  for (const id of ids) {
    if (!people.find((p) => p.id === id)?.is_active) throw new InvalidInputError("Pick active team members.");
  }
  const before = await ctx.db.query.appSettings.findFirst({ where: eq(appSettings.key, DESK_SETTING_KEY) });
  const value: DeskSettings = { owner_id: ownerId, approver_id: approverId };
  await ctx.db.batch([
    ctx.db
      .insert(appSettings)
      .values({ key: DESK_SETTING_KEY, value, description: "Requests desk: who works the requests and who approves them.", updated_by: actor.id })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updated_by: actor.id } }),
    auditInsert(ctx, actor, "app_settings", DESK_SETTING_KEY, before ? "UPDATE" : "INSERT", before ? { value: before.value } : null, { value }),
  ]);
  return (await getDesk(ctx))!;
}

export type NewRequest = {
  title: string;
  description?: string;
  category?: string;
  urgency?: string;
  impact?: string;
  /** When they need it by (ISO), or null. */
  due_at?: string | null;
  /** "idea" for the approver's dictated ideas; otherwise "qr" or "app". */
  source?: "qr" | "app" | "idea";
};

/** Sends the desk owner a request. Returns the task id and its place in the queue. */
export async function submitRequest(ctx: DataContext, actor: Actor, input: NewRequest, now: Date = new Date()) {
  const desk = await requireDesk(ctx);
  const source = input.source ?? "qr";
  const category: RequestCategory = source === "idea" ? "idea" : isRequestCategory(input.category) ? input.category : "other";
  if (input.urgency && !isRequestUrgency(input.urgency)) throw new InvalidInputError("Pick how urgent it is.");
  if (input.impact && !isRequestImpact(input.impact)) throw new InvalidInputError("Pick who it affects.");
  const urgency: RequestUrgency = (input.urgency as RequestUrgency) || (source === "idea" ? "whenever" : "this_week");
  const impact: RequestImpact = (input.impact as RequestImpact) || (source === "idea" ? "company" : "me");
  if (source === "idea" && !decides(desk, actor)) throw new AccessDeniedError("Only the approver sends ideas from the desk.");
  if (input.due_at && Number.isNaN(Date.parse(input.due_at))) throw new InvalidInputError("Pick a valid date.");
  const dueAt = input.due_at ? new Date(input.due_at).toISOString() : null;

  const score = requestScore({ category, urgency, impact, due_at: dueAt, created_at: now.toISOString() }, now);
  // The approver's own requests and ideas need no approval; nor does anything when no one approves.
  const decision: RequestDecision = !desk.approver || desk.approver.id === actor.id ? "approved" : "pending";

  const task = await createWorkTask(ctx, actor, {
    title: input.title,
    description: input.description,
    priority: scorePriority(score.total),
    due_at: dueAt,
    assignee_id: desk.owner.id,
    tags: ["request", category],
    autoTag: false,
  });
  try {
    await ctx.db.batch([
      ctx.db.insert(workRequests).values({
        task_id: task.id,
        category,
        urgency,
        impact,
        source,
        decision,
        decided_by: decision === "approved" && desk.approver ? actor.id : null,
        decided_at: decision === "approved" && desk.approver ? now.toISOString() : null,
      }),
      auditInsert(ctx, actor, "work_requests", task.id, "INSERT", null, { category, urgency, impact, source, decision }),
    ]);
  } catch (error) {
    // Keep the two together: no task without its request row.
    await ctx.db.delete(workTasks).where(eq(workTasks.id, task.id));
    throw error;
  }
  const queue = await rankedQueue(ctx, now);
  const position = queue.findIndex((q) => q.task_id === task.id) + 1;
  return { id: task.id, decision, position, score: score.total };
}

export type QueueItem = {
  task_id: number;
  title: string;
  description: string;
  status: TaskStatus;
  priority: TaskPriority;
  due_at: string | null;
  requester_id: string | null;
  requester_name: string;
  created_at: string;
  completed_at: string | null;
  category: RequestCategory;
  urgency: RequestUrgency;
  impact: RequestImpact;
  source: "qr" | "app" | "idea";
  decision: RequestDecision;
  boss_rank: number | null;
  decision_note: string;
  decided_at: string | null;
  score: ScoreParts;
  /** Place in the open queue, 1 first; null once closed. */
  position: number | null;
};

async function allRequests(ctx: DataContext, where?: SQL) {
  return ctx.db
    .select({
      task_id: workTasks.id,
      title: workTasks.title,
      description: workTasks.description,
      status: workTasks.status,
      priority: workTasks.priority,
      due_at: workTasks.due_at,
      requester_id: workTasks.created_by,
      requester_name: workTasks.created_by_name,
      created_at: workTasks.created_at,
      completed_at: workTasks.completed_at,
      category: workRequests.category,
      urgency: workRequests.urgency,
      impact: workRequests.impact,
      source: workRequests.source,
      decision: workRequests.decision,
      boss_rank: workRequests.boss_rank,
      decision_note: workRequests.decision_note,
      decided_at: workRequests.decided_at,
    })
    .from(workRequests)
    .innerJoin(workTasks, eq(workTasks.id, workRequests.task_id))
    .where(where);
}

type RequestRow = Awaited<ReturnType<typeof allRequests>>[number];

function toItem(row: RequestRow, now: Date): QueueItem {
  return { ...row, score: requestScore(row, now), position: null };
}

/** The open queue in order (see src/lib/requests.ts), with positions. */
async function rankedQueue(ctx: DataContext, now: Date): Promise<QueueItem[]> {
  const rows = await allRequests(ctx, inArray(workRequests.decision, ["pending", "approved", "on_hold"]));
  return rows
    .filter((r) => inQueue(r.decision, r.status))
    .map((r) => toItem(r, now))
    .sort((a, b) => compareQueue({ ...a, score: a.score.total }, { ...b, score: b.score.total }))
    .map((item, i) => ({ ...item, position: i + 1 }));
}

export type DeskView = {
  desk: Desk;
  role: Exclude<DeskRole, "member">;
  /** Whether the caller approves and orders (the approver, or the owner when there is none). */
  decides: boolean;
  queue: QueueItem[];
  closed: QueueItem[];
  counts: { waiting: number; approved: number; on_hold: number };
};

/** The whole desk, for its owner and approver only. */
export async function deskView(ctx: DataContext, actor: Actor, now: Date = new Date()): Promise<DeskView> {
  const desk = await requireDesk(ctx);
  const role = deskRole(desk, actor);
  if (role === "member") throw new AccessDeniedError("Only the people who run the requests desk see it.");
  const queue = await rankedQueue(ctx, now);
  const since = new Date(now.getTime() - RECENT_CLOSED_DAYS * 24 * 60 * 60_000).toISOString();
  const closedRows = await allRequests(
    ctx,
    or(
      and(eq(workRequests.decision, "declined"), gte(workRequests.decided_at, since)),
      and(eq(workTasks.status, "done"), gte(workTasks.completed_at, since)),
    ),
  );
  const closed = closedRows
    .map((r) => toItem(r, now))
    .sort((a, b) => ((b.completed_at ?? b.decided_at ?? "") > (a.completed_at ?? a.decided_at ?? "") ? 1 : -1))
    .slice(0, 50);
  return {
    desk,
    role,
    decides: decides(desk, actor),
    queue,
    closed,
    counts: {
      waiting: queue.filter((q) => q.decision === "pending").length,
      approved: queue.filter((q) => q.decision === "approved").length,
      on_hold: queue.filter((q) => q.decision === "on_hold").length,
    },
  };
}

/** The caller's own requests, newest first, with their place in the queue. */
export async function myRequests(ctx: DataContext, actor: Actor, now: Date = new Date()): Promise<QueueItem[]> {
  const queue = await rankedQueue(ctx, now);
  const positions = new Map(queue.map((q) => [q.task_id, q.position]));
  const mine = await allRequests(ctx, eq(workTasks.created_by, actor.id));
  return mine
    .map((r) => ({ ...toItem(r, now), position: positions.get(r.task_id) ?? null }))
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
    .slice(0, 50);
}

async function findRequest(ctx: DataContext, taskId: number) {
  const [row] = await allRequests(ctx, eq(workRequests.task_id, taskId));
  if (!row) throw new InvalidInputError("That request no longer exists.");
  return row;
}

function requestNotification(userId: string, taskId: number, title: string, body: string) {
  return { user_id: userId, kind: "other" as const, title: title.slice(0, 300), body: body.slice(0, 2000), task_id: taskId, lead_id: null };
}

/** The approver approves, holds or declines a request (declining needs a reason the requester sees). */
export async function decideRequest(
  ctx: DataContext,
  actor: Actor,
  taskId: number,
  decision: string,
  note = "",
  now: Date = new Date(),
): Promise<void> {
  const desk = await requireDesk(ctx);
  if (!decides(desk, actor)) throw new AccessDeniedError("Only the approver decides requests.");
  if (!isRequestDecision(decision) || decision === "pending") throw new InvalidInputError("Pick approve, hold or decline.");
  const reason = note.replace(/\s+/g, " ").trim();
  if (reason.length > DECISION_NOTE_MAX) throw new InvalidInputError("Keep the note under 500 characters.");
  if (decision === "declined" && !reason) throw new InvalidInputError("Say why it's declined, so they know.");
  const request = await findRequest(ctx, taskId);
  if (request.status === "done") throw new InvalidInputError("That request is already done.");
  if (request.decision === decision && reason === request.decision_note) return;

  const at = now.toISOString();
  const label = REQUEST_DECISION_LABELS[decision].toLowerCase();
  const writes: BatchItem<"sqlite">[] = [
    ctx.db
      .update(workRequests)
      .set({
        decision,
        decision_note: reason,
        decided_by: actor.id,
        decided_at: at,
        // Only approved requests keep a place in the approver's order.
        ...(decision === "approved" ? {} : { boss_rank: null }),
        updated_at: at,
      })
      .where(eq(workRequests.task_id, taskId)),
    ctx.db.insert(workTaskMessages).values({
      task_id: taskId,
      author_id: actor.id,
      author_name: actor.full_name,
      kind: "system",
      body: `${actor.full_name} marked this request ${label}${reason ? `: ${reason}` : "."}`,
    }),
    auditInsert(ctx, actor, "work_requests", taskId, "UPDATE", { decision: request.decision }, { decision, decision_note: reason }),
  ];
  // A declined request leaves the owner's Task Grid too.
  if (decision === "declined") {
    writes.push(ctx.db.update(workTasks).set({ status: "done", completed_at: at, last_activity_at: at }).where(eq(workTasks.id, taskId)));
  }
  if (request.requester_id && request.requester_id !== actor.id) {
    writes.push(
      ctx.db
        .insert(notifications)
        .values(
          requestNotification(
            request.requester_id,
            taskId,
            `Your request was ${label}: ${request.title}`,
            reason ? `${actor.full_name}: ${reason}` : `By ${actor.full_name}`,
          ),
        ),
    );
  }
  await ctx.db.batch(writes as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
}

export type RankMove = "top" | "up" | "down" | "clear";

/**
 * The approver moves an approved request in their order. Ranks are kept 1..n
 * with no gaps; moving an unranked request up puts it at the end of their list.
 */
export async function rankRequest(ctx: DataContext, actor: Actor, taskId: number, move: RankMove, now: Date = new Date()): Promise<void> {
  const desk = await requireDesk(ctx);
  if (!decides(desk, actor)) throw new AccessDeniedError("Only the approver orders requests.");
  if (!["top", "up", "down", "clear"].includes(move)) throw new InvalidInputError("Pick a move.");
  const request = await findRequest(ctx, taskId);
  if (request.decision !== "approved" || request.status === "done") throw new InvalidInputError("Approve the request before ordering it.");

  const queue = await rankedQueue(ctx, now);
  const ranked = queue.filter((q) => q.decision === "approved" && q.boss_rank != null).map((q) => q.task_id);
  const at = ranked.indexOf(taskId);
  const list = ranked.filter((id) => id !== taskId);
  if (move === "top") list.unshift(taskId);
  else if (move === "up") list.splice(at === -1 ? list.length : Math.max(0, at - 1), 0, taskId);
  else if (move === "down") {
    if (at === -1) return; // Already below every ranked request.
    list.splice(Math.min(list.length, at + 1), 0, taskId);
  }
  // "clear" leaves it out of the list, back to its score.

  const stamp = now.toISOString();
  const writes: BatchItem<"sqlite">[] = list.map((id, i) =>
    ctx.db.update(workRequests).set({ boss_rank: i + 1, updated_at: stamp }).where(eq(workRequests.task_id, id)),
  );
  if (move === "clear") writes.push(ctx.db.update(workRequests).set({ boss_rank: null, updated_at: stamp }).where(eq(workRequests.task_id, taskId)));
  writes.push(auditInsert(ctx, actor, "work_requests", taskId, "UPDATE", { boss_rank: at === -1 ? null : at + 1 }, { move }));
  await ctx.db.batch(writes as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
}

/** Active people an admin can pick to run the desk. */
export async function deskCandidates(ctx: DataContext, actor: Actor): Promise<{ id: string; full_name: string; role: string }[]> {
  assertAdmin(actor);
  return ctx.db
    .select({ id: profiles.id, full_name: profiles.full_name, role: profiles.role })
    .from(profiles)
    .where(eq(profiles.is_active, true))
    .orderBy(profiles.full_name);
}
