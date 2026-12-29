import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

vi.mock("server-only", () => ({}));

import { notifications, workTasks } from "../../db/schema";
import { AccessDeniedError, InvalidInputError } from "../errors";
import { decideRequest, deskView, getDesk, myRequests, rankRequest, saveDesk, submitRequest } from "../requests";
import { createUser } from "../users";
import { listTasks } from "../work-tasks";
import { PASSWORD, testWorld } from "./helpers";

let w: Awaited<ReturnType<typeof testWorld>>;
let boss: Awaited<ReturnType<typeof createUser>>;

beforeAll(async () => {
  w = await testWorld();
  boss = await createUser(w.ctx, w.admin, { email: "boss@capitup.test", fullName: "Bina Boss", password: PASSWORD, role: "ADMIN" });
});
afterAll(async () => {
  await w.dispose();
});

const order = async () => (await deskView(w.ctx, w.admin)).queue.map((q) => q.title);

describe("requests desk", () => {
  it("needs an admin to set it up before anyone can ask", async () => {
    expect(await getDesk(w.ctx)).toBeNull();
    await expect(submitRequest(w.ctx, w.amit, { title: "Too early", urgency: "blocked", impact: "me" })).rejects.toBeInstanceOf(InvalidInputError);
    await expect(saveDesk(w.ctx, w.amit, { owner_id: w.admin.id })).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(saveDesk(w.ctx, w.admin, { owner_id: w.admin.id, approver_id: w.admin.id })).rejects.toBeInstanceOf(InvalidInputError);
    const desk = await saveDesk(w.ctx, w.admin, { owner_id: w.admin.id, approver_id: boss.id });
    expect(desk).toMatchObject({ owner: { id: w.admin.id }, approver: { id: boss.id } });
  });

  it("turns a request into a task for the owner, waiting for the approver", async () => {
    const r = await submitRequest(w.ctx, w.amit, { title: "Renewal report won't download", category: "bug", urgency: "blocked", impact: "clients" });
    expect(r).toMatchObject({ decision: "pending", position: 1, score: 80 });
    const task = await w.ctx.db.query.workTasks.findFirst({ where: eq(workTasks.id, r.id) });
    expect(task).toMatchObject({ assignee_id: w.admin.id, created_by: w.amit.id, kind: "assigned", raised: true, priority: "P1" });
    // The owner sees it in the Task Grid as usual.
    expect((await listTasks(w.ctx, w.admin, { view: "mine" })).map((t) => t.id)).toContain(r.id);
  });

  it("shows the queue only to the owner and the approver, and a requester only their own", async () => {
    await submitRequest(w.ctx, w.neha, { title: "New export for Neha", category: "report", urgency: "whenever", impact: "me" });
    await expect(deskView(w.ctx, w.amit)).rejects.toBeInstanceOf(AccessDeniedError);
    expect((await deskView(w.ctx, boss)).queue).toHaveLength(2);
    const amits = await myRequests(w.ctx, w.amit);
    expect(amits.map((m) => m.title)).toEqual(["Renewal report won't download"]);
    expect(amits[0].position).toBe(1);
  });

  it("lets only the approver decide, and needs a reason to decline", async () => {
    const [first, second] = (await deskView(w.ctx, boss)).queue;
    await expect(decideRequest(w.ctx, w.admin, first.task_id, "approved")).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(decideRequest(w.ctx, boss, second.task_id, "declined", " ")).rejects.toBeInstanceOf(InvalidInputError);
    await decideRequest(w.ctx, boss, second.task_id, "declined", "Use the monthly report instead");
    const closed = (await deskView(w.ctx, boss)).closed;
    expect(closed.map((c) => c.task_id)).toContain(second.task_id);
    const task = await w.ctx.db.query.workTasks.findFirst({ where: eq(workTasks.id, second.task_id) });
    expect(task?.status).toBe("done");
    const bell = await w.ctx.db
      .select({ title: notifications.title })
      .from(notifications)
      .where(and(eq(notifications.user_id, w.neha.id), eq(notifications.task_id, second.task_id)));
    expect(bell.map((b) => b.title)).toContain("Your request was declined: New export for Neha");
    await decideRequest(w.ctx, boss, first.task_id, "approved");
  });

  it("puts the approver's order ahead of the score, and his own ideas go in approved", async () => {
    const idea = await submitRequest(w.ctx, boss, { title: "Idea: WhatsApp renewal reminders", source: "idea" });
    expect(idea.decision).toBe("approved");
    await expect(submitRequest(w.ctx, w.amit, { title: "Not an idea", source: "idea" })).rejects.toBeInstanceOf(AccessDeniedError);
    // The blocked client bug scores higher, so it leads...
    expect(await order()).toEqual(["Renewal report won't download", "Idea: WhatsApp renewal reminders"]);
    // ...until the approver moves the idea to the top.
    await rankRequest(w.ctx, boss, idea.id, "top");
    expect(await order()).toEqual(["Idea: WhatsApp renewal reminders", "Renewal report won't download"]);
    await expect(rankRequest(w.ctx, w.admin, idea.id, "down")).rejects.toBeInstanceOf(AccessDeniedError);
    await rankRequest(w.ctx, boss, idea.id, "clear");
    expect(await order()).toEqual(["Renewal report won't download", "Idea: WhatsApp renewal reminders"]);
  });

  it("keeps ranks 1..n when moving up and down, and only for approved requests", async () => {
    const a = await submitRequest(w.ctx, boss, { title: "A", urgency: "whenever", impact: "me" });
    const b = await submitRequest(w.ctx, boss, { title: "B", urgency: "whenever", impact: "me" });
    await rankRequest(w.ctx, boss, a.id, "up");
    await rankRequest(w.ctx, boss, b.id, "up");
    let ranked = (await deskView(w.ctx, boss)).queue.filter((q) => q.boss_rank != null).map((q) => [q.title, q.boss_rank]);
    expect(ranked).toEqual([
      ["A", 1],
      ["B", 2],
    ]);
    await rankRequest(w.ctx, boss, b.id, "up");
    await rankRequest(w.ctx, boss, b.id, "down");
    await rankRequest(w.ctx, boss, b.id, "down");
    ranked = (await deskView(w.ctx, boss)).queue.filter((q) => q.boss_rank != null).map((q) => [q.title, q.boss_rank]);
    expect(ranked).toEqual([
      ["A", 1],
      ["B", 2],
    ]);
    const pending = await submitRequest(w.ctx, w.neha, { title: "Pending one", urgency: "whenever", impact: "me" });
    await expect(rankRequest(w.ctx, boss, pending.id, "top")).rejects.toBeInstanceOf(InvalidInputError);
    await decideRequest(w.ctx, boss, a.id, "on_hold");
    expect((await deskView(w.ctx, boss)).queue.find((q) => q.title === "A")?.boss_rank).toBeNull();
  });

  it("approves everything as it comes in when no one approves", async () => {
    await saveDesk(w.ctx, w.admin, { owner_id: w.admin.id, approver_id: null });
    const r = await submitRequest(w.ctx, w.amit, { title: "Straight in", urgency: "this_week", impact: "team" });
    expect(r.decision).toBe("approved");
    // The owner now decides and orders.
    await rankRequest(w.ctx, w.admin, r.id, "top");
    expect((await deskView(w.ctx, w.admin)).decides).toBe(true);
  });
});
