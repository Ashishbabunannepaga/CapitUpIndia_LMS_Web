import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { businessDateTimeToIso, todayInBusinessTz } from "@/lib/dates";
import { MONTHLY_RENEWALS_PREFIX, TEAM_RENEWALS_PREFIX, monthRange, progressOf, renewalState, shiftMonth } from "@/lib/monthly-renewals";
import { notificationHref } from "@/lib/notification-href";
import { monthlyRenewalSheets } from "@/lib/reports/monthly-renewals";
import { setAdminAlertRoute } from "../admin-alerts";
import { createLead } from "../leads";
import { digestMessage, renewalsInMonth, sendMonthlyRenewalDigests } from "../monthly-renewals";
import { testWorld } from "./helpers";

// Renewals this month: states, agents limited to their own, the per-agent
// lines admins see, the Excel, and the 1st-of-month digest (bell + WhatsApp).

let w: Awaited<ReturnType<typeof testWorld>>;
// Next month, so every date can be created as a future renewal; "today" is its 15th.
const month = shiftMonth(todayInBusinessTz().slice(0, 7), 1);
const mid = `${month}-15`;
const day = (d: number) => `${month}-${String(d).padStart(2, "0")}`;

beforeAll(async () => {
  w = await testWorld();
  await createLead(w.ctx, w.amit, { client_name: "Early Co", type: "Renewal", renewal_date: day(5), status: "Quoted" });
  await createLead(w.ctx, w.amit, { client_name: "Late Co", type: "Renewal", renewal_date: day(25), status: "Follow-up", premium_inr: 125000 });
  await createLead(w.ctx, w.amit, { client_name: "Lost Co", type: "Renewal", renewal_date: day(10), status: "Closed Lost", lost_reason: "Price" });
  await createLead(w.ctx, w.amit, { client_name: "Next Month Co", type: "Renewal", renewal_date: `${shiftMonth(month, 1)}-02` });
  await createLead(w.ctx, w.neha, { client_name: "Neha Co", type: "Renewal", renewal_date: day(20), business_type: "Retail" });
});
afterAll(async () => {
  await w?.dispose();
});

describe("renewal states", () => {
  it("reads open and closed entries", () => {
    const open = { cycle: "open" as const, result: "Upcoming" };
    expect(renewalState({ ...open, status: "Quoted", due_date: "2027-01-05" }, "2027-01-15")).toBe("overdue");
    expect(renewalState({ ...open, status: "Closed Won", due_date: "2027-01-20" }, "2027-01-15")).toBe("due");
    expect(renewalState({ ...open, status: "Closed Awaiting Policy", due_date: "2027-01-05" }, "2027-01-15")).toBe("awaiting");
    expect(renewalState({ ...open, status: "Closed Lost", due_date: "2027-01-20" }, "2027-01-15")).toBe("lost");
    const closed = { cycle: "closed" as const, status: "Closed Won", due_date: "2027-01-05" };
    expect(renewalState({ ...closed, result: "Renewed" }, "2027-01-15")).toBe("renewed");
    expect(renewalState({ ...closed, result: "Auto-renewed" }, "2027-01-15")).toBe("renewed");
    expect(renewalState({ ...closed, result: "Missed renewal" }, "2027-01-15")).toBe("lost");
    expect(monthRange("2027-02")).toEqual({ from: "2027-02-01", to: "2027-02-28" });
    expect(progressOf({ due: 1, overdue: 1, awaiting: 0, renewed: 1, lost: 1 })).toBe(50);
  });
});

describe("renewals in a month", () => {
  it("gives an agent their own, open ones first, with states", async () => {
    const report = await renewalsInMonth(w.ctx, w.amit, month, {}, mid);
    expect(report.rows.map((r) => [r.client_name, r.state])).toEqual([
      ["Early Co", "overdue"],
      ["Late Co", "due"],
      ["Lost Co", "lost"],
    ]);
    expect(report.totals).toMatchObject({ total: 3, premium_open: 125000 });
    expect(report.agents).toEqual([]);
    // An agent cannot widen the scope with the agent filter.
    expect((await renewalsInMonth(w.ctx, w.amit, month, { agent: w.neha.id }, mid)).rows).toHaveLength(3);
  });

  it("gives admins the team with a line per agent, and filters", async () => {
    const report = await renewalsInMonth(w.ctx, w.admin, month, {}, mid);
    expect(report.rows).toHaveLength(4);
    expect(report.agents.map((a) => [a.agent, a.total, a.counts.overdue])).toEqual([
      ["Amit Agent", 3, 1],
      ["Neha Agent", 1, 0],
    ]);
    expect((await renewalsInMonth(w.ctx, w.admin, month, { agent: w.neha.id }, mid)).rows.map((r) => r.client_name)).toEqual(["Neha Co"]);
    expect((await renewalsInMonth(w.ctx, w.admin, month, { business: "Retail" }, mid)).rows.map((r) => r.client_name)).toEqual(["Neha Co"]);
    await expect(renewalsInMonth(w.ctx, w.admin, "2027-13")).rejects.toThrow();
  });

  it("builds a summary and a checklist sheet", async () => {
    const report = await renewalsInMonth(w.ctx, w.admin, month, {}, mid);
    const [summary, checklist] = monthlyRenewalSheets(report, "the whole team");
    expect(summary.rows[1].slice(0, 7)).toEqual(["Amit Agent", 3, 1, 1, 0, 0, 1]);
    expect(summary.rows[3][0]).toBe("All agents");
    expect(checklist.rows).toHaveLength(5);
    expect(checklist.rows[1].slice(0, 2)).toEqual(["", "Overdue"]);
  });
});

describe("1st-of-month digest", () => {
  it("does nothing on other days", async () => {
    expect(await sendMonthlyRenewalDigests(w.ctx, new Date(businessDateTimeToIso(mid, "09:30")))).toBe(0);
  });

  it("sends each owner their open renewals and the admins the team summary", async () => {
    const at = new Date(businessDateTimeToIso(day(1), "09:30"));
    expect(await sendMonthlyRenewalDigests(w.ctx, at)).toBe(3);
    const { results } = await w.d1
      .prepare("select user_id, title, body, lead_id, via_whatsapp from notifications where title like ? or title like ? order by title")
      .bind(`${MONTHLY_RENEWALS_PREFIX}%`, `${TEAM_RENEWALS_PREFIX}%`)
      .all<{ user_id: string; title: string; body: string; lead_id: number | null; via_whatsapp: number }>();
    const mine = (id: string) => results.find((r) => r.user_id === id)!;
    // Lost Co is settled, so Amit has two left.
    expect(mine(w.amit.id).title).toMatch(/^Renewals this month: 2 due in /);
    expect(mine(w.amit.id).body).toContain("Early Co");
    expect(mine(w.amit.id).body).not.toContain("Lost Co");
    expect(mine(w.amit.id).body).toContain("₹1,25,000");
    expect(mine(w.neha.id).title).toMatch(/: 1 due in /);
    const team = mine(w.admin.id);
    expect(team.title).toMatch(/^Team renewals this month: 3 due in /);
    expect(team.body).toContain("Amit Agent: 2");
    expect(team.via_whatsapp).toBe(1);
    expect(notificationHref({ lead_id: null, title: team.title })).toBe("/renewals");
    expect(notificationHref({ lead_id: null, title: mine(w.amit.id).title })).toBe("/renewals");
  });

  it("follows Admin > Alert recipients for the team summary", async () => {
    await setAdminAlertRoute(w.ctx, w.admin, "monthly_renewals", { to: [], bell: false, whatsapp: false });
    const at = new Date(businessDateTimeToIso(day(1), "10:00"));
    // Agents still get their lists; nobody gets the team summary.
    expect(await sendMonthlyRenewalDigests(w.ctx, at)).toBe(2);
  });

  it("lists at most eight and counts the rest", () => {
    const row = (i: number) =>
      ({ client_name: `Client ${i}`, policy_product: "Health", status: "Quoted", due_date: day(i + 1), premium_inr: null, state: "due" }) as never;
    const { body } = digestMessage(month, Array.from({ length: 11 }, (_, i) => row(i)));
    expect(body).toContain("8) ");
    expect(body).not.toContain("9) ");
    expect(body).toContain("and 3 more.");
  });
});
