import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";

vi.mock("server-only", () => ({}));

import { calendarHref, gridDays, parseCalendarView, shiftMonth } from "@/lib/calendar-view";
import { addDays, startOfBusinessDay, todayInBusinessTz } from "@/lib/dates";
import { navForRole, UNASSIGNED_LEADS_HREF } from "@/lib/navigation";
import { forgetFilterHeaders, keepableQuery, rememberedParams, rememberedQuery } from "@/lib/remembered-filters";

import { leads, notifications } from "../../db/schema";
import { AccessDeniedError, InvalidInputError } from "../errors";
import { listCalendarEvents } from "../events";
import { createLead, distributeLeads, getLeadPage } from "../leads";
import { shellSummary } from "../shell";
import { createUser, setActive } from "../users";
import { testWorld } from "./helpers";

// The admins' unassigned queue: unassigned renewals on the calendar, the
// sidebar count, sharing leads out evenly, and remembered filters.

let w: Awaited<ReturnType<typeof testWorld>>;
const today = todayInBusinessTz();

beforeAll(async () => {
  w = await testWorld();
}, 60_000);

afterAll(async () => {
  await w?.dispose();
});

describe("unassigned renewals on the calendar", () => {
  it("shows an unassigned lead's renewal to admins, with no agent, and not to agents", async () => {
    const due = addDays(today, 5);
    const id = await createLead(w.ctx, w.admin, { client_name: "Nobody Owns Pvt Ltd", renewal_date: due, assigned_agent_id: null });
    const range = { from: startOfBusinessDay(addDays(today, -1)), to: startOfBusinessDay(addDays(today, 10)) };

    const adminView = (await listCalendarEvents(w.ctx, w.admin, range)).filter((e) => e.lead_id === id);
    expect(adminView).toHaveLength(1);
    expect(adminView[0]).toMatchObject({ assigned_agent_id: null, is_system_generated: true, lead_name: "Nobody Owns Pvt Ltd" });

    expect((await listCalendarEvents(w.ctx, w.amit, range)).some((e) => e.lead_id === id)).toBe(false);
  });

  it("loads any month the URL asks for, a year ahead included", async () => {
    const month = shiftMonth(today.slice(0, 7), 12);
    const due = `${month}-15`;
    const id = await createLead(w.ctx, w.admin, { client_name: "Far Ahead Ltd", renewal_date: due, assigned_agent_id: null });
    const grid = gridDays(month);
    const range = { from: startOfBusinessDay(grid[0]), to: startOfBusinessDay(addDays(grid[41], 1)) };
    expect((await listCalendarEvents(w.ctx, w.admin, range)).some((e) => e.lead_id === id)).toBe(true);
  });
});

describe("calendar view in the URL", () => {
  it("reads the month and chip, ignoring junk and the admin-only chip for agents", () => {
    expect(parseCalendarView({ month: "2027-01", show: "unassigned" }, "2026-12-10", { admin: true })).toEqual({
      month: "2027-01",
      show: "unassigned",
    });
    expect(parseCalendarView({ month: "2027-01", show: "unassigned" }, "2026-12-10", { admin: false })).toEqual({
      month: "2027-01",
      show: "all",
    });
    expect(parseCalendarView({ month: "2027-13", show: "nope" }, "2026-12-10", { admin: true })).toEqual({
      month: "2026-12",
      show: "all",
    });
    expect(parseCalendarView({ month: "1999-01" }, "2026-12-10", { admin: true }).month).toBe("2026-12");
    expect(calendarHref({ month: "2026-12", show: "all" }, "2026-12-10")).toBe("/calendar");
    expect(calendarHref({ month: "2027-02", show: "gmc_renewal" }, "2026-12-10")).toBe("/calendar?month=2027-02&show=gmc_renewal");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(gridDays("2026-12")[0]).toBe("2026-11-30");
  });
});

describe("remembered filters", () => {
  it("reads a screen's query from the Cookie header and drops oversized ones", () => {
    const cookie = `other=1; lms_f_leads=${encodeURIComponent("agent=unassigned&sort=renewal_asc&page=2")}; lms_f_calendar=month%3D2027-01`;
    expect(rememberedQuery(cookie, "leads")).toBe("agent=unassigned&sort=renewal_asc&page=2");
    expect(rememberedParams(cookie, "leads")).toEqual({ agent: "unassigned", sort: "renewal_asc", page: "2" });
    expect(rememberedQuery(cookie, "calendar")).toBe("month=2027-01");
    expect(rememberedQuery("lms_f_leads=%E0%A4%A", "leads")).toBe("");
    expect(rememberedQuery(null, "leads")).toBe("");
    expect(keepableQuery("?q=x")).toBe("q=x");
    expect(keepableQuery("q=".padEnd(1001, "x"))).toBe("");
  });

  it("forgets every screen at sign-out", () => {
    expect(forgetFilterHeaders(true)).toEqual([
      "lms_f_leads=; Path=/; Max-Age=0; SameSite=Lax; Secure",
      "lms_f_calendar=; Path=/; Max-Age=0; SameSite=Lax; Secure",
    ]);
  });
});

describe("sidebar Unassigned queue", () => {
  it("shows admins and the tech team the Unassigned link with its count, agents neither", async () => {
    const workspace = (access: "AGENT" | "ADMIN" | "TECH") => navForRole(access)[0].items.map((i) => i.href);
    expect(workspace("ADMIN")).toContain(UNASSIGNED_LEADS_HREF);
    expect(workspace("TECH")).toContain(UNASSIGNED_LEADS_HREF);
    expect(workspace("AGENT")).not.toContain(UNASSIGNED_LEADS_HREF);

    const unassigned = await w.ctx.db.select({ id: leads.id }).from(leads).where(eq(leads.client_name, "Nobody Owns Pvt Ltd"));
    expect(unassigned).toHaveLength(1);
    const summary = await shellSummary(w.ctx, w.admin);
    expect(summary.unassignedLeads).toBeGreaterThanOrEqual(2);
    expect((await shellSummary(w.ctx, w.amit)).unassignedLeads).toBe(0);
  });
});

describe("split evenly", () => {
  it("shares leads in turn, earliest renewal first, with one bell message per agent", async () => {
    const ids: number[] = [];
    for (const [name, days] of [
      ["Split D Ltd", 40],
      ["Split A Ltd", 10],
      ["Split C Ltd", 30],
      ["Split B Ltd", 20],
      ["Split E Ltd", null],
    ] as const) {
      ids.push(
        await createLead(w.ctx, w.admin, {
          client_name: name,
          renewal_date: days === null ? null : addDays(today, days),
          assigned_agent_id: null,
        }),
      );
    }
    const amitBefore = await w.ctx.db.select().from(notifications).where(eq(notifications.user_id, w.amit.id));

    expect(await distributeLeads(w.ctx, w.admin, ids, [w.amit.id, w.neha.id])).toEqual({ [w.amit.id]: 3, [w.neha.id]: 2 });

    const rows = await w.ctx.db.select().from(leads).where(inArray(leads.id, ids));
    const owner = (name: string) => rows.find((r) => r.client_name === name)?.assigned_agent_id;
    expect([owner("Split A Ltd"), owner("Split B Ltd"), owner("Split C Ltd"), owner("Split D Ltd"), owner("Split E Ltd")]).toEqual([
      w.amit.id,
      w.neha.id,
      w.amit.id,
      w.neha.id,
      w.amit.id,
    ]);
    // Renewal reminders follow the new owner.
    const page = await getLeadPage(w.ctx, w.amit, ids[1]);
    expect(page?.events.filter((e) => e.is_system_generated).every((e) => e.assigned_agent_id === w.amit.id)).toBe(true);

    const amitAfter = await w.ctx.db.select().from(notifications).where(eq(notifications.user_id, w.amit.id));
    expect(amitAfter.length - amitBefore.length).toBe(1);
    expect(amitAfter.at(-1)?.title).toBe("3 leads assigned to you");

    // Running it again changes nothing that is already in place.
    expect(await distributeLeads(w.ctx, w.admin, ids, [w.amit.id, w.neha.id])).toEqual({ [w.amit.id]: 0, [w.neha.id]: 0 });
  });

  it("is admin-only and takes active agents only", async () => {
    const id = await createLead(w.ctx, w.admin, { client_name: "Split Guard Ltd", assigned_agent_id: null });
    await expect(distributeLeads(w.ctx, w.amit, [id], [w.amit.id])).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(distributeLeads(w.ctx, w.admin, [], [w.amit.id])).rejects.toBeInstanceOf(InvalidInputError);
    await expect(distributeLeads(w.ctx, w.admin, [id], [])).rejects.toBeInstanceOf(InvalidInputError);
    await expect(distributeLeads(w.ctx, w.admin, [id], ["not-a-person"])).rejects.toBeInstanceOf(InvalidInputError);
    const leaver = await createUser(w.ctx, w.admin, { email: "leaver@capitup.test", fullName: "Leaver Agent", password: "correct-horse-battery" });
    await setActive(w.ctx, w.admin, leaver.id, false);
    await expect(distributeLeads(w.ctx, w.admin, [id], [w.amit.id, leaver.id])).rejects.toBeInstanceOf(InvalidInputError);
  });
});
