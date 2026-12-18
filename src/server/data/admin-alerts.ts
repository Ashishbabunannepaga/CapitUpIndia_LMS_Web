import "server-only";

import { and, eq, inArray } from "drizzle-orm";

import { appSettings, notifications, profiles } from "../db/schema";
import { assertTech, type Actor } from "./actor";
import { auditInsert } from "./audit";
import { CLOSED_WON_ALERT_SETTING } from "./closed-won-alerts";
import type { DataContext } from "./context";
import { InvalidInputError } from "./errors";

// Admin alert recipients (Ash, 2026-12-16): for each alert meant for the
// admins, the tech team picks who gets it and how, on Admin > Alert
// recipients. "Bell" is the in-app bell plus browser push; "WhatsApp" sends it
// through the WhatsApp cron (sendWhatsAppAlerts) to people with WhatsApp on.
//
// Nobody picked means the alert's usual people (the daily update reviewers, or
// every active admin), except Closed Won, which goes to nobody until someone
// is picked. Both channels off turns the alert off.
//
// To route a new admin alert: add it to ADMIN_ALERTS and build its bell rows
// with adminAlertRows().

export const ADMIN_ALERT_SETTING = "admin_alert_routes";
/** At most this many people per alert. */
export const ADMIN_ALERT_MAX_PEOPLE = 10;

type Fallback = "reviewers" | "admins" | "nobody";

type AlertInfo = {
  label: string;
  /** What it is and when it fires, for the settings page. */
  about: string;
  fallback: Fallback;
  bell: boolean;
  whatsapp: boolean;
};

export const ADMIN_ALERTS = {
  daily_missed: {
    label: "Daily updates missed",
    about: "Just after midnight, the list of people who did not send the day's update.",
    fallback: "reviewers",
    bell: true,
    whatsapp: true,
  },
  daily_sent: {
    label: "Daily update sent",
    about: "Each time someone sends their daily update (and when it is late).",
    fallback: "reviewers",
    bell: true,
    whatsapp: false,
  },
  closed_won: {
    label: "Closed Won",
    about: "When a lead becomes Closed Won, with the lead's details and link. Nobody is alerted about their own change.",
    fallback: "nobody",
    bell: true,
    whatsapp: true,
  },
  monthly_renewals: {
    label: "Renewals this month (team)",
    about: "On the 1st of each month at 09:30, how many renewals each agent has due that month and the premium at stake. Each agent also gets their own list.",
    fallback: "admins",
    bell: true,
    whatsapp: true,
  },
  system_health: {
    label: "System health",
    about: "When the site or database stops answering, errors pile up, or it recovers. Outside channels (ntfy, Telegram) are set on System health.",
    fallback: "admins",
    bell: true,
    whatsapp: false,
  },
  sign_in_failures: {
    label: "Failed sign-ins",
    about: "Repeated wrong passwords on one account or from one address.",
    fallback: "admins",
    bell: true,
    whatsapp: false,
  },
} as const satisfies Record<string, AlertInfo>;

export type AdminAlertKey = keyof typeof ADMIN_ALERTS;
export const ADMIN_ALERT_KEYS = Object.keys(ADMIN_ALERTS) as AdminAlertKey[];

const FALLBACK_LABEL: Record<Fallback, string> = {
  reviewers: "the daily update reviewers",
  admins: "every active admin",
  nobody: "nobody",
};

/** Only the database is needed, so the monitoring cron can send these too. */
type Db = Pick<DataContext, "db">;

export type AlertRoute = { to: string[]; bell: boolean; whatsapp: boolean };
type Stored = Partial<Record<AdminAlertKey, Partial<AlertRoute>>>;

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

async function setting(ctx: Db, key: string): Promise<unknown> {
  const row = await ctx.db.query.appSettings.findFirst({ where: eq(appSettings.key, key) });
  return row?.value;
}

async function storedRoutes(ctx: Db): Promise<Stored> {
  const value = await setting(ctx, ADMIN_ALERT_SETTING);
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Stored) : {};
}

/** The saved route for one alert: picked people (unresolved) and channels, defaults filled in. */
export async function savedRoute(ctx: Db, key: AdminAlertKey): Promise<AlertRoute> {
  const info = ADMIN_ALERTS[key];
  const saved = (await storedRoutes(ctx))[key] ?? {};
  // Closed Won keeps its people where Admin > WhatsApp used to keep them.
  const to = key === "closed_won" ? ids(await setting(ctx, CLOSED_WON_ALERT_SETTING)) : ids(saved.to);
  return {
    to,
    bell: typeof saved.bell === "boolean" ? saved.bell : info.bell,
    whatsapp: typeof saved.whatsapp === "boolean" ? saved.whatsapp : info.whatsapp,
  };
}

async function activeAdmins(ctx: Db): Promise<string[]> {
  const rows = await ctx.db
    .select({ id: profiles.id })
    .from(profiles)
    .where(and(eq(profiles.role, "ADMIN"), eq(profiles.is_active, true)));
  return rows.map((r) => r.id);
}

/**
 * Who gets an alert now and how: the picked people still active, else the
 * alert's usual people. `fallback` gives the usual people for "reviewers"
 * (daily-updates.ts passes its reviewer list, to keep this module free of it).
 */
export async function alertRoute(
  ctx: Db,
  key: AdminAlertKey,
  reviewers?: () => Promise<string[]>,
): Promise<AlertRoute> {
  const route = await savedRoute(ctx, key);
  if (!route.bell && !route.whatsapp) return { ...route, to: [] };
  let to: string[] = [];
  if (route.to.length > 0) {
    const active = await ctx.db
      .select({ id: profiles.id })
      .from(profiles)
      .where(and(inArray(profiles.id, route.to), eq(profiles.is_active, true)));
    const ok = new Set(active.map((a) => a.id));
    to = route.to.filter((id) => ok.has(id));
  }
  if (to.length === 0) {
    const fallback = ADMIN_ALERTS[key].fallback as Fallback;
    to = fallback === "admins" ? await activeAdmins(ctx) : fallback === "reviewers" ? ((await reviewers?.()) ?? (await activeAdmins(ctx))) : [];
  }
  return { ...route, to };
}

type AlertMessage = { title: string; body: string; lead_id?: number | null; created_at?: string };

/** The rows for one alert to `route.to` (less `skip`), marked for the bell and WhatsApp as routed. */
export function alertRows(route: AlertRoute, message: AlertMessage, at: Date = new Date(), skip: Iterable<string> = []) {
  const left = new Set(skip);
  const stamp = at.toISOString();
  return route.to
    .filter((id) => !left.has(id))
    .map((user_id) => ({
      user_id,
      kind: "other" as const,
      title: message.title.slice(0, 300),
      body: message.body.slice(0, 2000),
      lead_id: message.lead_id ?? null,
      created_at: message.created_at ?? stamp,
      in_bell: route.bell,
      via_whatsapp: route.whatsapp,
      // Settled at once for a channel that is off, so neither cron picks it up.
      pushed_at: route.bell ? null : stamp,
      whatsapp_at: route.whatsapp ? null : stamp,
    }));
}

/** Routes an alert and writes its rows. Returns how many people were told. */
export async function sendAdminAlert(
  ctx: Db,
  key: AdminAlertKey,
  message: AlertMessage,
  options: { at?: Date; skip?: Iterable<string>; reviewers?: () => Promise<string[]> } = {},
): Promise<number> {
  const route = await alertRoute(ctx, key, options.reviewers);
  const rows = alertRows(route, message, options.at, options.skip);
  // D1 caps bound parameters per statement, so a few rows at a time.
  for (let i = 0; i < rows.length; i += 5) await ctx.db.insert(notifications).values(rows.slice(i, i + 5));
  return rows.length;
}

export type AlertSetupRow = AlertRoute & { key: AdminAlertKey; label: string; about: string; fallback: string };
export type AlertSetup = {
  alerts: AlertSetupRow[];
  team: { id: string; full_name: string; role: string; whatsapp: boolean }[];
};

/** Every admin alert with who gets it, and the team to pick from. Tech team only. */
export async function adminAlertSetup(ctx: DataContext, actor: Actor): Promise<AlertSetup> {
  assertTech(actor);
  const team = await ctx.db
    .select({ id: profiles.id, full_name: profiles.full_name, role: profiles.role, phone: profiles.whatsapp_phone, on: profiles.whatsapp_on })
    .from(profiles)
    .where(eq(profiles.is_active, true));
  team.sort((a, b) => (a.role === b.role ? a.full_name.localeCompare(b.full_name) : a.role === "ADMIN" ? -1 : 1));
  const alerts: AlertSetupRow[] = [];
  for (const key of ADMIN_ALERT_KEYS) {
    const info = ADMIN_ALERTS[key];
    const route = await savedRoute(ctx, key);
    alerts.push({ key, label: info.label, about: info.about, fallback: FALLBACK_LABEL[info.fallback as Fallback], ...route });
  }
  return { alerts, team: team.map((t) => ({ id: t.id, full_name: t.full_name, role: t.role, whatsapp: Boolean(t.on && t.phone) })) };
}

/** Picks who gets one alert and how. Tech team only. */
export async function setAdminAlertRoute(ctx: DataContext, actor: Actor, key: string, input: AlertRoute): Promise<void> {
  assertTech(actor);
  if (!(key in ADMIN_ALERTS)) throw new InvalidInputError("That alert doesn't exist.");
  const alert = key as AdminAlertKey;
  const to = [...new Set(input.to.map((id) => String(id).trim()).filter(Boolean))];
  if (to.length > ADMIN_ALERT_MAX_PEOPLE) throw new InvalidInputError(`Pick at most ${ADMIN_ALERT_MAX_PEOPLE} people.`);
  if (to.length > 0) {
    const found = await ctx.db
      .select({ id: profiles.id })
      .from(profiles)
      .where(and(inArray(profiles.id, to), eq(profiles.is_active, true)));
    if (found.length !== to.length) throw new InvalidInputError("Someone in that list is no longer active.");
  }
  const before = await storedRoutes(ctx);
  const beforeClosedWon = alert === "closed_won" ? ids(await setting(ctx, CLOSED_WON_ALERT_SETTING)) : null;
  const channels = { bell: Boolean(input.bell), whatsapp: Boolean(input.whatsapp) };
  const after: Stored = { ...before, [alert]: alert === "closed_won" ? channels : { to, ...channels } };
  const stamp = new Date().toISOString();
  const writes = [
    ctx.db
      .insert(appSettings)
      .values({
        key: ADMIN_ALERT_SETTING,
        value: after,
        description: "Who gets each admin alert, and on which channels (Admin > Alert recipients).",
        updated_at: stamp,
        updated_by: actor.id,
      })
      .onConflictDoUpdate({ target: appSettings.key, set: { value: after, updated_at: stamp, updated_by: actor.id } }),
    auditInsert(ctx, actor, "app_settings", ADMIN_ALERT_SETTING, "UPDATE", { value: before[alert] ?? null }, { value: after[alert] }),
  ] as const;
  if (beforeClosedWon) {
    await ctx.db.batch([
      ...writes,
      ctx.db
        .insert(appSettings)
        .values({
          key: CLOSED_WON_ALERT_SETTING,
          value: to,
          description: "People who get an alert with the lead's details when a lead becomes Closed Won.",
          updated_at: stamp,
          updated_by: actor.id,
        })
        .onConflictDoUpdate({ target: appSettings.key, set: { value: to, updated_at: stamp, updated_by: actor.id } }),
      auditInsert(ctx, actor, "app_settings", CLOSED_WON_ALERT_SETTING, "UPDATE", { value: beforeClosedWon }, { value: to }),
    ]);
  } else {
    await ctx.db.batch([...writes]);
  }
}
