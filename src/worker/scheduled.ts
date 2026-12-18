import { todayInBusinessTz } from "@/lib/dates";
import { appLeadsFeed } from "@/server/appfeed/feed";
import { syncAppWithdrawals } from "@/server/data/app-leads";
import { createDataContext } from "@/server/data/context";
import {
  CHECK_EVERY_MINUTES,
  recordAppError,
  runMonitor,
  sendDailySummary,
  type AlertSender,
  type SiteProbe,
} from "@/server/data/monitoring";
import { rollAutoRenewals, rollMissedRenewals } from "@/server/data/leads";
import { deliverDueReminders, deliverTaskReminders, escalateIgnoredReminders } from "@/server/data/notifications";
import { nudgeAwaitingPolicy } from "@/server/data/awaiting-policy";
import { remindDailyUpdates, reportMissedDailyUpdates } from "@/server/data/daily-updates";
import { claimDailyJob, dailyJobDue, dailyJobRuns, releaseDailyJob, type DailyJob } from "@/server/data/daily-jobs";
import { generate } from "@/lib/ai/client";
import { MAX_OUTPUT_TOKENS, MODEL_CHAINS } from "@/lib/ai/models";
import { dayPlanPrompt, teamRiskPrompt } from "@/lib/ai/prompts";
import { sendDayPlans, type PlanWriter } from "@/server/data/day-plan";
import { sendMonthlyRenewalDigests } from "@/server/data/monthly-renewals";
import { runPlaybooks } from "@/server/data/playbooks";
import { winBackLostLeads } from "@/server/data/win-back";
import { purgeDeletedLeads } from "@/server/data/data-safety";
import { deliverScheduledTaskReminders, deliverTaskDueReminders } from "@/server/data/task-reminders";
import { pushPendingNotifications, type PushSender } from "@/server/data/push";
import { vapidKeysFrom } from "@/server/push/config";
import { sendWebPush } from "@/server/push/web-push";
import { alertSender, healthUrl, probeSite } from "@/server/monitoring/alerts";
import { sendWhatsAppAlerts } from "@/server/data/whatsapp";
import { taskAlertSender, whatsAppConfig, type WhatsAppSender } from "@/server/whatsapp/client";

/** Swapped out in tests. */
export type ScheduledDeps = {
  send?: AlertSender;
  probe?: SiteProbe;
  sleep?: (ms: number) => Promise<void>;
  /** Browser push sender; by default Web Push with the VAPID secrets, when they are set. */
  push?: PushSender | null;
  /** Writes the 09:00 day plans; by default OpenAI through generate(). */
  planWriter?: PlanWriter;
  /** WhatsApp alert sender; by default the Cloud API with the WHATSAPP_* secrets, when they are set. */
  whatsapp?: WhatsAppSender | null;
};

/**
 * What went wrong, for logs and System health. A failed database call says
 * "Failed query: <the SQL>" and keeps the real reason in `cause` (sometimes
 * a cause of a cause), so every reason in the chain goes first and the SQL
 * is cut short.
 */
export function message(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const reasons: string[] = [];
  let next: unknown = error.cause;
  for (let depth = 0; next != null && depth < 5; depth++) {
    const text = next instanceof Error ? next.message : typeof next === "object" ? JSON.stringify(next) : String(next);
    if (text && !reasons.includes(text) && text !== error.message) reasons.push(text);
    next = next instanceof Error ? next.cause : undefined;
  }
  if (!reasons.length) return error.message || error.name;
  if (!error.message) return reasons.join(": ");
  const text = error.message.startsWith("Failed query:") ? `${error.message.slice(0, 120)}...` : error.message;
  return `${reasons.join(": ")} (${text})`;
}

/**
 * D1 refuses queries while a long-running import (wrangler d1 execute of a
 * big file) is going on. That is expected during an admin's import, not a
 * broken job, and the job runs again next minute.
 */
export function isD1ImportBusy(error: unknown): boolean {
  return /long-running import/i.test(message(error));
}

/** How long to wait before the one retry when D1 is busy with an import. */
export const D1_BUSY_RETRY_MS = 3_000;

/**
 * Run one background job. If D1 is busy with an import it is tried once
 * more; if still busy it is skipped quietly (logged, not alerted), because
 * the next minute's run picks the work up. Any other failure goes to the
 * logs and System health with its real reason.
 */
export async function runJob(
  ctx: ReturnType<typeof createDataContext>,
  at: Date,
  job: { label: string; path: string | null; sleep: (ms: number) => Promise<void> },
  work: () => Promise<void>,
): Promise<"done" | "busy" | "failed"> {
  for (let attempt = 1; ; attempt++) {
    try {
      await work();
      return "done";
    } catch (error) {
      if (isD1ImportBusy(error)) {
        if (attempt === 1) {
          await job.sleep(D1_BUSY_RETRY_MS);
          continue;
        }
        console.warn(`${job.label} skipped: the database is busy with an import. It runs again next minute.`);
        return "busy";
      }
      console.error(`${job.label} failed`, { message: message(error) });
      if (job.path) await recordAppError(ctx, { source: "job", path: job.path, message: message(error) }, at);
      return "failed";
    }
  }
}

/** The once-a-day jobs, in business time (India). A missed run catches up later that day, up to `until`. */
export const DAILY_JOBS = {
  morningPlans: { name: "morning_plans", at: "09:00", until: "12:00" },
  dailyReport: { name: "daily_report", at: "09:00" },
  binPurge: { name: "bin_purge", at: "09:10" },
  awaitingPolicy: { name: "awaiting_policy", at: "10:00", until: "19:00" },
  monthlyRenewals: { name: "monthly_renewals", at: "09:30", until: "19:00" },
  dailyUpdateFirst: { name: "daily_update_first", at: "17:00", until: "20:30" },
  dailyUpdateLast: { name: "daily_update_last", at: "20:30", until: "23:59" },
  dailyUpdateMissed: { name: "daily_update_missed", at: "00:05", until: "10:00" },
} as const satisfies Record<string, DailyJob>;

/**
 * Runs a daily job if it is due (see daily-jobs.ts). It is claimed for the
 * day first, so overlapping minutes cannot both run it. If the database was
 * busy with an import the claim is given back and the next minute tries
 * again; a real failure is recorded and not retried until tomorrow, so a
 * broken job cannot alert every minute.
 */
async function runDailyJob(
  ctx: ReturnType<typeof createDataContext>,
  at: Date,
  runs: Map<string, string>,
  job: DailyJob,
  options: { label: string; path: string | null; sleep: (ms: number) => Promise<void> },
  work: () => Promise<void>,
): Promise<void> {
  if (!dailyJobDue(job, at, runs.get(job.name))) return;
  const claim = await claimDailyJob(ctx, job, at);
  if (!claim) return;
  const outcome = await runJob(ctx, at, options, work);
  if (outcome === "busy") await releaseDailyJob(ctx, job, at, claim.previous);
}

/**
 * The per-minute Cron Trigger: send renewal reminders that are due, remind
 * people of tasks and meetings, walk Task Grid tasks up their due-time
 * ladder, push all of it to browsers (outside quiet hours); hourly escalate
 * T-10 / T-3 reminders still ignored after 3 days; every 15 minutes stop LMS
 * leads whose CapitUp app user withdrew consent; every 5 minutes run the
 * health check (src/server/data/monitoring.ts); and once a day (DAILY_JOBS,
 * with catch-up) send day plans and the monitoring report at 09:00 IST, empty
 * the bin, remind owners of deals awaiting their policy, send the 1st-of-month
 * renewals digest (09:30), and run the daily
 * update reminders (17:00, 20:30) and missed list (00:05).
 */
export async function runScheduled(env: CloudflareEnv, at = new Date(), deps: ScheduledDeps = {}): Promise<void> {
  const ctx = createDataContext(env.DB, env, env.CARDS);
  const send = deps.send ?? alertSender(env);
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  await runJob(ctx, at, { label: "Renewal reminder delivery", path: "Renewal reminders", sleep }, async () => {
    const delivered = await deliverDueReminders(ctx, at);
    if (delivered > 0) console.log(`Delivered ${delivered} renewal reminder notification(s).`);
  });

  await runJob(ctx, at, { label: "Task reminder delivery", path: "Task reminders", sleep }, async () => {
    const reminded = await deliverTaskReminders(ctx, at);
    if (reminded > 0) console.log(`Delivered ${reminded} task and meeting reminder(s).`);
  });

  await runJob(ctx, at, { label: "Task Grid reminders", path: "Task Grid reminders", sleep }, async () => {
    const nudged = await deliverTaskDueReminders(ctx, at);
    if (nudged > 0) console.log(`Sent ${nudged} Task Grid due-time reminder(s).`);
  });

  await runJob(ctx, at, { label: "Scheduled task reminders", path: "Scheduled task reminders", sleep }, async () => {
    const reminded = await deliverScheduledTaskReminders(ctx, at);
    if (reminded > 0) console.log(`Sent ${reminded} scheduled task reminder(s).`);
  });

  // Whatever landed in a bell this minute (reminders, assignments) also goes
  // to the person's browsers that allowed push. Needs the VAPID secrets.
  const vapid = vapidKeysFrom(env);
  const push = deps.push !== undefined ? deps.push : vapid ? ((target, msg) => sendWebPush(target, msg, vapid)) satisfies PushSender : null;
  if (push) {
    await runJob(ctx, at, { label: "Browser push", path: "Browser push", sleep }, async () => {
      const pushed = await pushPendingNotifications(ctx, push, at);
      if (pushed > 0) console.log(`Pushed ${pushed} browser notification(s).`);
    });
  }

  const waConfig = whatsAppConfig(env);
  const whatsapp = deps.whatsapp !== undefined ? deps.whatsapp : waConfig ? taskAlertSender(waConfig) : null;
  if (whatsapp) {
    await runJob(ctx, at, { label: "WhatsApp alerts", path: "WhatsApp alerts", sleep }, async () => {
      const sent = await sendWhatsAppAlerts(ctx, whatsapp, at, env.BETTER_AUTH_URL?.trim());
      if (sent > 0) console.log(`Sent ${sent} WhatsApp task alert(s).`);
    });
  }

  const minute = at.getUTCMinutes();
  // Hourly: Auto Renewed (term life) policies whose date passed renewed themselves.
  if (minute === 7) {
    await runJob(ctx, at, { label: "Auto-renewal roll", path: "Auto renewals", sleep }, async () => {
      const rolled = await rollAutoRenewals(ctx, todayInBusinessTz(at));
      if (rolled > 0) console.log(`Moved ${rolled} auto-renewed polic${rolled === 1 ? "y" : "ies"} to next year.`);
    });
  }
  // Hourly: lost and missed renewals whose date passed move on to next year's calendar.
  if (minute === 7) {
    await runJob(ctx, at, { label: "Missed-renewal roll", path: "Missed renewals", sleep }, async () => {
      const moved = await rollMissedRenewals(ctx, todayInBusinessTz(at));
      if (moved > 0) console.log(`Moved ${moved} lost or missed renewal(s) to next year.`);
    });
  }

  // Hourly: renewal playbook steps whose date has come become reminders (bell + WhatsApp).
  if (minute === 17) {
    await runJob(ctx, at, { label: "Renewal playbooks", path: "Renewal playbooks", sleep }, async () => {
      const steps = await runPlaybooks(ctx, at);
      if (steps > 0) console.log(`Sent ${steps} renewal playbook reminder(s).`);
    });
  }


  // Hourly: admins hear about T-10 / T-3 reminders still ignored 3 days later.
  if (minute === 37) {
    await runJob(ctx, at, { label: "Renewal escalation", path: "Renewal escalation", sleep }, async () => {
      const escalated = await escalateIgnoredReminders(ctx, at);
      if (escalated > 0) console.log(`Escalated ${escalated} ignored renewal reminder(s) to admins.`);
    });
  }

  // Hourly: lost clients whose next renewal is near open again as Prospects.
  if (minute === 27) {
    await runJob(ctx, at, { label: "Win-back", path: "Win-back", sleep }, async () => {
      const reopened = await winBackLostLeads(ctx, at);
      if (reopened > 0) console.log(`Reopened ${reopened} lost lead(s) for win-back.`);
    });
  }

  if (minute % 15 === 0) {
    await runJob(ctx, at, { label: "App withdrawal sync", path: "App consent sync", sleep }, async () => {
      const stopped = await syncAppWithdrawals(appLeadsFeed, ctx);
      if (stopped > 0) console.log(`Marked ${stopped} lead(s) do-not-contact after app consent was withdrawn.`);
    });
  }

  if (minute % CHECK_EVERY_MINUTES === 0) {
    try {
      await runMonitor(ctx, { siteUrl: healthUrl(env), probe: deps.probe ?? ((url) => probeSite(url)), send, sleep: deps.sleep }, at);
    } catch (error) {
      console.error("Health check failed", { message: message(error) });
    }
  }

  // Once a day, in India time, catching up later that day if the minute was missed.
  const runs = await dailyJobRuns(ctx).catch((error) => {
    console.error("Daily job check failed", { message: message(error) });
    return null;
  });
  if (runs) {
    await runDailyJob(ctx, at, runs, DAILY_JOBS.morningPlans, { label: "Morning plans", path: "Morning plans", sleep }, async () => {
      const writer: PlanWriter =
        deps.planWriter ??
        (async (person, kind, facts, admin) => {
          const today = todayInBusinessTz(at);
          const { value } = await generate({
            ctx,
            user: person,
            feature: "other",
            models: MODEL_CHAINS.summary,
            system: kind === "plan" ? dayPlanPrompt(today, admin) : teamRiskPrompt(today),
            maxOutputTokens: MAX_OUTPUT_TOKENS.dayPlan,
            text: facts,
            parse: (out) => {
              const clean = out.trim();
              if (!clean) throw new Error("Empty plan");
              return clean;
            },
          });
          return value;
        });
      const plans = await sendDayPlans(ctx, at, writer);
      if (plans > 0) console.log(`Sent ${plans} morning plan(s) and team report(s).`);
    });

    await runDailyJob(ctx, at, runs, DAILY_JOBS.dailyReport, { label: "Daily monitoring report", path: null, sleep }, async () => {
      await sendDailySummary(ctx, send, at);
    });

    // Leads deleted more than 90 days ago leave the bin.
    await runDailyJob(ctx, at, runs, DAILY_JOBS.binPurge, { label: "Bin purge", path: "Deleted leads bin", sleep }, async () => {
      const purged = await purgeDeletedLeads(ctx, at);
      if (purged > 0) console.log(`Emptied ${purged} lead(s) from the bin.`);
    });

    // Won deals still waiting for their policy after a week remind their owners.
    await runDailyJob(ctx, at, runs, DAILY_JOBS.awaitingPolicy, { label: "Awaiting-policy reminders", path: "Awaiting policy reminders", sleep }, async () => {
      const nudged = await nudgeAwaitingPolicy(ctx, at);
      if (nudged > 0) console.log(`Sent ${nudged} awaiting-policy reminder(s).`);
    });

    // On the 1st of the month: each owner's renewals due that month, and the team summary for admins.
    await runDailyJob(ctx, at, runs, DAILY_JOBS.monthlyRenewals, { label: "Monthly renewals digest", path: "Monthly renewals digest", sleep }, async () => {
      const sent = await sendMonthlyRenewalDigests(ctx, at);
      if (sent > 0) console.log(`Sent ${sent} monthly renewal digest(s).`);
    });

    // Daily update desk: remind agents at 17:00 and 20:30 India time; just
    // after midnight tell the reviewers who missed yesterday's.
    await runDailyJob(ctx, at, runs, DAILY_JOBS.dailyUpdateFirst, { label: "Daily update reminder", path: "Daily update reminders", sleep }, async () => {
      const sent = await remindDailyUpdates(ctx, "first", at);
      if (sent > 0) console.log(`Sent ${sent} daily update reminder(s).`);
    });
    await runDailyJob(ctx, at, runs, DAILY_JOBS.dailyUpdateLast, { label: "Daily update last call", path: "Daily update reminders", sleep }, async () => {
      const sent = await remindDailyUpdates(ctx, "last", at);
      if (sent > 0) console.log(`Sent ${sent} daily update last call(s).`);
    });
    await runDailyJob(ctx, at, runs, DAILY_JOBS.dailyUpdateMissed, { label: "Daily update missed list", path: "Daily update reminders", sleep }, async () => {
      const told = await reportMissedDailyUpdates(ctx, at);
      if (told > 0) console.log(`Told ${told} reviewer(s) about missed daily updates.`);
    });
  }
}
