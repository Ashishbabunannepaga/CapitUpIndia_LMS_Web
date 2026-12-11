import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { parseLeadFilters, searchWords } from "@/lib/lead-filters";
import { runScheduled } from "../../../worker/scheduled";
import { listLeadTracker } from "../activity";
import { AWAITING_POLICY_NUDGE_DAYS, nudgeAwaitingPolicy } from "../awaiting-policy";
import { claimDailyJob, dailyJobDue, dailyJobRuns, releaseDailyJob } from "../daily-jobs";
import { createLead, listLeads } from "../leads";
import { recentNotifications } from "../notifications";
import type { Alert } from "../monitoring";
import { testWorld } from "./helpers";

// The quick fixes from the 2026-12-10 bug review: A1 search, A6 deals
// awaiting their policy, A9 daily jobs that catch up. A3 (reminder times,
// quiet hours) and A4 (escalation timing) are tested in leads, push and
// reminders tests.

let w: Awaited<ReturnType<typeof testWorld>>;
const DAY = 86_400_000;

beforeAll(async () => {
  w = await testWorld();
}, 60_000);
afterAll(async () => {
  await w?.dispose();
});

describe("lead search (A1)", () => {
  beforeAll(async () => {
    await createLead(w.ctx, w.amit, { client_name: "Dr. Reddy's Laboratories" });
    await createLead(w.ctx, w.amit, { client_name: "ABC (India) Pvt Ltd" });
    await createLead(w.ctx, w.amit, { client_name: "Renee Systems India Pvt Ltd", poc_name: "Rajesh Kumar" });
    await createLead(w.ctx, w.neha, { client_name: "Renee Systems India Neha Copy" });
  });
  const names = async (q: string, who = w.amit) => (await listLeads(w.ctx, who, parseLeadFilters({ q }))).leads.map((l) => l.client_name).sort();

  it("finds names with apostrophes, dots and brackets, typed with or without them", async () => {
    expect(await names("Dr. Reddy's")).toEqual(["Dr. Reddy's Laboratories"]);
    expect(await names("dr reddys")).toEqual(["Dr. Reddy's Laboratories"]);
    expect(await names("Reddy")).toEqual(["Dr. Reddy's Laboratories"]);
    expect(await names("ABC (India)")).toEqual(["ABC (India) Pvt Ltd"]);
    expect(await names("abc india")).toEqual(["ABC (India) Pvt Ltd"]);
  });

  it("matches every word on its own, in any order, across the searched fields", async () => {
    expect(await names("Renee India")).toEqual(["Renee Systems India Pvt Ltd"]);
    expect(await names("Renee Systems Pvt")).toEqual(["Renee Systems India Pvt Ltd"]);
    expect(await names("india renee")).toEqual(["Renee Systems India Pvt Ltd"]);
    expect(await names("Renee Rajesh")).toEqual(["Renee Systems India Pvt Ltd"]);
    // Every word must match.
    expect(await names("Renee Mumbai")).toEqual([]);
  });

  it("stays within the caller's leads", async () => {
    expect(await names("Renee India", w.neha)).toEqual(["Renee Systems India Neha Copy"]);
    expect((await names("Renee India", w.admin)).length).toBe(2);
  });

  it("works on the admin's lead tracker too", async () => {
    const tracked = (await listLeadTracker(w.ctx, w.admin, { q: "reddys dr" })).map((r) => r.client_name);
    expect(tracked).toEqual(["Dr. Reddy's Laboratories"]);
  });

  it("splits the words and drops wildcards and lone symbols", () => {
    expect(searchWords(` Dr. Reddy's  & (India) 100% `)).toEqual([
      { raw: "Dr", compact: "dr" },
      { raw: "Reddy's", compact: "reddys" },
      { raw: "India", compact: "india" },
      { raw: "100", compact: "100" },
    ]);
    expect(searchWords("A&B")).toEqual([{ raw: "A&B", compact: "aandb" }]);
    expect(searchWords("   ")).toEqual([]);
  });
});

describe("deals awaiting their policy (A6)", () => {
  const awaiting = async (name: string, sinceDaysAgo: number, at: Date, agent: string | null) => {
    const id = await createLead(w.ctx, w.admin, { client_name: name, ...(agent ? { assigned_agent_id: agent } : {}) });
    const since = new Date(at.getTime() - sinceDaysAgo * DAY).toISOString();
    await w.d1
      .prepare("update leads set pipeline_status = 'Closed Awaiting Policy', status_changed_at = ?, updated_at = ? where id = ?")
      .bind(since, since, id)
      .run();
    return id;
  };
  const nudges = async (user: Parameters<typeof recentNotifications>[1], id: number) =>
    (await recentNotifications(w.ctx, user, 100)).items.filter((n) => n.lead_id === id && n.title.startsWith("Policy pending:"));

  it("reminds the owners once a week while the policy is missing", async () => {
    const at = new Date("2031-02-10T04:30:00.000Z");
    const waiting = await awaiting("Awaiting Co", 9, at, w.amit.id);
    const recent = await awaiting("Just Won Co", 2, at, w.amit.id);

    await nudgeAwaitingPolicy(w.ctx, at);
    const first = await nudges(w.amit, waiting);
    expect(first).toHaveLength(1);
    expect(first[0].title).toBe("Policy pending: Awaiting Co, closed 9 days ago");
    expect(first[0].body).toContain("no policy has been uploaded yet");
    expect(await nudges(w.amit, recent)).toEqual([]);
    // Not the admins: the lead has an owner.
    expect(await nudges(w.admin, waiting)).toEqual([]);

    // The next day: not again. A week later: again.
    await nudgeAwaitingPolicy(w.ctx, new Date(at.getTime() + DAY));
    expect(await nudges(w.amit, waiting)).toHaveLength(1);
    await nudgeAwaitingPolicy(w.ctx, new Date(at.getTime() + AWAITING_POLICY_NUDGE_DAYS * DAY + 60_000));
    expect(await nudges(w.amit, waiting)).toHaveLength(2);
  });

  it("reminds the admins when the lead has no owner, and never once it is Closed Won", async () => {
    const at = new Date("2031-03-10T04:30:00.000Z");
    const orphan = await awaiting("Ownerless Awaiting Co", 8, at, null);
    const done = await awaiting("Finished Co", 20, at, w.neha.id);
    await w.d1.prepare("update leads set pipeline_status = 'Closed Won' where id = ?").bind(done).run();
    await nudgeAwaitingPolicy(w.ctx, at);
    expect(await nudges(w.admin, orphan)).toHaveLength(1);
    expect((await nudges(w.admin, orphan))[0].body).toContain("no active owner");
    expect(await nudges(w.neha, done)).toEqual([]);
  });
});

describe("daily jobs catch up (A9)", () => {
  const job = { name: "test_job", at: "09:00", until: "12:00" };

  it("is due from its time until `until`, once a day", () => {
    expect(dailyJobDue(job, new Date("2031-04-01T03:29:00.000Z"), undefined)).toBe(false); // 08:59 IST
    expect(dailyJobDue(job, new Date("2031-04-01T03:30:00.000Z"), undefined)).toBe(true); // 09:00 IST
    expect(dailyJobDue(job, new Date("2031-04-01T05:00:00.000Z"), "2031-03-31")).toBe(true); // 10:30 IST, missed
    expect(dailyJobDue(job, new Date("2031-04-01T05:00:00.000Z"), "2031-04-01")).toBe(false); // already ran
    expect(dailyJobDue(job, new Date("2031-04-01T06:30:00.000Z"), "2031-03-31")).toBe(false); // 12:00 IST, too late
    expect(dailyJobDue({ name: "x", at: "09:10" }, new Date("2031-04-01T17:00:00.000Z"), "2031-03-31")).toBe(true); // 22:30 IST
  });

  it("claims a day once, and a released claim can be taken again", async () => {
    const at = new Date("2031-04-01T04:00:00.000Z");
    const claim = await claimDailyJob(w.ctx, job, at);
    expect(claim).toEqual({ previous: null });
    expect(await claimDailyJob(w.ctx, job, at)).toBeNull();
    expect((await dailyJobRuns(w.ctx)).get("test_job")).toBe("2031-04-01");
    await releaseDailyJob(w.ctx, job, at, claim!.previous);
    expect((await dailyJobRuns(w.ctx)).has("test_job")).toBe(false);
    expect(await claimDailyJob(w.ctx, job, at)).toEqual({ previous: null });
    // The next day remembers the one before.
    expect(await claimDailyJob(w.ctx, job, new Date("2031-04-02T04:00:00.000Z"))).toEqual({ previous: "2031-04-01" });
  });

  it("the cron sends the 09:00 report and day plans later the same morning when 09:00 was missed, once", async () => {
    const env = { DB: w.d1, CARDS: w.ctx.cards, BETTER_AUTH_SECRET: "test-secret-".padEnd(48, "x"), BETTER_AUTH_URL: "https://lms.example.test" } as unknown as CloudflareEnv;
    const sent: Alert[] = [];
    const planned: string[] = [];
    const deps = {
      send: async (a: Alert) => void sent.push(a),
      sleep: async () => {},
      push: null,
      whatsapp: null,
      planWriter: async (person: { full_name: string }) => (planned.push(person.full_name), "Plan"),
    };
    // 09:16 IST: the 09:00 minute never ran.
    await runScheduled(env, new Date("2031-05-06T03:46:00.000Z"), deps);
    expect(sent.map((a) => a.kind)).toEqual(["summary"]);
    const runs = await dailyJobRuns(w.ctx);
    expect(runs.get("daily_report")).toBe("2031-05-06");
    expect(runs.get("morning_plans")).toBe("2031-05-06");
    expect(runs.get("bin_purge")).toBe("2031-05-06");
    // 10:00 IST has not come yet for the awaiting-policy reminders.
    expect(runs.has("awaiting_policy")).toBe(false);

    // The next minute does not repeat anything.
    await runScheduled(env, new Date("2031-05-06T03:47:00.000Z"), deps);
    expect(sent).toHaveLength(1);
    const plannedOnce = planned.length;
    await runScheduled(env, new Date("2031-05-06T04:31:00.000Z"), deps);
    expect(planned.length).toBe(plannedOnce);
    expect((await dailyJobRuns(w.ctx)).get("awaiting_policy")).toBe("2031-05-06");
  });
});
