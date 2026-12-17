import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, like } from "drizzle-orm";

vi.mock("server-only", () => ({}));

import { dayState, deadlineOf, isOpenDay, isWorkingDay, lateUntilOf, streakOf, type UpdateStatus } from "@/lib/daily-updates";
import { dailyNotificationHref, DAILY_DUE_PREFIX, DAILY_MISSED_PREFIX, DAILY_SENT_PREFIX } from "@/lib/daily-updates";
import { todayInBusinessTz } from "@/lib/dates";
import { notificationHref } from "@/lib/notification-href";

import { businessHolidays, notifications, profiles } from "../../db/schema";
import {
  addItem,
  canReviewDaily,
  createLabel,
  hideLabel,
  listLabels,
  markLeave,
  myDailyNudge,
  myDesk,
  registerRows,
  remindDailyUpdates,
  removeItem,
  reportMissedDailyUpdates,
  reviewerIds,
  setReviewers,
  submitDay,
  teamDay,
  teamMonth,
  updateItem,
} from "../daily-updates";
import { AccessDeniedError, InvalidInputError } from "../errors";
import { addLeadNote, createLead } from "../leads";
import { createUser } from "../users";
import { sendWhatsAppAlerts, setWhatsApp } from "../whatsapp";
import type { WhatsAppAlert } from "../../whatsapp/client";
import { dailyRegisterXlsx, REGISTER_HEADER } from "@/lib/reports/daily-register";
import { PASSWORD, testWorld } from "./helpers";

let w: Awaited<ReturnType<typeof testWorld>>;
let boss: Awaited<ReturnType<typeof createUser>>;
let ravi: Awaited<ReturnType<typeof createUser>>;

/** A time on an India date: ist("2026-12-14", "17:00"). */
const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);
// Monday 14 Dec 2026 is a working day; Sunday 20 Dec is a day off.
const MON = "2026-12-14";
const TUE = "2026-12-15";

beforeAll(async () => {
  w = await testWorld();
  // Asha (w.admin) is the tech team; Bina is a plain admin; Ravi a third agent.
  boss = await createUser(w.ctx, w.admin, { email: "bina@capitup.test", fullName: "Bina Boss", password: PASSWORD, role: "ADMIN" });
  ravi = await createUser(w.ctx, w.admin, { email: "ravi@capitup.test", fullName: "Ravi Agent", password: PASSWORD });
  // The tests use fixed December 2026 dates, and someone only owes updates for
  // days after they joined: date everyone's account before those days, so the
  // suite doesn't start failing once the real clock passes them.
  await w.ctx.db.update(profiles).set({ created_at: "2026-11-01T00:00:00.000Z" });
});
afterAll(async () => {
  await w.dispose();
});

describe("daily update day rules", () => {
  const none = new Set<string>();

  it("closes a day at midnight and takes late updates until 10:00 the next morning", () => {
    expect(deadlineOf(MON)).toBe("2026-12-14T18:30:00.000Z");
    expect(lateUntilOf(MON)).toBe("2026-12-15T04:30:00.000Z");
    expect(isOpenDay(MON, MON, ist(MON, "23:59"))).toBe(true);
    expect(isOpenDay(MON, TUE, ist(TUE, "09:59"))).toBe(true);
    expect(isOpenDay(MON, TUE, ist(TUE, "10:00"))).toBe(false);
    expect(isOpenDay(TUE, MON, ist(MON, "12:00"))).toBe(false);
  });

  it("treats Sundays and holidays as days off", () => {
    expect(isWorkingDay(MON, none)).toBe(true);
    expect(isWorkingDay("2026-12-20", none)).toBe(false);
    expect(isWorkingDay("2026-12-25", new Set(["2026-12-25"]))).toBe(false);
  });

  it("works out each day's state", () => {
    const at = ist(TUE, "11:00");
    expect(dayState(null, MON, at, true)).toBe("missed");
    expect(dayState(null, MON, ist(TUE, "09:00"), true)).toBe("pending");
    expect(dayState(null, "2026-12-20", at, false)).toBe("off");
    expect(dayState({ status: "submitted", late: true }, MON, at, true)).toBe("late");
    expect(dayState({ status: "leave", late: false }, MON, at, true)).toBe("leave");
    expect(dayState({ status: "draft", late: false }, MON, at, true)).toBe("missed");
  });

  it("counts a streak over days off and leave, and breaks it on a missed day", () => {
    const sent = { status: "submitted" as UpdateStatus, late: false };
    const days = new Map([
      ["2026-12-18", sent], // Fri
      ["2026-12-19", { status: "leave" as UpdateStatus, late: false }], // Sat on leave
      // Sun 20: day off
      ["2026-12-21", { status: "submitted" as UpdateStatus, late: true }], // Mon, late still counts
    ]);
    // Tue 22 is still open, so it doesn't break the streak; Thu 17 was missed.
    expect(streakOf(days, "2026-12-22", ist("2026-12-22", "12:00"), none)).toBe(2);
  });

  it("opens daily update bell items on the right page", () => {
    expect(dailyNotificationHref(`${DAILY_DUE_PREFIX} send today's update`)).toBe("/daily");
    expect(dailyNotificationHref(`${DAILY_MISSED_PREFIX} Amit`)).toBe("/admin/daily-updates");
    expect(notificationHref({ lead_id: null, title: `${DAILY_SENT_PREFIX} Amit, 2 lines` })).toBe("/admin/daily-updates");
    expect(notificationHref({ lead_id: 5, title: "Something else" })).toBe("/leads/5");
  });
});

describe("daily update desk", () => {
  it("offers team labels to everyone and personal labels only to their maker", async () => {
    const team = await listLabels(w.ctx, w.amit);
    expect(team.map((l) => l.name)).toContain("Policy issued");
    expect(team.find((l) => l.name === "Policy issued")).toMatchObject({ stage: "issued", team: true });

    const mine = await createLabel(w.ctx, w.amit, { name: "  PDF sent to HR ", stage: "issued" });
    expect(mine).toMatchObject({ name: "PDF sent to HR", team: false, stage: "issued" });
    expect((await listLabels(w.ctx, w.neha)).map((l) => l.name)).not.toContain("PDF sent to HR");
    // The same name again gives the same label, whatever the case.
    expect((await createLabel(w.ctx, w.amit, { name: "pdf sent to hr" })).id).toBe(mine.id);
    // A team label's name is reused rather than copied.
    expect((await createLabel(w.ctx, w.neha, { name: "policy issued" })).team).toBe(true);

    await expect(createLabel(w.ctx, w.amit, { name: "Team only", team: true })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(createLabel(w.ctx, w.amit, { name: "x".repeat(41) })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(hideLabel(w.ctx, w.neha, mine.id)).rejects.toBeInstanceOf(AccessDeniedError);
    expect((await createLabel(w.ctx, boss, { name: "Renewal call", team: true })).team).toBe(true);
  });

  it("keeps each person's lines private and lets them change only their own", async () => {
    const at = ist(MON, "15:00");
    const labels = await listLabels(w.ctx, w.amit);
    const payment = labels.find((l) => l.name === "Payment link sent")!;
    const line = await addItem(w.ctx, w.amit, { date: MON, label_id: payment.id, client: "Ramesh family floater", amount: 24000, note: "Link sent on WhatsApp" }, at);
    expect(line).toMatchObject({ label: "Payment link sent", stage: "payment", amount: 24000 });
    // A label typed by name that doesn't exist yet becomes the person's own.
    const own = await addItem(w.ctx, w.amit, { date: MON, label: "Insurer visit", note: "Met Star Health RM" }, at);
    expect(own.label).toBe("Insurer visit");

    const desk = await myDesk(w.ctx, w.amit, at);
    expect(desk.today.items.map((i) => i.label)).toEqual(["Payment link sent", "Insurer visit"]);
    expect(desk.today.state).toBe("pending");
    expect((await myDesk(w.ctx, w.neha, at)).today.items).toEqual([]);

    await expect(updateItem(w.ctx, w.neha, line.id, { note: "hijack" }, at)).rejects.toBeInstanceOf(InvalidInputError);
    await expect(removeItem(w.ctx, w.neha, line.id, at)).rejects.toBeInstanceOf(InvalidInputError);
    // Someone else's personal label can't be borrowed by id.
    const amitsLabel = (await listLabels(w.ctx, w.amit)).find((l) => l.name === "Insurer visit")!;
    await expect(addItem(w.ctx, w.neha, { date: MON, label_id: amitsLabel.id }, at)).rejects.toBeInstanceOf(InvalidInputError);

    await updateItem(w.ctx, w.amit, line.id, { amount: 25000, note: "Link resent" }, at);
    expect((await myDesk(w.ctx, w.amit, at)).today.items[0]).toMatchObject({ amount: 25000, note: "Link resent" });
    await expect(addItem(w.ctx, w.amit, { date: MON, label: "Policy issued", amount: -5 }, at)).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("links a line only to the person's own leads", async () => {
    const at = ist(MON, "15:30");
    const nehas = await createLead(w.ctx, w.neha, { client_name: "Neha Only Traders" });
    await expect(addItem(w.ctx, w.amit, { date: MON, label: "Follow-up", lead_id: nehas }, at)).rejects.toBeInstanceOf(InvalidInputError);
    const amits = await createLead(w.ctx, w.amit, { client_name: "Renee Systems India" });
    const line = await addItem(w.ctx, w.amit, { date: MON, label: "Client meeting", lead_id: amits }, at);
    expect(line).toMatchObject({ lead_id: amits, client: "Renee Systems India" });
  });

  it("suggests lines from the person's own LMS work that day, once each", async () => {
    const lead = await createLead(w.ctx, w.neha, { client_name: "Suggest Me Pvt Ltd" });
    await addLeadNote(w.ctx, w.neha, lead, "Called HR, wants a GMC quote");
    const today = new Date();
    const date = todayInBusinessTz(today);
    const desk = await myDesk(w.ctx, w.neha, today);
    const keys = desk.today.suggestions.map((s) => s.auto_key);
    expect(keys).toContain(`new:${lead}`);
    expect(keys).toContain(`note:${lead}`);
    const note = desk.today.suggestions.find((s) => s.auto_key === `note:${lead}`)!;
    expect(note).toMatchObject({ label: "Follow-up", client: "Suggest Me Pvt Ltd", note: "Called HR, wants a GMC quote" });
    // Amit's desk never shows Neha's work.
    expect((await myDesk(w.ctx, w.amit, today)).today.suggestions.map((s) => s.auto_key)).not.toContain(`note:${lead}`);

    await addItem(w.ctx, w.neha, { date, label_id: note.label_id, lead_id: lead, note: note.note, source: "auto", auto_key: note.auto_key }, today);
    const after = await myDesk(w.ctx, w.neha, today);
    expect(after.today.suggestions.map((s) => s.auto_key)).not.toContain(`note:${lead}`);
    await expect(
      addItem(w.ctx, w.neha, { date, label_id: note.label_id, lead_id: lead, source: "auto", auto_key: note.auto_key }, today),
    ).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("sends an update, tells the reviewers in the bell, and marks a late one", async () => {
    await expect(submitDay(w.ctx, w.neha, { date: MON }, ist(MON, "18:00"))).rejects.toBeInstanceOf(InvalidInputError);
    const sent = await submitDay(w.ctx, w.amit, { date: MON, summary: "Good day", mood: "great" }, ist(MON, "18:00"));
    expect(sent).toEqual({ late: false, first: true });

    const bells = await w.ctx.db
      .select({ user_id: notifications.user_id, title: notifications.title })
      .from(notifications)
      .where(like(notifications.title, `${DAILY_SENT_PREFIX}%`));
    // Every admin while none are picked; never another agent.
    expect(bells.map((b) => b.user_id).sort()).toEqual([w.admin.id, boss.id].sort());
    expect(bells[0].title).toBe(`${DAILY_SENT_PREFIX} Amit Agent, 3 lines, Rs. 25,000`);

    // Sending again only saves the summary; nobody is told twice.
    expect(await submitDay(w.ctx, w.amit, { date: MON, summary: "Good day, edited" }, ist(MON, "19:00"))).toEqual({ late: false, first: false });
    expect(await w.ctx.db.$count(notifications, like(notifications.title, `${DAILY_SENT_PREFIX}%`))).toBe(2);

    // Neha sends Monday's after midnight: late. After 10:00 Tuesday it's locked.
    await addItem(w.ctx, w.neha, { date: MON, label: "Calls made", note: "12 calls" }, ist(MON, "23:00"));
    expect(await submitDay(w.ctx, w.neha, { date: MON }, ist(TUE, "00:30"))).toEqual({ late: true, first: true });
    await expect(addItem(w.ctx, w.neha, { date: MON, label: "Calls made" }, ist(TUE, "10:01"))).rejects.toBeInstanceOf(InvalidInputError);
    await expect(addItem(w.ctx, w.neha, { date: "2026-12-16", label: "Calls made" }, ist(TUE, "12:00"))).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("lets people mark leave, and reviewers mark it for others", async () => {
    await markLeave(w.ctx, ravi, { date: TUE, on: true }, ist(MON, "12:00"));
    await expect(markLeave(w.ctx, w.neha, { date: TUE, userId: ravi.id, on: false }, ist(MON, "12:00"))).rejects.toBeInstanceOf(AccessDeniedError);
    await markLeave(w.ctx, boss, { date: "2026-12-16", userId: ravi.id, on: true }, ist(MON, "12:00"));
    // A day already sent can't become leave.
    await expect(markLeave(w.ctx, w.amit, { date: MON, on: true }, ist(MON, "20:00"))).rejects.toBeInstanceOf(InvalidInputError);
  });
});

describe("daily updates for reviewers", () => {
  it("shows the team's day only to reviewers, and drafts only as not sent", async () => {
    await expect(teamDay(w.ctx, w.amit, MON, ist(TUE, "11:00"))).rejects.toBeInstanceOf(AccessDeniedError);
    const day = await teamDay(w.ctx, boss, MON, ist(TUE, "11:00"));
    const byName = new Map(day.rows.map((r) => [r.full_name, r]));
    expect(byName.get("Amit Agent")).toMatchObject({ state: "submitted" });
    expect(byName.get("Amit Agent")!.items).toHaveLength(3);
    expect(byName.get("Neha Agent")).toMatchObject({ state: "late" });
    expect(byName.get("Ravi Agent")).toMatchObject({ state: "missed", items: [] });
    // Missed first, so the board leads with who needs chasing.
    expect(day.rows[0].full_name).toBe("Ravi Agent");
  });

  it("limits reading to the picked reviewers once some are picked; the tech team always can", async () => {
    await expect(setReviewers(w.ctx, boss, [boss.id])).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(setReviewers(w.ctx, w.admin, [w.amit.id])).rejects.toBeInstanceOf(InvalidInputError);
    const other = await createUser(w.ctx, w.admin, { email: "omar@capitup.test", fullName: "Omar Admin", password: PASSWORD, role: "ADMIN" });
    await setReviewers(w.ctx, w.admin, [boss.id]);
    expect(await reviewerIds(w.ctx)).toEqual([boss.id]);
    expect(await canReviewDaily(w.ctx, boss)).toBe(true);
    expect(await canReviewDaily(w.ctx, other)).toBe(false);
    expect(await canReviewDaily(w.ctx, w.admin)).toBe(true);
    await expect(teamDay(w.ctx, other, MON)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(registerRows(w.ctx, other, MON, MON)).rejects.toBeInstanceOf(AccessDeniedError);
    await setReviewers(w.ctx, w.admin, []);
    expect(await canReviewDaily(w.ctx, other)).toBe(true);
  });

  it("builds a month grid and the Excel register rows", async () => {
    const grid = await teamMonth(w.ctx, boss, "2026-12", ist("2026-12-16", "12:00"));
    const amit = grid.rows.find((r) => r.full_name === "Amit Agent")!;
    expect(grid.days).toHaveLength(31);
    expect(amit.states[13]).toBe("submitted");
    expect(amit.states[19]).toBeNull(); // the 20th is still ahead
    const ravis = grid.rows.find((r) => r.full_name === "Ravi Agent")!;
    expect(ravis.states[14]).toBe("leave");

    const rows = await registerRows(w.ctx, boss, MON, MON);
    const amits = rows.filter((r) => r.employee === "Amit Agent");
    expect(amits).toHaveLength(3);
    expect(amits[0]).toMatchObject({ progress: "4 - Payment Link Sent", premium: 25000, label: "Payment link sent", status: "Sent on time" });
    expect(amits[0].remarks).toContain("Summary: Good day, edited");
    expect(rows.find((r) => r.employee === "Neha Agent")).toMatchObject({ status: "Sent late" });
    await expect(registerRows(w.ctx, boss, "2026-01-01", "2026-12-31")).rejects.toBeInstanceOf(InvalidInputError);
    // The download keeps the old register's 12 columns first, in order.
    expect(REGISTER_HEADER.slice(0, 3)).toEqual(["Log / Work Date", "Employee Name", "Client Name"]);
    expect(REGISTER_HEADER[11]).toBe("Next Follow-Up & Remarks");
    expect(dailyRegisterXlsx(rows).byteLength).toBeGreaterThan(1000);
  });

  it("gives My Day a one-glance status of today's own update", async () => {
    expect(await myDailyNudge(w.ctx, w.amit, ist(MON, "21:00"))).toEqual({ state: "submitted", lines: 3, working: true });
    expect(await myDailyNudge(w.ctx, ravi, ist(MON, "21:00"))).toEqual({ state: "pending", lines: 0, working: true });
    expect((await myDailyNudge(w.ctx, ravi, ist("2026-12-20", "12:00"))).working).toBe(false);
  });
});

describe("daily update reminders", () => {
  const WED = "2026-12-16";

  it("reminds agents who haven't sent, twice a working day, never on a day off", async () => {
    // Wednesday: Ravi is on leave; Amit and Neha haven't sent.
    expect(await remindDailyUpdates(w.ctx, "first", ist(WED, "17:00"))).toBe(2);
    expect(await remindDailyUpdates(w.ctx, "first", ist(WED, "17:05"))).toBe(0);
    await addItem(w.ctx, w.amit, { date: WED, label: "Calls made" }, ist(WED, "18:00"));
    await submitDay(w.ctx, w.amit, { date: WED }, ist(WED, "18:00"));
    expect(await remindDailyUpdates(w.ctx, "last", ist(WED, "20:30"))).toBe(1);
    const due = await w.ctx.db
      .select({ user_id: notifications.user_id })
      .from(notifications)
      .where(like(notifications.title, `${DAILY_DUE_PREFIX}%`));
    expect(due.every((d) => d.user_id === w.amit.id || d.user_id === w.neha.id)).toBe(true);

    expect(await remindDailyUpdates(w.ctx, "first", ist("2026-12-20", "17:00"))).toBe(0);
    await w.ctx.db.insert(businessHolidays).values({ date: "2026-12-25", name: "Christmas" });
    expect(await remindDailyUpdates(w.ctx, "first", ist("2026-12-25", "17:00"))).toBe(0);
  });

  it("tells the reviewers after midnight who missed, skipping leave", async () => {
    // All three admins, since the reviewer list was cleared again.
    expect(await reportMissedDailyUpdates(w.ctx, ist("2026-12-17", "00:05"))).toBe(3);
    const [missed] = await w.ctx.db
      .select()
      .from(notifications)
      .where(and(like(notifications.title, `${DAILY_MISSED_PREFIX}%`), eq(notifications.user_id, boss.id)));
    expect(missed.title).toBe(`${DAILY_MISSED_PREFIX} Neha Agent (16 Dec 2026)`);
    // Monday the 21st after Sunday the 20th: nothing for the day off.
    expect(await reportMissedDailyUpdates(w.ctx, ist("2026-12-21", "00:05"))).toBe(0);
  });

  it("skips agents who are disabled", async () => {
    await w.ctx.db.update(profiles).set({ is_active: false }).where(eq(profiles.id, ravi.id));
    expect(await remindDailyUpdates(w.ctx, "first", ist("2026-12-18", "17:00"))).toBe(2);
  });
});

describe("daily updates on WhatsApp", () => {
  it("sends the reminder and the missed list with a link (in office hours), but not the 'sent' note", async () => {
    await setWhatsApp(w.ctx, w.admin, w.neha.id, "98765 43211", true);
    await setWhatsApp(w.ctx, w.admin, boss.id, "98765 43212", true);
    const now = new Date();
    const today = todayInBusinessTz(now);
    // Fresh bell items, the way the jobs make them.
    await w.ctx.db.insert(notifications).values([
      { user_id: w.neha.id, kind: "other", title: `${DAILY_DUE_PREFIX} send today's update by midnight`, body: "Open Daily update.", created_at: now.toISOString() },
      { user_id: boss.id, kind: "other", title: `${DAILY_MISSED_PREFIX} Neha Agent (${today})`, body: "Not sent by midnight.", created_at: now.toISOString() },
      { user_id: boss.id, kind: "other", title: `${DAILY_SENT_PREFIX} Amit Agent, 1 line`, body: "Calls", created_at: now.toISOString() },
    ]);
    const sent: WhatsAppAlert[] = [];
    await sendWhatsAppAlerts(
      w.ctx,
      async (a) => {
        sent.push(a);
        return { ok: true as const, id: `wamid.daily.${sent.length}` };
      },
      now,
      "https://lms.example.com",
    );
    const daily = sent.filter((a) => a.title.startsWith("Daily update"));
    // (Earlier tests' bell items, dated ahead, go out too; what matters is which kinds.)
    expect(new Set(daily.map((a) => a.title.split(":")[0]))).toEqual(new Set(["Daily update due", "Daily updates missed"]));
    expect(daily.find((a) => a.title.startsWith(DAILY_DUE_PREFIX))!.body).toContain("Open: https://lms.example.com/daily");
    expect(daily.find((a) => a.title.startsWith(DAILY_MISSED_PREFIX))!.body).toContain("Open: https://lms.example.com/admin/daily-updates");
  });
});
