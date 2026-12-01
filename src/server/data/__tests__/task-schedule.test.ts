import { vi } from "vitest";
vi.mock("server-only", () => ({}));

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";

import { describeRepeat, firstRepeatDue, nextRepeatDue } from "@/lib/work-tasks";
import { notifications, workTasks } from "../../db/schema";
import type { WhatsAppAlert } from "../../whatsapp/client";
import { deliverScheduledTaskReminders } from "../task-reminders";
import { sendWhatsAppAlerts, setWhatsApp } from "../whatsapp";
import { createWorkTask, getTaskThread, listTasks, setWorkTaskStatus, updateWorkTask } from "../work-tasks";
import { testWorld } from "./helpers";

// Repeats like a phone alarm (day dots, one weekday, a day of the month) and
// a separate scheduled reminder with its own WhatsApp text.

describe("repeat rules", () => {
  // 2030-01-07 is a Monday. 12:30 UTC is 18:00 IST.
  const now = new Date("2030-01-01T00:00:00Z");
  it("moves a daily task to the next picked day", () => {
    const monWedFri = { days: [1, 3, 5] };
    expect(nextRepeatDue("2030-01-07T12:30:00.000Z", "daily", now, monWedFri)).toBe("2030-01-09T12:30:00.000Z");
    expect(nextRepeatDue("2030-01-11T12:30:00.000Z", "daily", now, monWedFri)).toBe("2030-01-14T12:30:00.000Z");
    // Mon to Sat skips Sunday.
    expect(nextRepeatDue("2030-01-12T12:30:00.000Z", "daily", now, { days: [1, 2, 3, 4, 5, 6] })).toBe("2030-01-14T12:30:00.000Z");
  });

  it("keeps the picked day of the month after a short month", () => {
    const rule = { monthDay: 31 };
    const feb = nextRepeatDue("2030-01-31T12:30:00.000Z", "monthly", now, rule);
    expect(feb).toBe("2030-02-28T12:30:00.000Z");
    expect(nextRepeatDue(feb, "monthly", now, rule)).toBe("2030-03-31T12:30:00.000Z");
    expect(nextRepeatDue("2030-01-05T12:30:00.000Z", "monthly", now, { monthDay: 5 })).toBe("2030-02-05T12:30:00.000Z");
  });

  it("finds the first due time from today and says it in words", () => {
    const mondayMorning = new Date("2030-01-07T03:30:00Z"); // 09:00 IST
    expect(firstRepeatDue({ repeat: "weekly", days: [2], monthDay: null }, "18:00", mondayMorning)).toBe("2030-01-08T12:30:00.000Z");
    // Today still counts while the time is ahead.
    expect(firstRepeatDue({ repeat: "daily", days: [1], monthDay: null }, "12:00", mondayMorning)).toBe("2030-01-07T06:30:00.000Z");
    expect(firstRepeatDue({ repeat: "monthly", days: [], monthDay: 3 }, "10:00", mondayMorning)).toBe("2030-02-03T04:30:00.000Z");
    expect(describeRepeat({ repeat: "daily", days: [1, 3, 5], monthDay: null })).toBe("Every Mon, Wed, Fri");
    expect(describeRepeat({ repeat: "daily", days: [], monthDay: null })).toBe("Every day");
    expect(describeRepeat({ repeat: "weekly", days: [2], monthDay: null })).toBe("Every Tuesday");
    expect(describeRepeat({ repeat: "monthly", days: [], monthDay: 22 })).toBe("Every month on the 22nd");
  });
});

describe("repeating tasks and scheduled reminders", () => {
  let w: Awaited<ReturnType<typeof testWorld>>;
  beforeAll(async () => {
    w = await testWorld();
  });
  afterAll(() => w.dispose());

  it("refuses a weekly task on two days and a 32nd of the month", async () => {
    const due_at = "2031-01-07T12:30:00.000Z";
    await expect(createWorkTask(w.ctx, w.amit, { title: "Two days", repeat: "weekly", repeat_days: "1,3", due_at })).rejects.toThrow(
      /one day/,
    );
    await expect(createWorkTask(w.ctx, w.amit, { title: "Bad day", repeat: "monthly", repeat_month_day: 32, due_at })).rejects.toThrow(
      /1 to 31/,
    );
    await expect(createWorkTask(w.ctx, w.amit, { title: "Long note", remind_at: due_at, remind_message: "x".repeat(501) })).rejects.toThrow(
      /500/,
    );
  });

  it("creates the next one on the next picked day, with the reminder the same gap before", async () => {
    // Due Monday 18:00 IST, repeating Mon/Wed/Fri, reminder at 12:00 IST the same day.
    const task = await createWorkTask(w.ctx, w.amit, {
      title: "Call the GMC desk",
      assignee_id: w.neha.id,
      due_at: "2031-01-06T12:30:00.000Z",
      repeat: "daily",
      repeat_days: "1,3,5",
      remind_at: "2031-01-06T06:30:00.000Z",
      remind_message: "Ring Rajesh before lunch",
    });
    expect(task).toMatchObject({ repeat_days: "1,3,5", remind_message: "Ring Rajesh before lunch" });
    await setWorkTaskStatus(w.ctx, w.neha, task.id, "done");
    const next = (await listTasks(w.ctx, w.neha)).find((t) => t.title === "Call the GMC desk" && t.id !== task.id)!;
    expect(next).toMatchObject({ due_at: "2031-01-08T12:30:00.000Z", remind_at: "2031-01-08T06:30:00.000Z", repeat_days: "1,3,5" });
    const thread = await getTaskThread(w.ctx, w.neha, next.id);
    expect(thread?.messages[0].body).toBe("Repeats every Mon, Wed, Fri. Created when the previous one was done.");
  });

  it("sends a scheduled reminder once, with its own text, to the bell and WhatsApp", async () => {
    await setWhatsApp(w.ctx, w.admin, w.neha.id, "98765 11111", true);
    const at = new Date();
    const task = await createWorkTask(w.ctx, w.amit, {
      title: "Send the GPA renewal quote",
      assignee_id: w.neha.id,
      due_at: new Date(at.getTime() + 6 * 3_600_000).toISOString(),
      remind_at: new Date(at.getTime() + 60_000).toISOString(),
      remind_message: "Quote is due tonight, check the insurer's reply",
    });
    // A reminder can't be set in the past.
    await expect(updateWorkTask(w.ctx, w.amit, task.id, { remind_at: new Date(at.getTime() - 3_600_000).toISOString() })).rejects.toThrow(
      /hasn't passed/,
    );
    const later = new Date(at.getTime() + 2 * 60_000);
    // The new-task alert goes first, out of the way.
    const sent: WhatsAppAlert[] = [];
    const send = async (a: WhatsAppAlert) => {
      sent.push(a);
      return { ok: true as const, id: `wamid.${sent.length}` };
    };
    await sendWhatsAppAlerts(w.ctx, send, at);
    sent.length = 0;

    expect(await deliverScheduledTaskReminders(w.ctx, later)).toBe(1);
    expect(await deliverScheduledTaskReminders(w.ctx, later)).toBe(0);
    const bell = await w.ctx.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.user_id, w.neha.id), eq(notifications.task_id, task.id)));
    const reminder = bell.find((n) => n.title.startsWith("Reminder:"))!;
    expect(reminder.title).toBe("Reminder: Send the GPA renewal quote");
    expect(reminder.body).toMatch(/^Quote is due tonight, check the insurer's reply · P2 · due /);

    expect(await sendWhatsAppAlerts(w.ctx, send, later)).toBe(1);
    expect(sent[0]).toMatchObject({ to: "919876511111", taskId: task.id, title: "Reminder: Send the GPA renewal quote" });

    // The line in the chat is history, not conversation.
    const thread = await getTaskThread(w.ctx, w.neha, task.id);
    expect(thread?.messages.find((m) => m.body.startsWith("Reminder sent"))?.kind).toBe("system");

    // A new reminder time sends again; a done task gets nothing.
    await updateWorkTask(w.ctx, w.amit, task.id, { remind_at: new Date(at.getTime() + 90_000).toISOString() });
    expect(await deliverScheduledTaskReminders(w.ctx, later)).toBe(1);
    await updateWorkTask(w.ctx, w.amit, task.id, { remind_at: new Date(at.getTime() + 100_000).toISOString() });
    await setWorkTaskStatus(w.ctx, w.neha, task.id, "done");
    expect(await deliverScheduledTaskReminders(w.ctx, later)).toBe(0);
    const row = await w.ctx.db.query.workTasks.findFirst({ where: eq(workTasks.id, task.id) });
    expect(row?.remind_sent_for).toBe(row?.remind_at);
  });
});
