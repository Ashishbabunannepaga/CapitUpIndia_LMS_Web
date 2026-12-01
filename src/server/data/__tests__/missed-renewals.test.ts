import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { and, eq } from "drizzle-orm";

import { addDays, addYears, todayInBusinessTz } from "@/lib/dates";
import { events, leads } from "../../db/schema";
import { createLead, rollMissedRenewals } from "../leads";
import { testWorld } from "./helpers";

// Ash (2026-12-01): last year's lost or missed renewals must show on next
// year's calendar by themselves, not after someone moves them by hand.

let w: Awaited<ReturnType<typeof testWorld>>;
const today = todayInBusinessTz();

beforeAll(async () => {
  w = await testWorld();
});
afterAll(async () => {
  await w?.dispose();
});

const lead = async (id: number) => (await w.ctx.db.query.leads.findFirst({ where: eq(leads.id, id) }))!;
const kept = (id: number, date: string) =>
  w.ctx.db.query.events.findFirst({ where: and(eq(events.lead_id, id), eq(events.milestone, `DONE ${date}`)) });

describe("missed and lost renewals roll to next year", () => {
  it("moves a Closed Lost renewal as soon as its date passes, and keeps the old date on the calendar", async () => {
    const past = addDays(today, -3);
    const id = await createLead(w.ctx, w.amit, { client_name: "Lost Last Year Ltd", type: "Renewal", renewal_date: past, status: "Closed Lost", lost_reason: "Price" });
    expect(await rollMissedRenewals(w.ctx, today)).toBeGreaterThanOrEqual(1);
    expect((await lead(id)).renewal_date).toBe(addYears(past, 1));
    expect((await kept(id, past))?.title).toMatch(/^Closed Lost: Lost Last Year Ltd/);
    // The new date has its own countdown.
    const due = await w.ctx.db.query.events.findFirst({ where: and(eq(events.lead_id, id), eq(events.milestone, "DUE")) });
    expect(due?.event_timestamp.slice(0, 7)).toBe(addYears(past, 1).slice(0, 7));
  });

  it("gives an open lead a month as overdue before moving it as a missed renewal", async () => {
    const recent = addDays(today, -10);
    const old = addDays(today, -45);
    const fresh = await createLead(w.ctx, w.amit, { client_name: "Still Chasing Co", type: "Renewal", renewal_date: recent, status: "Follow-up" });
    const missed = await createLead(w.ctx, w.amit, { client_name: "Missed It Co", type: "Renewal", renewal_date: old, status: "Quoted" });
    await rollMissedRenewals(w.ctx, today);
    expect((await lead(fresh)).renewal_date).toBe(recent);
    const after = await lead(missed);
    expect([after.renewal_date, after.status]).toEqual([addYears(old, 1), "Quoted"]);
    expect((await kept(missed, old))?.title).toMatch(/^Missed renewal: Missed It Co/);
  });

  it("leaves clients and leads awaiting a policy overdue", async () => {
    const past = addDays(today, -60);
    const awaiting = await createLead(w.ctx, w.admin, { client_name: "Awaiting Co", type: "Renewal", renewal_date: past, status: "Closed Awaiting Policy" });
    const won = await createLead(w.ctx, w.admin, { client_name: "Won Co", type: "Renewal", renewal_date: past, status: "Closed Won" });
    await rollMissedRenewals(w.ctx, today);
    expect((await lead(awaiting)).renewal_date).toBe(past);
    expect((await lead(won)).renewal_date).toBe(past);
    // Nothing left to move.
    expect(await rollMissedRenewals(w.ctx, today)).toBe(0);
  });
});
