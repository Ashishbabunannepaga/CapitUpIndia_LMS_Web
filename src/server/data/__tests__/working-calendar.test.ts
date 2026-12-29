import { vi } from "vitest";
vi.mock("server-only", () => ({}));

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";

import {
  DEFAULT_WORKING_CALENDAR,
  describeWorkingCalendar,
  isWorkingDate,
  isWorkingTime,
  lastClosing,
  nextOpening,
  parseWorkingCalendar,
} from "@/lib/working-calendar";

import { auditLogs, notifications } from "../../db/schema";
import type { WhatsAppAlert } from "../../whatsapp/client";
import { createLead } from "../leads";
import { saveHoliday } from "../task-rules";
import { sendWhatsAppAlerts, setWhatsApp } from "../whatsapp";
import { publicWorkingCalendar, readWorkingCalendar, saveWorkingCalendar } from "../working-calendar";
import { createWorkTask } from "../work-tasks";
import { testWorld } from "./helpers";

/** An India-time moment as a Date. */
const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);
const none = new Set<string>();
const cal = DEFAULT_WORKING_CALENDAR;

describe("working calendar rules", () => {
  it("is Monday to Friday, 09:30-18:30 India time, by default", () => {
    expect(describeWorkingCalendar(cal)).toBe("Mon-Fri, 09:30-18:30 IST");
    expect(isWorkingTime(ist("2027-03-05", "09:30"), cal, none)).toBe(true); // Friday opening
    expect(isWorkingTime(ist("2027-03-05", "18:29"), cal, none)).toBe(true);
    expect(isWorkingTime(ist("2027-03-05", "18:30"), cal, none)).toBe(false); // closed at 18:30
    expect(isWorkingTime(ist("2027-03-05", "09:29"), cal, none)).toBe(false);
    expect(isWorkingTime(ist("2027-03-06", "11:00"), cal, none)).toBe(false); // Saturday
    expect(isWorkingTime(ist("2027-03-07", "11:00"), cal, none)).toBe(false); // Sunday
  });

  it("treats holidays as days off", () => {
    const holidays = new Set(["2027-03-08"]);
    expect(isWorkingDate("2027-03-08", cal, holidays)).toBe(false);
    expect(isWorkingTime(ist("2027-03-08", "11:00"), cal, holidays)).toBe(false);
    // Over a Saturday, Sunday and a Monday holiday: next opening is Tuesday, last close was Friday.
    expect(nextOpening(ist("2027-03-06", "11:00"), cal, holidays)).toBe(ist("2027-03-09", "09:30").toISOString());
    expect(lastClosing(ist("2027-03-09", "09:30"), cal, holidays)).toBe(ist("2027-03-05", "18:30").toISOString());
    // Weekday evening: last close was that day's.
    expect(lastClosing(ist("2027-03-09", "20:00"), cal, holidays)).toBe(ist("2027-03-09", "18:30").toISOString());
    expect(nextOpening(ist("2027-03-09", "07:00"), cal, holidays)).toBe(ist("2027-03-09", "09:30").toISOString());
  });

  it("falls back to the default for a missing or broken stored value", () => {
    expect(parseWorkingCalendar(null)).toEqual(cal);
    expect(parseWorkingCalendar({ days: [], start: "09:30", end: "18:30" })).toEqual(cal);
    expect(parseWorkingCalendar({ days: [1], start: "19:00", end: "18:30" })).toEqual(cal);
    expect(parseWorkingCalendar({ days: [6, 1, 1], start: "10:00", end: "24:00" })).toEqual({
      days: [1, 6],
      start: "10:00",
      end: "24:00",
      timezone: "Asia/Kolkata",
    });
  });
});

describe("working calendar settings", () => {
  let w: Awaited<ReturnType<typeof testWorld>>;
  beforeAll(async () => {
    w = await testWorld();
  });
  afterAll(() => w.dispose());

  it("only the tech team changes it, with sane values, and the change is audited", async () => {
    await expect(saveWorkingCalendar(w.ctx, w.amit, { days: [1], start: "09:00", end: "17:00" })).rejects.toThrow();
    await expect(saveWorkingCalendar(w.ctx, w.admin, { days: [], start: "09:00", end: "17:00" })).rejects.toThrow(/working day/);
    await expect(saveWorkingCalendar(w.ctx, w.admin, { days: [1], start: "18:00", end: "09:00" })).rejects.toThrow(/end after/);
    await saveWorkingCalendar(w.ctx, w.admin, { days: [5, 1, 2, 3, 4], start: "09:30", end: "18:30" });
    expect(await readWorkingCalendar(w.ctx)).toEqual(cal);
    const audit = await w.ctx.db.select().from(auditLogs).where(and(eq(auditLogs.table_name, "app_settings"), eq(auditLogs.record_id, "working_calendar")));
    expect(audit).toHaveLength(1);
  });

  it("shares days, hours and upcoming holidays for other apps", async () => {
    await saveHoliday(w.ctx, w.admin, "2027-03-08", "Holi");
    await saveHoliday(w.ctx, w.admin, "2020-01-01", "Long ago");
    const shared = await publicWorkingCalendar(w.ctx, ist("2027-03-01", "10:00"));
    expect(shared).toMatchObject({ days: [1, 2, 3, 4, 5], start: "09:30", end: "18:30", timezone: "Asia/Kolkata" });
    expect(shared.holidays.map((h) => h.date)).toContain("2027-03-08");
    expect(shared.holidays.map((h) => h.date)).not.toContain("2020-01-01");
  });
});

describe("WhatsApp working-calendar gate", () => {
  let w: Awaited<ReturnType<typeof testWorld>>;
  let task: number;
  let soonLead: number;
  let laterLead: number;
  const sent: WhatsAppAlert[] = [];
  const send = async (a: WhatsAppAlert) => {
    sent.push(a);
    return { ok: true as const, id: `wamid.gate.${sent.length}` };
  };
  const run = async (at: Date) => {
    sent.length = 0;
    await sendWhatsAppAlerts(w.ctx, send, at, "https://lms.example");
    return sent.map((a) => a.title).sort();
  };
  const bell = async (title: string, at: Date, ids: { task?: boolean; lead?: number } = {}) => {
    await w.ctx.db.insert(notifications).values({
      user_id: w.neha.id,
      kind: "other",
      title,
      body: "details",
      task_id: ids.task ? task : null,
      lead_id: ids.lead ?? null,
      created_at: at.toISOString(),
    });
  };

  beforeAll(async () => {
    w = await testWorld();
    await saveWorkingCalendar(w.ctx, w.admin, { days: [1, 2, 3, 4, 5], start: "09:30", end: "18:30" });
    await saveHoliday(w.ctx, w.admin, "2027-03-08", "Holi"); // a Monday
    await setWhatsApp(w.ctx, w.admin, w.neha.id, "98765 43299", true);
    task = (await createWorkTask(w.ctx, w.admin, { title: "Saturday task", assignee_id: w.neha.id })).id;
    soonLead = await createLead(w.ctx, w.admin, { client_name: "Soon Renewal Ltd", renewal_date: "2027-03-07", assigned_agent_id: w.neha.id });
    laterLead = await createLead(w.ctx, w.admin, { client_name: "Later Renewal Ltd", renewal_date: "2027-04-20", assigned_agent_id: w.neha.id });
  });
  afterAll(() => w.dispose());

  it("holds everything raised on a Saturday except a renewal due within 24 hours, then sends it the next working morning", async () => {
    const saturday = ist("2027-03-06", "11:00");
    await bell("New task from Asha Admin: Saturday task", saturday, { task: true });
    await bell("Renewal step: Soon Renewal Ltd T-1", saturday, { lead: soonLead });
    await bell("Renewal step: Later Renewal Ltd T-45", saturday, { lead: laterLead });
    await bell("Policy pending: Later Renewal Ltd, closed 7 days ago", saturday, { lead: laterLead });
    await bell("Daily update due: send today's update by midnight", saturday);
    await bell("Daily updates missed: Amit Agent (05 Mar 2027)", ist("2027-03-06", "00:05"));

    // Saturday: only the urgent renewal goes out.
    expect(await run(saturday)).toEqual(["Renewal step: Soon Renewal Ltd T-1"]);
    // Sunday, and the Monday holiday: nothing.
    expect(await run(ist("2027-03-07", "12:00"))).toEqual([]);
    expect(await run(ist("2027-03-08", "10:00"))).toEqual([]);
    // Tuesday 09:30: the held ones go out. Saturday's "send today's update" is stale, so it stays in the bell.
    expect(await run(ist("2027-03-09", "09:30"))).toEqual([
      "Daily updates missed: Amit Agent (05 Mar 2027)",
      "New task from Asha Admin: Saturday task",
      "Policy pending: Later Renewal Ltd, closed 7 days ago",
      "Renewal step: Later Renewal Ltd T-45",
    ]);
    expect(await run(ist("2027-03-09", "09:31"))).toEqual([]);
  });

  it("holds weekday after-hours messages until the next morning, and sends in-hours ones straight away", async () => {
    await bell("Daily update due: send today's update by midnight", ist("2027-03-09", "17:00"));
    expect(await run(ist("2027-03-09", "17:00"))).toEqual(["Daily update due: send today's update by midnight"]);
    expect(sent[0].body).toContain("https://lms.example/daily");

    await bell("Task handed to you by Asha Admin: Saturday task", ist("2027-03-09", "19:00"), { task: true });
    await bell("Daily update due: last call, send it before midnight", ist("2027-03-09", "20:30"));
    expect(await run(ist("2027-03-09", "19:00"))).toEqual([]);
    expect(await run(ist("2027-03-09", "20:30"))).toEqual([]);
    expect(await run(ist("2027-03-10", "07:00"))).toEqual([]);
    // Wednesday opening: the hand-over goes; last night's "last call" doesn't.
    expect(await run(ist("2027-03-10", "09:35"))).toEqual(["Task handed to you by Asha Admin: Saturday task"]);
  });

  it("still sends a policy-pending reminder with the lead's link in office hours", async () => {
    await bell("Policy pending: Soon Renewal Ltd, closed 8 days ago", ist("2027-03-10", "13:00"), { lead: soonLead });
    expect(await run(ist("2027-03-10", "13:01"))).toEqual(["Policy pending: Soon Renewal Ltd, closed 8 days ago"]);
    expect(sent[0].body).toContain(`https://lms.example/leads/${soonLead}`);
  });

  it("an urgent renewal step still goes out late on a Saturday night", async () => {
    await bell("Renewal step: Soon Renewal Ltd T-0", ist("2027-03-06", "23:00"), { lead: soonLead });
    expect(await run(ist("2027-03-06", "23:00"))).toEqual(["Renewal step: Soon Renewal Ltd T-0"]);
  });
});
