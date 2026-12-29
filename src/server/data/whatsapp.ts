import "server-only";

import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";

import type { BusinessType, PolicyProduct } from "@/lib/database.types";
import { isIsoDate, startOfBusinessDay, todayInBusinessTz } from "@/lib/dates";
import { DAILY_ADMIN_PATH, DAILY_DUE_PREFIX, DAILY_MISSED_PREFIX, DAILY_PATH } from "@/lib/daily-updates";
import { MONTHLY_RENEWALS_PATH, monthlyRenewalsHref, MONTHLY_RENEWALS_PREFIX } from "@/lib/monthly-renewals";
import { isWorkingTime, lastClosing, officeHoursOn } from "@/lib/working-calendar";
import { calendarProductLabel } from "@/lib/domain";
import { toMobileDigits } from "@/lib/mobile";
import { dueDateToIso } from "@/lib/work-tasks";

import { appSettings, leads, notifications, profiles, whatsappInbound, whatsappLeadDrafts, workTaskMessages, workTasks } from "../db/schema";
import type { WhatsAppSender } from "../whatsapp/client";
import { assertTech, type Actor } from "./actor";
import { auditInsert } from "./audit";
import { AWAITING_POLICY_ALERT_PREFIX } from "./awaiting-policy";
import { CLOSED_WON_ALERT_PREFIX, closedWonDetails, leadUrl } from "./closed-won-alerts";
import type { DataContext } from "./context";
import { planFacts } from "./day-plan";
import { InvalidInputError } from "./errors";
import { OWNER_ALERT_PREFIX } from "./owners";
import { PLAYBOOK_ALERT_PREFIX } from "./playbooks";
import { loadWorkingCalendar } from "./working-calendar";
import {
  type AudioExt,
  createWorkTask,
  discardTaskVoice,
  MESSAGE_MAX,
  NEED_UPDATE_PREFIX,
  postTaskMessage,
  setWorkTaskStatus,
  sniffAudio,
  snoozeWorkTask,
  storeTaskVoice,
  taskRecipients,
  VOICE_MAX_MS,
} from "./work-tasks";

// WhatsApp alerts for the team. An admin turns them on per person with
// their number (Admin > WhatsApp). The per-minute cron sends only a few bell
// notifications to WhatsApp (Ash, 2026-12-12: the team got task updates on a
// Saturday): a task assigned to someone, a lead given a new owner, renewal
// playbook steps, the Closed Won alert to accounts, daily update reminders and
// missed lists, and policy-pending reminders. Everything else (due and overdue
// nudges, repeats, scheduled reminders, chat replies, "Need update",
// approvals) stays in the bell only. Admin alerts (daily missed list, Closed
// Won, system health, failed sign-ins) follow Admin > Alert recipients
// (admin-alerts.ts): via_whatsapp sends one whatever its title.
//
// Working-calendar gate (Ash, 2026-12-12): these go out only in office hours
// on working days (src/lib/working-calendar.ts; days and hours in
// app_settings, holidays on Admin > Task rules). Anything raised outside them
// is held, not dropped, and goes out when the office next opens. The one
// exception is a renewal step for a renewal due within 24 hours, which goes
// out at any hour. A "Daily update due" reminder goes out only on the day it
// was made: held past midnight it would be stale, so it stays in the bell. Messages back come through the webhook
// (src/app/api/whatsapp) and act as that person, under the same rules as the
// app. People outside the team are passed to the older app or get the
// admins' auto-reply.

/** Alerts per cron run, to stay within the Worker's limits. */
export const WHATSAPP_BATCH = 30;
/** Older alerts are not worth a message any more; they stay in the bell. */
const WINDOW_MS = 60 * 60_000;
/** Marks a renewal reminder the person snoozed from WhatsApp; whatsapp_at is then when to send it again. */
const SNOOZED = "snoozed";
const SNOOZE_MS = 60 * 60_000;
/**
 * The only bell notifications that also go to WhatsApp, by how their title starts.
 * Task assignments (new, handed over, raised to someone) carry a task; the rest are
 * lead alerts with no task behind them.
 */
export const WHATSAPP_TASK_ALERTS = ["New task from ", "Task handed to you by "];
/** "Asha raised a task: ..." starts with the raiser's name. */
const RAISED_PATTERN = "% raised a task: %";
export const WHATSAPP_LEAD_ALERTS = [PLAYBOOK_ALERT_PREFIX, OWNER_ALERT_PREFIX, CLOSED_WON_ALERT_PREFIX, AWAITING_POLICY_ALERT_PREFIX];
/** For this long after the office opens, messages held since the last close go out. */
export const HELD_RELEASE_MS = 2 * 60 * 60_000;
/** A renewal step goes out at any hour when the renewal is due within this long. */
export const URGENT_RENEWAL_MS = 24 * 60 * 60_000;
/** After a "Need update", the next message the person sends (without swiping) answers it, within this window. */
const ANSWER_WINDOW_MS = 2 * 60 * 60_000;

/** The body cut to fit WhatsApp with its link kept at the end. */
function withLink(body: string, link: string, max = 900): string {
  const tail = `\nOpen: ${link}`;
  return body.length + tail.length <= max ? `${body}${tail}` : `${body.slice(0, max - tail.length - 3)}...${tail}`;
}

/** A 10-digit Indian mobile (+91, 91 or 0 in front is fine), stored with 91 in front for WhatsApp. */
export function normalizeWhatsAppPhone(input: string): string {
  const digits = toMobileDigits(input.replace(/^\s*00/, "+"));
  if (/^[6-9]\d{9}$/.test(digits)) return `91${digits}`;
  throw new InvalidInputError("Enter a 10-digit mobile number, like 9876543210.");
}

export type WhatsAppMember = { id: string; full_name: string; role: string; is_active: boolean; whatsapp_phone: string | null; whatsapp_on: boolean };

export async function listWhatsAppTeam(ctx: DataContext, actor: Actor): Promise<WhatsAppMember[]> {
  assertTech(actor);
  return ctx.db
    .select({
      id: profiles.id,
      full_name: profiles.full_name,
      role: profiles.role,
      is_active: profiles.is_active,
      whatsapp_phone: profiles.whatsapp_phone,
      whatsapp_on: profiles.whatsapp_on,
    })
    .from(profiles)
    .orderBy(asc(profiles.full_name));
}

/** An admin sets someone's WhatsApp number and turns their alerts on or off. */
export async function setWhatsApp(ctx: DataContext, actor: Actor, userId: string, phone: string, on: boolean): Promise<void> {
  assertTech(actor);
  const member = await ctx.db.query.profiles.findFirst({ where: eq(profiles.id, userId) });
  if (!member) throw new InvalidInputError("That person no longer exists.");
  const number = phone.trim() ? normalizeWhatsAppPhone(phone) : null;
  if (on && !number) throw new InvalidInputError("Add a number before turning WhatsApp on.");
  if (number) {
    const taken = await ctx.db.query.profiles.findFirst({ where: and(eq(profiles.whatsapp_phone, number), sql`${profiles.id} <> ${userId}`) });
    if (taken) throw new InvalidInputError(`That number is already set for ${taken.full_name}.`);
  }
  await ctx.db.batch([
    ctx.db.update(profiles).set({ whatsapp_phone: number, whatsapp_on: on && !!number }).where(eq(profiles.id, userId)),
    auditInsert(
      ctx,
      actor,
      "profiles",
      userId,
      "UPDATE",
      { whatsapp_phone: member.whatsapp_phone, whatsapp_on: member.whatsapp_on },
      { whatsapp_phone: number, whatsapp_on: on && !!number },
    ),
  ]);
}

/**
 * Sends new alerts to the WhatsApp of people who have it on, inside the
 * working calendar (see the top of this file). Each one is claimed before
 * sending, so two overlapping runs never send it twice. Returns how many went out.
 */
export async function sendWhatsAppAlerts(ctx: DataContext, send: WhatsAppSender, at: Date = new Date(), appUrl?: string): Promise<number> {
  const stamp = at.toISOString();
  const today = todayInBusinessTz(at);
  const { calendar, holidays } = await loadWorkingCalendar(ctx, at);
  const open = isWorkingTime(at, calendar, holidays);
  // New alerts are normally sent within the hour. Held ones reach back to the
  // last close: while the office is shut (for urgent renewals) and in the first
  // hours after it opens (for everything held overnight or over the weekend).
  const hourAgo = at.getTime() - WINDOW_MS;
  const closedAt = lastClosing(at, calendar, holidays);
  const heldSince = closedAt ? Math.min(Date.parse(closedAt), hourAgo) : hourAgo;
  const justOpened = open && at.getTime() - Date.parse(officeHoursOn(today, calendar).opens) < HELD_RELEASE_MS;
  const since = new Date(!open || justOpened ? heldSince : hourAgo).toISOString();

  const title = (prefix: string) => sql`${notifications.title} like ${`${prefix}%`}`;
  const urgentRenewal = and(
    isNull(notifications.task_id),
    title(PLAYBOOK_ALERT_PREFIX),
    isNotNull(leads.renewal_date),
    lte(leads.renewal_date, todayInBusinessTz(new Date(at.getTime() + URGENT_RENEWAL_MS))),
  );
  const allowed = open
    ? or(
        // Task assignments.
        and(isNotNull(notifications.task_id), or(...WHATSAPP_TASK_ALERTS.map(title), sql`${notifications.title} like ${RAISED_PATTERN}`)),
        // Renewal steps, new lead owners (a bulk one has no lead), Closed Won and policy pending.
        and(isNull(notifications.task_id), or(...WHATSAPP_LEAD_ALERTS.map(title))),
        // Daily update reminders to agents (only on the day they were made) and the missed list to reviewers.
        and(isNull(notifications.task_id), isNull(notifications.lead_id), title(DAILY_DUE_PREFIX), gte(notifications.created_at, startOfBusinessDay(today))),
        and(isNull(notifications.task_id), isNull(notifications.lead_id), title(DAILY_MISSED_PREFIX)),
        // The 1st-of-month list of the person's renewals that month.
        and(isNull(notifications.task_id), isNull(notifications.lead_id), title(MONTHLY_RENEWALS_PREFIX)),
        // Admin alerts routed to WhatsApp on Admin > Alert recipients (one turned off there is already settled).
        and(isNull(notifications.task_id), eq(notifications.via_whatsapp, true)),
      )
    : urgentRenewal;
  const pending = await ctx.db
    .select({
      id: notifications.id,
      title: notifications.title,
      body: notifications.body,
      task_id: notifications.task_id,
      lead_id: notifications.lead_id,
      phone: profiles.whatsapp_phone,
    })
    .from(notifications)
    .innerJoin(profiles, eq(profiles.id, notifications.user_id))
    .leftJoin(leads, eq(leads.id, notifications.lead_id))
    .where(
      and(
        or(
          // New: sent once, within the hour.
          and(isNull(notifications.whatsapp_at), gte(notifications.created_at, since)),
          // Snoozed from WhatsApp: sent again once the hour is up.
          and(eq(notifications.whatsapp_msg_id, SNOOZED), lte(notifications.whatsapp_at, stamp)),
        ),
        allowed,
        eq(profiles.whatsapp_on, true),
        eq(profiles.is_active, true),
        isNotNull(profiles.whatsapp_phone),
      ),
    )
    .orderBy(asc(notifications.created_at), asc(notifications.id))
    .limit(WHATSAPP_BATCH);
  if (pending.length === 0) return 0;

  const claimed = await ctx.db
    .update(notifications)
    .set({ whatsapp_at: stamp, whatsapp_msg_id: null })
    .where(
      and(
        inArray(
          notifications.id,
          pending.map((n) => n.id),
        ),
        or(isNull(notifications.whatsapp_at), and(eq(notifications.whatsapp_msg_id, SNOOZED), lte(notifications.whatsapp_at, stamp))),
      ),
    )
    .returning({ id: notifications.id });
  const mine = new Set(claimed.map((c) => c.id));

  let sent = 0;
  for (const n of pending) {
    if (!mine.has(n.id)) continue;
    const reminder = n.task_id === null;
    // A Closed Won alert carries the lead's details as they are now, and its link.
    const won = reminder && n.lead_id !== null && n.title.startsWith(CLOSED_WON_ALERT_PREFIX);
    // A new-owner alert for one lead, and a policy-pending reminder, carry its link.
    const owner =
      reminder && n.lead_id !== null && (n.title.startsWith(OWNER_ALERT_PREFIX) || n.title.startsWith(AWAITING_POLICY_ALERT_PREFIX));
    // A daily update reminder or missed list carries the page's link.
    const daily = reminder && n.lead_id === null && (n.title.startsWith(DAILY_DUE_PREFIX) || n.title.startsWith(DAILY_MISSED_PREFIX));
    const dailyLink = appUrl ? `${appUrl.replace(/\/$/, "")}${n.title.startsWith(DAILY_DUE_PREFIX) ? DAILY_PATH : DAILY_ADMIN_PATH}` : "";
    // The monthly renewals digest (the person's own, or the team summary) carries the page's link.
    const monthly = reminder && n.lead_id === null && monthlyRenewalsHref(n.title) !== null;
    const monthlyLink = appUrl ? `${appUrl.replace(/\/$/, "")}${MONTHLY_RENEWALS_PATH}` : "";
    const result = await send({
      to: n.phone!,
      title: n.title,
      body: won
        ? await closedWonDetails(ctx, n.lead_id!, appUrl)
        : owner
          ? `${n.body}\nOpen: ${leadUrl(appUrl, n.lead_id!)}`.slice(0, 900)
          : daily && dailyLink
            ? `${n.body}\nOpen: ${dailyLink}`.slice(0, 900)
            : monthly && monthlyLink
              ? withLink(n.body, monthlyLink)
              : n.body,
      taskId: n.task_id ?? 0,
      ...(reminder ? { buttons: [`seen:${n.id}`, `later:${n.id}`] as [string, string] } : {}),
    });
    if (result.ok) {
      sent += 1;
      await ctx.db.update(notifications).set({ whatsapp_msg_id: result.id }).where(eq(notifications.id, n.id));
    } else {
      console.error("WhatsApp alert failed", { notification: n.id, error: result.error });
    }
  }
  return sent;
}

/**
 * Done or Snooze 1h on a renewal reminder (no task behind it): Done marks the
 * bell item read; Snooze sends it again in an hour.
 */
async function actOnReminder(ctx: DataContext, person: Actor, action: "seen" | "later", id: number, at: Date, appUrl?: string): Promise<string> {
  const notice = await ctx.db.query.notifications.findFirst({ where: and(eq(notifications.id, id), eq(notifications.user_id, person.id)) });
  if (!notice) return "I couldn't find that reminder. Open the LMS to check the lead.";
  const link = notice.lead_id && appUrl ? ` Lead: ${appUrl.replace(/\/$/, "")}/leads/${notice.lead_id}` : "";
  if (action === "seen") {
    await ctx.db
      .update(notifications)
      .set({ read_at: at.toISOString() })
      .where(and(eq(notifications.id, id), isNull(notifications.read_at)));
    return `Noted.${link}`;
  }
  await ctx.db
    .update(notifications)
    .set({ whatsapp_at: new Date(at.getTime() + SNOOZE_MS).toISOString(), whatsapp_msg_id: SNOOZED })
    .where(and(eq(notifications.id, id), or(isNull(notifications.whatsapp_msg_id), ne(notifications.whatsapp_msg_id, SNOOZED))));
  return `Snoozed. I'll send this reminder again in 1 hour.${link}`;
}

export type WhatsAppReply = {
  from: string;
  /** Meta's message id (wamid); used to drop retried deliveries. */
  id?: string;
  payload?: string;
  text?: string;
  /** The message this one swipe-replies to. */
  contextId?: string;
  /** A voice note's media id. */
  audioId?: string;
  /** A photo or PDF someone sent: turned into a lead draft. */
  media?: { id: string; kind: "image" | "pdf" };
  /** WhatsApp marks forwarded messages; a forwarded text becomes a lead draft. */
  forwarded?: boolean;
};

/** What the AI reads a lead from. */
export type LeadSource = { kind: "text"; text: string } | { kind: "image" | "pdf"; bytes: Uint8Array };
/** A lead the AI read, already cleaned (ExtractedLead fields). */
export type LeadReading = { lead: Record<string, unknown>; dropped: string[] };

/** A task the copilot drafted from a message. */
export type WhatsAppTaskDraft = { title: string; description: string; assignee_id: string; priority: string; due_date: string; tags: string[] };

/**
 * The parts that call outside services, passed in by the webhook so tests can
 * use fakes: AI answers and drafts, the voice-note download and transcription.
 * Each may throw an Error whose message is safe to show the person.
 */
export type WhatsAppHelpers = {
  ask?: (person: Actor, question: string, facts: string) => Promise<string>;
  drafts?: (person: Actor, request: string) => Promise<WhatsAppTaskDraft[]>;
  fetchMedia?: (mediaId: string) => Promise<Uint8Array>;
  transcribe?: (person: Actor, audio: { bytes: Uint8Array; mime: string; ext: string; ms: number }) => Promise<string>;
  readLead?: (person: Actor, source: LeadSource) => Promise<LeadReading>;
  /** The LMS address, for links in replies. */
  appUrl?: string;
};

export const WHATSAPP_HELP = [
  "CapitUp LMS on WhatsApp:",
  "- Tap Done or Snooze 1h on a task alert.",
  "- Swipe to reply on an alert to post in that task's chat. Text or a voice note both work.",
  '- After a "Need update", just send your update (or a voice note): it goes into that task\'s chat.',
  '- Start with "todo:" to add your own task, or a name to give one, like "Sravani: send the GMC quote by Friday".',
  '- Ask anything else, like "what is overdue?" or "my renewals this week".',
  '- Forward or paste a client\'s message, or send a photo or PDF, to get a lead draft. Or start with "lead:".',
  "- Send a voice note to do any of these by voice.",
].join("\n");

const DONE_WORDS = /^(done|completed?|finished)\b/;
const SNOOZE_WORDS = /^(snooze|later|on it)\b/;
const CREATE_WORDS = /^(todo|to-do|to do|task|new task|remind me|assign)\b/;
const LEAD_WORDS = /^(lead|new lead|add lead)\b\s*[:,-]?\s*/;
const HELP_WORDS = /^(help|hi|hii+|hello|hey|menu|start|\?)\W*$/;
/** Roughly how long a WhatsApp voice note is (Opus at about 16 kbit/s); only used for AI usage logs. */
const VOICE_BYTES_PER_SECOND = 2_000;

const dayMonth = new Intl.DateTimeFormat("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });

/** Records a delivery as handled. False when it was already handled (Meta retried it). */
export async function claimWhatsAppInbound(ctx: DataContext, id: string, at: Date = new Date()): Promise<boolean> {
  const rows = await ctx.db.insert(whatsappInbound).values({ id: id.slice(0, 200), created_at: at.toISOString() }).onConflictDoNothing().returning({ id: whatsappInbound.id });
  if (rows.length) await ctx.db.delete(whatsappInbound).where(lt(whatsappInbound.created_at, new Date(at.getTime() - 3 * 24 * 60 * 60_000).toISOString()));
  return rows.length > 0;
}

/** The active team member with WhatsApp on for this number, if any. */
export async function whatsAppTeamMember(ctx: DataContext, from: string): Promise<Actor | null> {
  const digits = from.replace(/\D/g, "");
  if (!digits) return null;
  const person = await ctx.db.query.profiles.findFirst({
    where: and(eq(profiles.whatsapp_phone, digits), eq(profiles.whatsapp_on, true), eq(profiles.is_active, true)),
  });
  return person ?? null;
}

/**
 * A message from a team member on WhatsApp. It acts as the person whose
 * number it came from, with the same checks as the app:
 * - Done / Snooze (buttons or words, on an alert) close or pause the task;
 * - any other reply to an alert, typed or spoken, goes into that task's chat;
 * - "todo: ..." or "Name: ..." creates tasks;
 * - anything else is a question for the copilot, answered from what they can see.
 * Returns the answer to send back, or null for a number we don't know.
 */
export async function handleWhatsAppReply(ctx: DataContext, reply: WhatsAppReply, helpers: WhatsAppHelpers = {}, at: Date = new Date()): Promise<string | null> {
  const person = await whatsAppTeamMember(ctx, reply.from);
  if (!person) return null;

  const reminder = /^(seen|later):(\d{1,12})$/.exec(reply.payload ?? "");
  if (reminder) return actOnReminder(ctx, person, reminder[1] as "seen" | "later", Number(reminder[2]), at, helpers.appUrl);

  const button = /^(done|snooze):(\d{1,12})$/.exec(reply.payload ?? "");
  if (button) {
    const taskId = Number(button[2]);
    if (taskId === 0) return "That was the test message, so there is no task behind it. The buttons work: on a real alert they close or snooze the task.";
    return act(ctx, person, button[1] as "done" | "snooze", taskId, at);
  }

  const notice = reply.contextId
    ? await ctx.db.query.notifications.findFirst({ where: and(eq(notifications.whatsapp_msg_id, reply.contextId), eq(notifications.user_id, person.id)) })
    : undefined;
  let taskId = notice?.task_id ?? null;
  // Not swiped, but right after a "Need update" they haven't answered yet: this is the answer.
  const answering = !taskId && !reply.payload && !reply.media ? await openUpdateRequest(ctx, person, at) : null;

  if (reply.media) return leadFromMedia(ctx, person, reply.media, helpers, at);

  let text = (reply.text ?? reply.payload ?? "").trim();
  let voice: { bytes: Uint8Array; mime: string; ext: AudioExt; ms: number } | null = null;
  if (reply.audioId) {
    if (!helpers.fetchMedia || !helpers.transcribe) return "Voice notes aren't switched on yet. Type your message instead.";
    let bytes: Uint8Array;
    try {
      bytes = await helpers.fetchMedia(reply.audioId);
    } catch {
      return "I couldn't download that voice note. Try again, or type it.";
    }
    const type = sniffAudio(bytes);
    if (!type) return "I couldn't read that voice note. Try again, or type it.";
    voice = { bytes, ...type, ms: Math.min(VOICE_MAX_MS, Math.round((bytes.byteLength / VOICE_BYTES_PER_SECOND) * 1000)) };
    try {
      text = (await helpers.transcribe(person, voice)).trim();
    } catch (error) {
      // On a task, keep the recording in the chat even without a transcript.
      if (!taskId && !answering) return error instanceof Error && error.message ? error.message : "The voice note couldn't be transcribed.";
      text = "";
    }
  }
  const lower = text.toLowerCase();
  if (!taskId && answering && !(text && (reply.forwarded || LEAD_WORDS.test(lower) || CREATE_WORDS.test(lower)))) taskId = answering;

  if (!voice && (!text || HELP_WORDS.test(lower))) return WHATSAPP_HELP;

  const command = DONE_WORDS.test(lower) ? "done" : SNOOZE_WORDS.test(lower) ? "snooze" : null;
  if (command && lower.split(/\s+/).length <= 4) {
    if (notice && !taskId) return actOnReminder(ctx, person, command === "done" ? "seen" : "later", notice.id, at, helpers.appUrl);
    if (!taskId) return "Swipe to reply on the task alert itself, so I know which task you mean.";
    return act(ctx, person, command, taskId, at);
  }

  if (taskId) return postToTask(ctx, person, taskId, text, voice);

  if (text && (reply.forwarded || LEAD_WORDS.test(lower) || looksLikeClientDetails(text))) {
    const body = reply.forwarded ? text : text.replace(LEAD_WORDS, "").trim() || text;
    return leadFromSource(ctx, person, { kind: "text", text: body.slice(0, 8000) }, helpers, at);
  }

  if (!text) return WHATSAPP_HELP;
  if (await wantsNewTask(ctx, person, text)) return createFromMessage(ctx, person, text, helpers);
  if (!helpers.ask) return WHATSAPP_HELP;
  try {
    const { facts } = await planFacts(ctx, person, at);
    return await helpers.ask(person, text, facts);
  } catch (error) {
    return error instanceof Error && error.message ? error.message : "I couldn't answer that just now. Try again, or open the LMS.";
  }
}

/**
 * The task of the latest "Need update" sent to this person on WhatsApp in the
 * last two hours, if it was the last alert they got and they haven't written
 * in that task's chat since.
 */
async function openUpdateRequest(ctx: DataContext, person: Actor, at: Date): Promise<number | null> {
  const since = new Date(at.getTime() - ANSWER_WINDOW_MS).toISOString();
  const [last] = await ctx.db
    .select({ title: notifications.title, task_id: notifications.task_id, whatsapp_at: notifications.whatsapp_at })
    .from(notifications)
    .where(and(eq(notifications.user_id, person.id), isNotNull(notifications.whatsapp_msg_id), ne(notifications.whatsapp_msg_id, SNOOZED), gte(notifications.whatsapp_at, since)))
    .orderBy(desc(notifications.whatsapp_at), desc(notifications.id))
    .limit(1);
  if (!last?.task_id || !last.whatsapp_at || !last.title.startsWith(NEED_UPDATE_PREFIX)) return null;
  const answered = await ctx.db.query.workTaskMessages.findFirst({
    where: and(eq(workTaskMessages.task_id, last.task_id), eq(workTaskMessages.author_id, person.id), eq(workTaskMessages.kind, "message"), gte(workTaskMessages.created_at, last.whatsapp_at)),
  });
  return answered ? null : last.task_id;
}

async function act(ctx: DataContext, person: Actor, action: "done" | "snooze", taskId: number, at: Date): Promise<string> {
  try {
    if (action === "done") {
      await setWorkTaskStatus(ctx, person, taskId, "done", "Marked done from WhatsApp.");
      return "Done. The task is closed.";
    }
    await snoozeWorkTask(ctx, person, taskId, new Date(at.getTime() + 60 * 60_000), at);
    return "Snoozed. Reminders are paused for 1 hour.";
  } catch (error) {
    return error instanceof Error && error.message ? error.message : "That didn't work. Open the task in the LMS.";
  }
}

async function postToTask(
  ctx: DataContext,
  person: Actor,
  taskId: number,
  text: string,
  voice: { bytes: Uint8Array; ms: number } | null,
): Promise<string> {
  let key: string | null = null;
  try {
    const task = await ctx.db.query.workTasks.findFirst({ where: eq(workTasks.id, taskId) });
    if (voice) key = (await storeTaskVoice(ctx, person, taskId, voice.bytes)).key;
    const seconds = Math.round((voice?.ms ?? 0) / 1000);
    const body = text || `Voice note (${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")})`;
    await postTaskMessage(ctx, person, taskId, { body: body.slice(0, MESSAGE_MAX), via: voice ? "voice" : "text", audio: key && voice ? { key, ms: voice.ms } : null });
    return `Added to the chat on "${task?.title ?? "the task"}".`;
  } catch (error) {
    if (key) await discardTaskVoice(ctx, key);
    return error instanceof Error && error.message ? error.message : "That didn't reach the task. Open it in the LMS.";
  }
}

/** "todo: ...", "remind me ...", or a message that starts with a teammate's name and a colon. */
async function wantsNewTask(ctx: DataContext, person: Actor, text: string): Promise<boolean> {
  const lower = text.toLowerCase();
  if (CREATE_WORDS.test(lower)) return true;
  const lead = /^([a-z][a-z .]{1,40}?)\s*[:,-]\s+\S/.exec(lower);
  if (!lead) return false;
  const name = lead[1].trim();
  const team = await taskRecipients(ctx, person);
  return team.some((m) => {
    const full = m.full_name.toLowerCase();
    return full === name || full.split(/\s+/)[0] === name;
  });
}

async function createFromMessage(ctx: DataContext, person: Actor, text: string, helpers: WhatsAppHelpers): Promise<string> {
  if (!helpers.drafts) return "Creating tasks from WhatsApp isn't switched on yet. Add it in the LMS.";
  let drafts: WhatsAppTaskDraft[];
  try {
    drafts = await helpers.drafts(person, text);
  } catch (error) {
    return error instanceof Error && error.message ? error.message : "I couldn't read a task in that. Try again, or add it in the LMS.";
  }
  if (!drafts.length) return 'I couldn\'t find a task in that. Try "Sravani: send the GMC quote by Friday".';
  const team = new Map((await taskRecipients(ctx, person)).map((m) => [m.id, m.full_name]));
  const made: string[] = [];
  const failed: string[] = [];
  for (const d of drafts.slice(0, 5)) {
    try {
      const task = await createWorkTask(ctx, person, {
        title: d.title,
        description: d.description,
        priority: d.priority,
        due_at: isIsoDate(d.due_date) ? dueDateToIso(d.due_date) : null,
        assignee_id: d.assignee_id || person.id,
        tags: d.tags,
      });
      const who = task.assignee_id === person.id ? "for you" : `for ${team.get(task.assignee_id) ?? "them"}`;
      made.push(`- "${task.title}" ${who}${task.due_at ? `, due ${dayMonth.format(new Date(task.due_at))}` : ""}`);
    } catch (error) {
      failed.push(`- "${d.title}": ${error instanceof Error ? error.message : "not saved"}`);
    }
  }
  return [
    made.length ? `Created ${made.length === 1 ? "1 task" : `${made.length} tasks`}:` : "",
    ...made,
    failed.length ? "Not created:" : "",
    ...failed,
    made.length ? "Open the LMS to change anything." : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * A pasted client message (not forwarded): long, carries a phone number or an
 * email, and isn't a question to the copilot. Task commands are matched earlier.
 */
export function looksLikeClientDetails(text: string): boolean {
  if (text.length < 80 || /\?\s*$/.test(text)) return false;
  return /(?:\+?91[\s-]?)?[6-9]\d{4}[\s-]?\d{5}\b/.test(text) || /[\w.+-]+@[\w-]+\.[\w.]+/.test(text);
}

/** Drafts older than this can't be opened and are pruned. */
const DRAFT_DAYS = 7;

async function leadFromMedia(ctx: DataContext, person: Actor, media: { id: string; kind: "image" | "pdf" }, helpers: WhatsAppHelpers, at: Date): Promise<string> {
  if (!helpers.fetchMedia || !helpers.readLead) return "Reading photos and PDFs isn't switched on yet. Use AI Intake in the LMS.";
  let bytes: Uint8Array;
  try {
    bytes = await helpers.fetchMedia(media.id);
  } catch {
    return "I couldn't download that file. Keep it under 5 MB and try again.";
  }
  return leadFromSource(ctx, person, { kind: media.kind, bytes }, helpers, at);
}

async function leadFromSource(ctx: DataContext, person: Actor, source: LeadSource, helpers: WhatsAppHelpers, at: Date): Promise<string> {
  if (!helpers.readLead) return "Lead drafts from WhatsApp aren't switched on yet. Use AI Intake in the LMS.";
  let reading: LeadReading;
  try {
    reading = await helpers.readLead(person, source);
  } catch (error) {
    return error instanceof Error && error.message ? error.message : "I couldn't read a lead in that. Try AI Intake in the LMS.";
  }
  const lead = reading.lead;
  const field = (k: string) => String(lead[k] ?? "").trim();
  if (!field("client_name") && !field("poc_name") && !field("poc_contact_number") && !field("poc_email_id")) {
    return "I couldn't find a client in that. Forward the client's message, or send a clearer photo or PDF.";
  }
  const id = await saveWhatsAppLeadDraft(ctx, person, source.kind, reading, at);
  const product = calendarProductLabel(field("policy_product") as PolicyProduct, field("business_type") as BusinessType);
  const contact = [field("poc_name"), field("poc_contact_number") || field("poc_email_id")].filter(Boolean).join(", ");
  return [
    `Lead draft ready: ${field("client_name") || "client name not found"}`,
    product !== "Renewal" ? `Product: ${product}` : "",
    contact ? `Contact: ${contact}` : "",
    reading.dropped.length ? `Left out: ${reading.dropped.join("; ")}` : "",
    `Check and save it here (nothing is saved until you do): ${(helpers.appUrl ?? "").replace(/\/$/, "")}/leads/new?wa=${id}`,
  ]
    .filter(Boolean)
    .join("\n");
}

/** Keeps a lead draft for this person and prunes their old ones. Returns its id. */
export async function saveWhatsAppLeadDraft(ctx: DataContext, person: Actor, kind: string, reading: LeadReading, at: Date = new Date()): Promise<string> {
  const id = crypto.randomUUID();
  const cutoff = new Date(at.getTime() - DRAFT_DAYS * 24 * 60 * 60_000).toISOString();
  await ctx.db.batch([
    ctx.db.delete(whatsappLeadDrafts).where(and(eq(whatsappLeadDrafts.user_id, person.id), lt(whatsappLeadDrafts.created_at, cutoff))),
    ctx.db.insert(whatsappLeadDrafts).values({ id, user_id: person.id, lead: reading.lead, dropped: reading.dropped, kind, created_at: at.toISOString() }),
  ]);
  return id;
}

/** A lead draft from WhatsApp, only for the person who made it and only for a week. */
export async function getWhatsAppLeadDraft(
  ctx: DataContext,
  actor: Actor,
  id: string,
  at: Date = new Date(),
): Promise<{ lead: Record<string, unknown>; dropped: string[]; kind: string } | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const row = await ctx.db.query.whatsappLeadDrafts.findFirst({ where: and(eq(whatsappLeadDrafts.id, id), eq(whatsappLeadDrafts.user_id, actor.id)) });
  if (!row || row.created_at < new Date(at.getTime() - DRAFT_DAYS * 24 * 60 * 60_000).toISOString()) return null;
  return { lead: (row.lead ?? {}) as Record<string, unknown>, dropped: Array.isArray(row.dropped) ? (row.dropped as string[]) : [], kind: row.kind };
}

export const CLIENT_REPLY_SETTING = "whatsapp_client_reply";
export const CLIENT_REPLY_MAX = 1000;

/** The auto-reply for people outside the team ("" when off). */
export async function getWhatsAppClientReply(ctx: DataContext): Promise<string> {
  const row = await ctx.db.query.appSettings.findFirst({ where: eq(appSettings.key, CLIENT_REPLY_SETTING) });
  return typeof row?.value === "string" ? row.value : "";
}

/** Admins set (or clear) the auto-reply for people outside the team. */
export async function setWhatsAppClientReply(ctx: DataContext, actor: Actor, text: string): Promise<void> {
  assertTech(actor);
  const value = text.trim();
  if (value.length > CLIENT_REPLY_MAX) throw new InvalidInputError("Keep the reply under 1,000 characters.");
  const before = await getWhatsAppClientReply(ctx);
  const stamp = new Date().toISOString();
  await ctx.db.batch([
    ctx.db
      .insert(appSettings)
      .values({ key: CLIENT_REPLY_SETTING, value, description: "WhatsApp auto-reply for people outside the team (empty = off).", updated_at: stamp, updated_by: actor.id })
      .onConflictDoUpdate({ target: appSettings.key, set: { value, updated_at: stamp, updated_by: actor.id } }),
    auditInsert(ctx, actor, "app_settings", CLIENT_REPLY_SETTING, "UPDATE", { value: before }, { value }),
  ]);
}

/**
 * What to send someone outside the team who writes to the number: the
 * admins' auto-reply, at most once a day per number, or null.
 */
export async function clientAutoReply(ctx: DataContext, from: string, at: Date = new Date()): Promise<string | null> {
  const digits = from.replace(/\D/g, "");
  if (!digits) return null;
  const text = await getWhatsAppClientReply(ctx);
  if (!text) return null;
  const day = at.toISOString().slice(0, 10);
  return (await claimWhatsAppInbound(ctx, `client-reply:${digits}:${day}`, at)) ? text : null;
}

/** Alerts that went out on WhatsApp in the last 24 hours, for Admin > WhatsApp. */
export async function whatsAppSentToday(ctx: DataContext, actor: Actor, at: Date = new Date()): Promise<number> {
  assertTech(actor);
  const since = new Date(at.getTime() - 24 * 60 * 60_000).toISOString();
  const rows = await ctx.db
    .select({ id: notifications.id })
    .from(notifications)
    .where(and(isNotNull(notifications.whatsapp_msg_id), gte(notifications.created_at, since), lt(notifications.created_at, at.toISOString())));
  return rows.length;
}

/** An admin sends a test alert to someone's WhatsApp, to check the setup end to end. */
export async function sendWhatsAppTest(ctx: DataContext, actor: Actor, userId: string, send: WhatsAppSender): Promise<void> {
  assertTech(actor);
  const member = await ctx.db.query.profiles.findFirst({ where: eq(profiles.id, userId) });
  if (!member?.whatsapp_phone) throw new InvalidInputError("Add their number first.");
  const result = await send({
    to: member.whatsapp_phone,
    title: "Test from CapitUp LMS",
    body: `Hi ${member.full_name}, WhatsApp task alerts are working.`,
    taskId: 0,
  });
  if (!result.ok) throw new InvalidInputError(`WhatsApp said: ${result.error}`);
}
