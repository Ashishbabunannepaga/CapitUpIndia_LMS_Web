import { addDays, businessDateOf, businessDateTimeToIso, daysBetween, todayInBusinessTz } from "@/lib/dates";

// Task Grid vocabulary and the small rules every screen shares. Values match
// the database CHECKs in src/server/db/schema.ts (work_tasks).

export const TASK_PRIORITIES = ["P1", "P2", "P3"] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];

export const TASK_STATUSES = ["todo", "in_progress", "blocked", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export type TaskKind = "personal" | "assigned";

export const TASK_PRIORITY_LABELS: Record<TaskPriority, string> = {
  P1: "P1 Urgent",
  P2: "P2 Normal",
  P3: "P3 Low",
};
export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  todo: "To do",
  in_progress: "In progress",
  blocked: "Blocked",
  done: "Done",
};

/** Badge colours (Tailwind classes) for priorities and statuses. */
export const TASK_PRIORITY_STYLES: Record<TaskPriority, string> = {
  P1: "border-red-200 bg-red-50 text-red-700",
  P2: "border-amber-200 bg-amber-50 text-amber-800",
  P3: "border-slate-200 bg-slate-50 text-slate-600",
};
export const TASK_STATUS_STYLES: Record<TaskStatus, string> = {
  todo: "border-slate-200 bg-white text-slate-700",
  in_progress: "border-sky-200 bg-sky-50 text-sky-700",
  blocked: "border-red-200 bg-red-50 text-red-700",
  done: "border-emerald-200 bg-emerald-50 text-emerald-700",
};

export function isTaskPriority(value: unknown): value is TaskPriority {
  return typeof value === "string" && (TASK_PRIORITIES as readonly string[]).includes(value);
}
export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUSES as readonly string[]).includes(value);
}

export const MAX_TASK_TAGS = 6;

/** A tag as stored: trimmed, lower case, single spaces, at most 30 characters; "" when nothing is left. */
export function normalizeTag(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s&/-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 30)
    .trim();
}

/** Tags from a comma-separated string or a list, de-duplicated, at most MAX_TASK_TAGS. */
export function parseTags(input: string | readonly string[]): string[] {
  const parts = typeof input === "string" ? input.split(",") : input;
  return [...new Set(parts.map(normalizeTag).filter(Boolean))].slice(0, MAX_TASK_TAGS);
}

type LeadContext = {
  policy_product: string;
  business_type: string;
  type: string;
  status: string;
  renewal_date: string | null;
};

/**
 * Tags a task picks up from its lead: the product, Corporate or Retail, and
 * "renewal" for a renewal. Rules, not AI: the same lead always gives the same tags.
 */
export function tagsFromLead(lead: LeadContext): string[] {
  const tags: string[] = [];
  if (lead.policy_product && lead.policy_product !== "Not Specified")
    tags.push(lead.policy_product === "Fire or Property" ? "fire" : lead.policy_product);
  if (lead.business_type) tags.push(lead.business_type);
  if (lead.type === "Renewal" || lead.type === "Rollover") tags.push("renewal");
  if (lead.status === "Quoted") tags.push("quote");
  return parseTags(tags);
}

export type DueSuggestion = { date: string; reason: string };

/**
 * A due date for work on a lead that renews: 30 days before the renewal (the
 * usual time to start re-quoting), else 10 days before, else tomorrow when the
 * renewal is closer than that. Null without a renewal date or once it passed.
 */
export function suggestDueFromRenewal(renewalDate: string | null, today: string = todayInBusinessTz()): DueSuggestion | null {
  if (!renewalDate) return null;
  const days = daysBetween(today, renewalDate);
  if (days < 0) return null;
  if (days > 30)
    return {
      date: addDays(renewalDate, -30),
      reason: "30 days before the renewal, time to start re-quoting",
    };
  if (days > 10)
    return {
      date: addDays(renewalDate, -10),
      reason: "10 days before the renewal",
    };
  if (days > 1)
    return {
      date: addDays(today, 1),
      reason: `the renewal is in ${days} days`,
    };
  return {
    date: today,
    reason: days === 0 ? "the renewal is today" : "the renewal is tomorrow",
  };
}

/** The ISO time a due date (business day, India) means: 6 PM that day, end of the working day. */
export function dueDateToIso(date: string, time = "18:00"): string {
  return businessDateTimeToIso(date, time);
}

export type DueState = "none" | "overdue" | "today" | "soon" | "later";

/** How urgent a due time is: overdue, due today, within 3 days, or later. */
export function dueState(dueAt: string | null, now: Date = new Date()): DueState {
  if (!dueAt) return "none";
  const at = Date.parse(dueAt);
  if (at < now.getTime()) return "overdue";
  const today = todayInBusinessTz(now);
  const day = todayInBusinessTz(new Date(at));
  if (day === today) return "today";
  return daysBetween(today, day) <= 3 ? "soon" : "later";
}

/**
 * Who owes the next move on an assigned task, from its last human message:
 * if the assignee wrote last (often a question), the giver; otherwise the assignee.
 */
export function waitingOn(
  task: {
    kind: TaskKind;
    status: TaskStatus;
    assignee_id: string;
    created_by: string | null;
  },
  lastAuthorId: string | null,
): "assignee" | "giver" | null {
  if (task.kind !== "assigned" || task.status === "done") return null;
  if (lastAuthorId && lastAuthorId === task.assignee_id && task.created_by) return "giver";
  return "assignee";
}

type DigestMessage = {
  kind: string;
  author_name: string;
  body: string;
  author_id: string | null;
};

/**
 * A summary without AI (used when AI is off or fails): where it stands, the
 * last question still open, and the latest word from each side.
 */
export function threadDigest(
  task: {
    title: string;
    status: TaskStatus;
    assignee_name: string | null;
    created_by_name: string;
    due_at: string | null;
    assignee_id: string;
  },
  messages: readonly DigestMessage[],
): string {
  const said = messages.filter((m) => m.kind === "message");
  const overdue = task.status !== "done" && dueState(task.due_at) === "overdue";
  const lines = [
    `- ${TASK_STATUS_LABELS[task.status]}${task.assignee_name ? `, with ${task.assignee_name}` : ""}${overdue ? " (overdue)" : ""}.`,
  ];
  const lastQuestion = [...said].reverse().find((m) => m.body.trim().endsWith("?"));
  if (lastQuestion) {
    const answered =
      said.indexOf(lastQuestion) < said.length - 1 &&
      said.slice(said.indexOf(lastQuestion) + 1).some((m) => m.author_id !== lastQuestion.author_id);
    lines.push(
      `- ${answered ? "Last question (answered)" : "Open question"} from ${lastQuestion.author_name}: "${lastQuestion.body.trim().slice(0, 160)}"`,
    );
  }
  const last = said.at(-1);
  if (last) lines.push(`- Latest, ${last.author_name}: "${last.body.trim().slice(0, 160)}"`);
  lines.push(`- ${said.length} message${said.length === 1 ? "" : "s"} in the thread.`);
  return lines.join("\n");
}

export const TASK_REPEATS = ["none", "daily", "weekly", "monthly"] as const;
export type TaskRepeat = (typeof TASK_REPEATS)[number];
export const TASK_REPEAT_LABELS: Record<TaskRepeat, string> = {
  none: "Doesn't repeat",
  daily: "Every day",
  weekly: "Every week",
  monthly: "Every month",
};

export function isTaskRepeat(value: unknown): value is TaskRepeat {
  return typeof value === "string" && (TASK_REPEATS as readonly string[]).includes(value);
}

/** ISO weekdays, 1 Monday ... 7 Sunday, with the one-letter dots of a phone alarm. */
export const WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
export const WEEKDAY_LETTERS: Record<number, string> = { 1: "M", 2: "T", 3: "W", 4: "T", 5: "F", 6: "S", 7: "S" };
export const WEEKDAY_NAMES: Record<number, string> = {
  1: "Monday",
  2: "Tuesday",
  3: "Wednesday",
  4: "Thursday",
  5: "Friday",
  6: "Saturday",
  7: "Sunday",
};
export const WORKING_DAYS = [1, 2, 3, 4, 5, 6];

/** How a task repeats: on which weekdays (daily, weekly) or which day of the month (monthly). */
export type RepeatRule = { repeat: TaskRepeat; days: number[]; monthDay: number | null };

/** ISO weekday (1 Monday ... 7 Sunday) of a YYYY-MM-DD date. */
export function isoWeekday(date: string): number {
  const d = new Date(`${date}T00:00:00Z`).getUTCDay();
  return d === 0 ? 7 : d;
}

/** "1,3,5" (or a list) as sorted unique weekdays; anything else is dropped. */
export function parseRepeatDays(input: string | readonly (number | string)[] | null | undefined): number[] {
  const parts = typeof input === "string" ? input.split(",") : (input ?? []);
  return [...new Set(parts.map((p) => Number(String(p).trim())).filter((n) => Number.isInteger(n) && n >= 1 && n <= 7))].sort((a, b) => a - b);
}

/** Stored form of the weekdays: "" for every day. */
export function repeatDaysText(days: readonly number[]): string {
  const clean = parseRepeatDays(days);
  return clean.length === 7 ? "" : clean.join(",");
}

/** Plain words for a repeat: "Every day", "Mon, Wed, Fri", "Every Tuesday", "Monthly on the 5th". */
export function describeRepeat(rule: RepeatRule, dueAt: string | null = null): string {
  if (rule.repeat === "none") return TASK_REPEAT_LABELS.none;
  const due = dueAt ? businessDateOf(dueAt) : null;
  if (rule.repeat === "monthly") {
    const day = rule.monthDay ?? (due ? Number(due.slice(8, 10)) : null);
    return day ? `Every month on the ${ordinal(day)}` : TASK_REPEAT_LABELS.monthly;
  }
  if (rule.repeat === "weekly") {
    const day = rule.days[0] ?? (due ? isoWeekday(due) : null);
    return day ? `Every ${WEEKDAY_NAMES[day]}` : TASK_REPEAT_LABELS.weekly;
  }
  const days = parseRepeatDays(rule.days);
  if (days.length === 0 || days.length === 7) return "Every day";
  if (days.join(",") === WORKING_DAYS.join(",")) return "Every working day (Mon to Sat)";
  if (days.join(",") === "1,2,3,4,5") return "Every weekday (Mon to Fri)";
  return `Every ${days.map((d) => WEEKDAY_NAMES[d].slice(0, 3)).join(", ")}`;
}

function ordinal(n: number): string {
  const tail = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th";
  return `${n}${tail}`;
}

function monthDate(year: number, month: number, day: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, "0")}-${String(Math.min(day, last)).padStart(2, "0")}`;
}

/** Whether a date fits the rule (the right weekday, or the right day of the month). */
function fits(date: string, rule: RepeatRule, anchorDay: number, anchorWeekday: number): boolean {
  if (rule.repeat === "monthly") {
    const [y, m] = date.split("-").map(Number);
    return date === monthDate(y, m, rule.monthDay ?? anchorDay);
  }
  if (rule.repeat === "weekly") return isoWeekday(date) === (rule.days[0] ?? anchorWeekday);
  return rule.days.length === 0 || rule.days.includes(isoWeekday(date));
}

/**
 * The first due time a new repeating task gets: the first day from today
 * (India) that fits the rule, at the given time, still in the future.
 */
export function firstRepeatDue(rule: RepeatRule, time: string, now: Date = new Date()): string | null {
  if (rule.repeat === "none") return null;
  let date = todayInBusinessTz(now);
  const anchorDay = Number(date.slice(8, 10));
  const anchorWeekday = isoWeekday(date);
  for (let i = 0; i < 400; i += 1, date = addDays(date, 1)) {
    if (!fits(date, rule, anchorDay, anchorWeekday)) continue;
    const at = businessDateTimeToIso(date, time);
    if (Date.parse(at) > now.getTime()) return at;
  }
  return null;
}

/**
 * The next due time of a repeating task: the same time of day (India), on the
 * next day that fits the rule (its weekdays, or its day of the month), moved
 * on until it is in the future, so finishing late never creates a task that
 * is already overdue. Older tasks without days repeat every day, every 7 days
 * or on the due date's day of the month.
 */
export function nextRepeatDue(
  dueAt: string,
  repeat: Exclude<TaskRepeat, "none">,
  now: Date = new Date(),
  rule: { days?: readonly number[]; monthDay?: number | null } = {},
): string {
  const start = businessDateOf(dueAt);
  const full: RepeatRule = { repeat, days: parseRepeatDays(rule.days ?? []), monthDay: rule.monthDay ?? null };
  const anchorDay = Number(start.slice(8, 10));
  const anchorWeekday = isoWeekday(start);
  const at = (d: string) => new Date(Date.parse(dueAt) + daysBetween(start, d) * 86_400_000);
  let date = start;
  for (let i = 0; i < 2000; i += 1) {
    date = addDays(date, 1);
    if (fits(date, full, anchorDay, anchorWeekday) && at(date) > now) break;
  }
  return at(date).toISOString();
}
