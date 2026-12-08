import type { TaskPriority, TaskStatus } from "@/lib/work-tasks";

// Requests desk vocabulary and the ranking rules every screen shares. Values
// match the database CHECKs in src/server/db/schema.ts (work_requests).
//
// How the queue is ordered (see `compareQueue`):
//   1. Approved requests the approver ranked, in their order (1 first).
//   2. Approved requests they did not rank, by score.
//   3. Requests still waiting for their decision, by score.
//   4. Requests they put on hold, by score.
// Declined and done requests leave the queue. The score only suggests; the
// approver's decision and order always win.

export const REQUEST_CATEGORIES = ["bug", "feature", "access", "data", "report", "idea", "other"] as const;
export type RequestCategory = (typeof REQUEST_CATEGORIES)[number];

export const REQUEST_URGENCIES = ["blocked", "this_week", "whenever"] as const;
export type RequestUrgency = (typeof REQUEST_URGENCIES)[number];

export const REQUEST_IMPACTS = ["me", "team", "company", "clients"] as const;
export type RequestImpact = (typeof REQUEST_IMPACTS)[number];

export const REQUEST_DECISIONS = ["pending", "approved", "on_hold", "declined"] as const;
export type RequestDecision = (typeof REQUEST_DECISIONS)[number];

export const REQUEST_CATEGORY_LABELS: Record<RequestCategory, string> = {
  bug: "Something is broken",
  feature: "New feature or change",
  access: "Access or login",
  data: "Data fix or import",
  report: "Report or export",
  idea: "Idea",
  other: "Something else",
};

export const REQUEST_URGENCY_LABELS: Record<RequestUrgency, string> = {
  blocked: "I'm stuck until this is done",
  this_week: "Needed this week",
  whenever: "Whenever there's time",
};

export const REQUEST_IMPACT_LABELS: Record<RequestImpact, string> = {
  me: "Just me",
  team: "My team",
  company: "The whole company",
  clients: "Clients",
};

export const REQUEST_DECISION_LABELS: Record<RequestDecision, string> = {
  pending: "Waiting for approval",
  approved: "Approved",
  on_hold: "On hold",
  declined: "Declined",
};

export const REQUEST_DECISION_STYLES: Record<RequestDecision, string> = {
  pending: "border-amber-200 bg-amber-50 text-amber-800",
  approved: "border-emerald-200 bg-emerald-50 text-emerald-700",
  on_hold: "border-slate-200 bg-slate-50 text-slate-600",
  declined: "border-red-200 bg-red-50 text-red-700",
};

const URGENCY_POINTS: Record<RequestUrgency, number> = { blocked: 40, this_week: 25, whenever: 10 };
const IMPACT_POINTS: Record<RequestImpact, number> = { clients: 35, company: 25, team: 15, me: 5 };
const DAY_MS = 24 * 60 * 60_000;
/** Older requests creep up a point a day, so nothing waits forever, up to this. */
export const AGE_POINTS_MAX = 15;

export type ScoreInput = {
  category: RequestCategory;
  urgency: RequestUrgency;
  impact: RequestImpact;
  due_at: string | null;
  created_at: string;
};

export type ScoreParts = { urgency: number; impact: number; deadline: number; age: number; bug: number; total: number };

/** Points for how close the requested deadline is. */
function deadlinePoints(dueAt: string | null, now: Date): number {
  if (!dueAt) return 0;
  const left = Date.parse(dueAt) - now.getTime();
  if (Number.isNaN(left)) return 0;
  if (left < 0) return 25;
  if (left <= DAY_MS) return 20;
  if (left <= 3 * DAY_MS) return 12;
  if (left <= 7 * DAY_MS) return 6;
  return 0;
}

/** The suggested score (higher first), with its parts so the screen can explain it. */
export function requestScore(r: ScoreInput, now: Date = new Date()): ScoreParts {
  const urgency = URGENCY_POINTS[r.urgency] ?? 0;
  const impact = IMPACT_POINTS[r.impact] ?? 0;
  const deadline = deadlinePoints(r.due_at, now);
  const ageDays = Math.floor((now.getTime() - Date.parse(r.created_at)) / DAY_MS);
  const age = Number.isFinite(ageDays) ? Math.min(AGE_POINTS_MAX, Math.max(0, ageDays)) : 0;
  const bug = r.category === "bug" ? 5 : 0;
  return { urgency, impact, deadline, age, bug, total: urgency + impact + deadline + age + bug };
}

/** The task priority a score suggests. */
export function scorePriority(score: number): TaskPriority {
  if (score >= 70) return "P1";
  if (score >= 40) return "P2";
  return "P3";
}

/** A short "why this score" line. */
export function explainScore(p: ScoreParts): string {
  const parts = [`urgency ${p.urgency}`, `impact ${p.impact}`];
  if (p.deadline) parts.push(`deadline ${p.deadline}`);
  if (p.age) parts.push(`waiting ${p.age}`);
  if (p.bug) parts.push(`bug ${p.bug}`);
  return parts.join(" + ");
}

export type QueueKey = {
  task_id: number;
  decision: RequestDecision;
  boss_rank: number | null;
  score: number;
  created_at: string;
};

const DECISION_ORDER: Record<RequestDecision, number> = { approved: 0, pending: 1, on_hold: 2, declined: 3 };

/** Sort order for the queue (see the rules at the top). */
export function compareQueue(a: QueueKey, b: QueueKey): number {
  const d = DECISION_ORDER[a.decision] - DECISION_ORDER[b.decision];
  if (d) return d;
  if (a.decision === "approved") {
    // Ranked before unranked; then by the approver's order.
    if (a.boss_rank != null && b.boss_rank == null) return -1;
    if (a.boss_rank == null && b.boss_rank != null) return 1;
    if (a.boss_rank != null && b.boss_rank != null && a.boss_rank !== b.boss_rank) return a.boss_rank - b.boss_rank;
  }
  if (a.score !== b.score) return b.score - a.score;
  // Same score: first come, first served.
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.task_id - b.task_id;
}

/** Whether a request still belongs in the queue. */
export function inQueue(decision: RequestDecision, status: TaskStatus): boolean {
  return decision !== "declined" && status !== "done";
}

export function isRequestCategory(v: unknown): v is RequestCategory {
  return typeof v === "string" && (REQUEST_CATEGORIES as readonly string[]).includes(v);
}
export function isRequestUrgency(v: unknown): v is RequestUrgency {
  return typeof v === "string" && (REQUEST_URGENCIES as readonly string[]).includes(v);
}
export function isRequestImpact(v: unknown): v is RequestImpact {
  return typeof v === "string" && (REQUEST_IMPACTS as readonly string[]).includes(v);
}
export function isRequestDecision(v: unknown): v is RequestDecision {
  return typeof v === "string" && (REQUEST_DECISIONS as readonly string[]).includes(v);
}

/** The path the QR code opens. */
export const ASK_PATH = "/ask";
