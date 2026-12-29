import { vi } from "vitest";
vi.mock("server-only", () => ({}));

import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { appSettings, notifications } from "../../db/schema";
import type { WhatsAppAlert } from "../../whatsapp/client";
import { ADMIN_ALERT_SETTING, adminAlertSetup, alertRoute, sendAdminAlert, setAdminAlertRoute } from "../admin-alerts";
import { CLOSED_WON_ALERT_SETTING } from "../closed-won-alerts";
import { setReviewers, reportMissedDailyUpdates } from "../daily-updates";
import { recentNotifications } from "../notifications";
import { sendWhatsAppAlerts, setWhatsApp } from "../whatsapp";
import { createUser } from "../users";
import { PASSWORD, testWorld } from "./helpers";

// Admin > Alert recipients (Ash, 2026-12-16): pick who gets each admin alert, by bell and/or WhatsApp.

const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);
// Tuesday 9 Mar 2027 is a working day, so its missed list goes out just after midnight.
const MISSED_AT = ist("2027-03-10", "00:05");

describe("admin alert recipients", () => {
  let w: Awaited<ReturnType<typeof testWorld>>;
  let satish: Awaited<ReturnType<typeof createUser>>;
  let boss: Awaited<ReturnType<typeof createUser>>;
  const sent: WhatsAppAlert[] = [];
  const send = async (a: WhatsAppAlert) => {
    sent.push(a);
    return { ok: true as const, id: `wamid.alert.${sent.length}` };
  };

  beforeAll(async () => {
    w = await testWorld();
    satish = await createUser(w.ctx, w.admin, { email: "satish@capitup.test", fullName: "Satish Rudra", password: PASSWORD, role: "ADMIN" });
    boss = await createUser(w.ctx, w.admin, { email: "bina@capitup.test", fullName: "Bina Boss", password: PASSWORD, role: "ADMIN" });
    await setWhatsApp(w.ctx, w.admin, w.admin.id, "98765 00001", true);
    await setWhatsApp(w.ctx, w.admin, satish.id, "98765 00002", true);
    await setWhatsApp(w.ctx, w.admin, boss.id, "98765 00003", true);
  });
  afterAll(() => w.dispose());
  beforeEach(async () => {
    await w.ctx.db.delete(notifications);
    await w.ctx.db.delete(appSettings).where(eq(appSettings.key, ADMIN_ALERT_SETTING));
    sent.length = 0;
  });

  const satishActor = () => ({ ...w.admin, id: satish.id, full_name: satish.full_name, is_tech: false });

  it("only the tech team sees and sets the routes", async () => {
    await expect(adminAlertSetup(w.ctx, w.amit)).rejects.toThrow();
    await expect(adminAlertSetup(w.ctx, satishActor())).rejects.toThrow();
    await expect(setAdminAlertRoute(w.ctx, w.amit, "daily_missed", { to: [], bell: true, whatsapp: true })).rejects.toThrow();
    await expect(setAdminAlertRoute(w.ctx, satishActor(), "daily_missed", { to: [], bell: true, whatsapp: true })).rejects.toThrow();
    await expect(setAdminAlertRoute(w.ctx, w.admin, "no_such_alert", { to: [], bell: true, whatsapp: true })).rejects.toThrow();
    await expect(setAdminAlertRoute(w.ctx, w.admin, "daily_missed", { to: ["not-a-person"], bell: true, whatsapp: true })).rejects.toThrow();
    const setup = await adminAlertSetup(w.ctx, w.admin);
    expect(setup.alerts.map((a) => a.key)).toEqual(["daily_missed", "daily_sent", "closed_won", "monthly_renewals", "system_health", "sign_in_failures"]);
    expect(setup.team.map((t) => t.full_name)).toContain("Satish Rudra");
  });

  it("with nobody picked, the missed list goes to the reviewers by bell and WhatsApp, as before", async () => {
    expect(await reportMissedDailyUpdates(w.ctx, MISSED_AT)).toBe(3); // all three admins
    const rows = await w.ctx.db.select().from(notifications);
    expect(rows.every((r) => r.in_bell && r.via_whatsapp && r.whatsapp_at === null)).toBe(true);
    // Picked reviewers narrow it.
    await w.ctx.db.delete(notifications);
    await setReviewers(w.ctx, w.admin, [boss.id]);
    expect(await reportMissedDailyUpdates(w.ctx, MISSED_AT)).toBe(1);
    await setReviewers(w.ctx, w.admin, []);
  });

  it("Ash's setup: the missed list reaches only Ashish and Satish, on WhatsApp only", async () => {
    await setAdminAlertRoute(w.ctx, w.admin, "daily_missed", { to: [w.admin.id, satish.id], bell: false, whatsapp: true });
    expect(await reportMissedDailyUpdates(w.ctx, MISSED_AT)).toBe(2);

    const rows = await w.ctx.db.select().from(notifications);
    expect(new Set(rows.map((r) => r.user_id))).toEqual(new Set([w.admin.id, satish.id]));
    expect(rows.every((r) => !r.in_bell && r.pushed_at !== null)).toBe(true);
    // Not in the bell or its unread count.
    const bell = await recentNotifications(w.ctx, w.admin);
    expect(bell.items).toHaveLength(0);
    expect(bell.unread).toBe(0);

    // WhatsApp sends both, with the daily updates link and Done / Snooze.
    expect(await sendWhatsAppAlerts(w.ctx, send, MISSED_AT, "https://lms.example")).toBe(2);
    expect(sent.map((s) => s.to).sort()).toEqual(["919876500001", "919876500002"]);
    expect(sent[0].title).toMatch(/^Daily updates missed: Amit Agent, Neha Agent/);
    expect(sent[0].body).toContain("Open: https://lms.example/admin/daily-updates");
    expect(sent[0].buttons).toBeTruthy();
    expect(await sendWhatsAppAlerts(w.ctx, send, MISSED_AT, "https://lms.example")).toBe(0);
  });

  it("bell only keeps the missed list off WhatsApp; both off turns it off", async () => {
    await setAdminAlertRoute(w.ctx, w.admin, "daily_missed", { to: [satish.id], bell: true, whatsapp: false });
    expect(await reportMissedDailyUpdates(w.ctx, MISSED_AT)).toBe(1);
    expect(await sendWhatsAppAlerts(w.ctx, send, MISSED_AT)).toBe(0);
    expect((await recentNotifications(w.ctx, satishActor())).unread).toBe(1);

    await w.ctx.db.delete(notifications);
    await setAdminAlertRoute(w.ctx, w.admin, "daily_missed", { to: [satish.id], bell: false, whatsapp: false });
    expect(await reportMissedDailyUpdates(w.ctx, MISSED_AT)).toBe(0);
    expect(await w.ctx.db.select().from(notifications)).toHaveLength(0);
  });

  it("someone picked who is later disabled is skipped; if nobody is left, the usual people get it", async () => {
    const route = { to: [satish.id], bell: true, whatsapp: false };
    await setAdminAlertRoute(w.ctx, w.admin, "system_health", route);
    expect((await alertRoute(w.ctx, "system_health")).to).toEqual([satish.id]);
    await w.d1.prepare("update profiles set is_active = 0 where id = ?").bind(satish.id).run();
    try {
      expect(new Set((await alertRoute(w.ctx, "system_health")).to)).toEqual(new Set([w.admin.id, boss.id]));
    } finally {
      await w.d1.prepare("update profiles set is_active = 1 where id = ?").bind(satish.id).run();
    }
  });

  it("system health and failed sign-in alerts can go to WhatsApp too", async () => {
    await setAdminAlertRoute(w.ctx, w.admin, "system_health", { to: [w.admin.id], bell: true, whatsapp: true });
    expect(await sendAdminAlert(w.ctx, "system_health", { title: "Site down: /api/health", body: "No answer for 10 minutes." })).toBe(1);
    expect(await sendAdminAlert(w.ctx, "sign_in_failures", { title: "Failed sign-ins: amit@capitup.test", body: "5 wrong passwords." })).toBe(3);
    expect(await sendWhatsAppAlerts(w.ctx, send)).toBe(1);
    expect(sent[0]).toMatchObject({ to: "919876500001", title: "Site down: /api/health" });
  });

  it("Closed Won keeps its people in the old setting and follows the channels picked", async () => {
    await setAdminAlertRoute(w.ctx, w.admin, "closed_won", { to: [satish.id], bell: false, whatsapp: true });
    const old = await w.ctx.db.query.appSettings.findFirst({ where: eq(appSettings.key, CLOSED_WON_ALERT_SETTING) });
    expect(old?.value).toEqual([satish.id]);
    expect(await alertRoute(w.ctx, "closed_won")).toEqual({ to: [satish.id], bell: false, whatsapp: true });
    // Nobody picked: nobody gets it.
    await setAdminAlertRoute(w.ctx, w.admin, "closed_won", { to: [], bell: true, whatsapp: true });
    expect((await alertRoute(w.ctx, "closed_won")).to).toEqual([]);
  });

  it("the migration starts the missed list with tech@capitupindia.com and Satish Rudra on WhatsApp only", async () => {
    const sql = readFileSync(new URL("../../../../migrations/0037_admin_alert_routes.sql", import.meta.url), "utf8");
    const seed = sql.split("--> statement-breakpoint").pop()!;
    await w.d1.prepare("update profiles set email = 'tech@capitupindia.com' where id = ?").bind(w.admin.id).run();
    await w.d1.prepare(seed).run();
    expect(await alertRoute(w.ctx, "daily_missed")).toMatchObject({ bell: false, whatsapp: true });
    expect(new Set((await alertRoute(w.ctx, "daily_missed")).to)).toEqual(new Set([w.admin.id, satish.id]));
    // It never overwrites routes already set.
    await setAdminAlertRoute(w.ctx, w.admin, "daily_missed", { to: [boss.id], bell: true, whatsapp: false });
    await w.d1.prepare(seed).run();
    expect((await alertRoute(w.ctx, "daily_missed")).to).toEqual([boss.id]);
    // With neither person on the team, nothing is written.
    await w.ctx.db.delete(appSettings).where(eq(appSettings.key, ADMIN_ALERT_SETTING));
    await w.d1.prepare("update profiles set email = 'asha@capitup.test' where id = ?").bind(w.admin.id).run();
    await w.d1.prepare("update profiles set full_name = 'Satish R' where id = ?").bind(satish.id).run();
    await w.d1.prepare(seed).run();
    expect(await w.ctx.db.query.appSettings.findFirst({ where: eq(appSettings.key, ADMIN_ALERT_SETTING) })).toBeUndefined();
  });
});
