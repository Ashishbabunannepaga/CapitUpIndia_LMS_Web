import { describe, expect, it } from "vitest";

import { compareQueue, explainScore, inQueue, requestScore, scorePriority, AGE_POINTS_MAX, type QueueKey } from "../requests";

const NOW = new Date("2026-12-08T10:00:00.000Z");
const base = { category: "feature" as const, urgency: "this_week" as const, impact: "team" as const, due_at: null, created_at: NOW.toISOString() };

describe("requestScore", () => {
  it("adds urgency, impact, deadline, age and a bug bonus", () => {
    expect(requestScore(base, NOW).total).toBe(25 + 15);
    expect(requestScore({ ...base, urgency: "blocked", impact: "clients", category: "bug" }, NOW).total).toBe(40 + 35 + 5);
  });

  it("weighs a near or missed deadline", () => {
    const due = (h: number) => new Date(NOW.getTime() + h * 3_600_000).toISOString();
    expect(requestScore({ ...base, due_at: due(-1) }, NOW).deadline).toBe(25);
    expect(requestScore({ ...base, due_at: due(12) }, NOW).deadline).toBe(20);
    expect(requestScore({ ...base, due_at: due(48) }, NOW).deadline).toBe(12);
    expect(requestScore({ ...base, due_at: due(24 * 6) }, NOW).deadline).toBe(6);
    expect(requestScore({ ...base, due_at: due(24 * 30) }, NOW).deadline).toBe(0);
  });

  it("lets old requests creep up, with a cap", () => {
    const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();
    expect(requestScore({ ...base, created_at: daysAgo(4) }, NOW).age).toBe(4);
    expect(requestScore({ ...base, created_at: daysAgo(90) }, NOW).age).toBe(AGE_POINTS_MAX);
  });

  it("maps scores to priorities and explains itself", () => {
    expect(scorePriority(80)).toBe("P1");
    expect(scorePriority(70)).toBe("P1");
    expect(scorePriority(40)).toBe("P2");
    expect(scorePriority(39)).toBe("P3");
    expect(explainScore(requestScore({ ...base, category: "bug" }, NOW))).toBe("urgency 25 + impact 15 + bug 5");
  });
});

describe("compareQueue", () => {
  const k = (task_id: number, decision: QueueKey["decision"], score: number, boss_rank: number | null = null): QueueKey => ({
    task_id,
    decision,
    score,
    boss_rank,
    created_at: `2026-12-0${task_id}T00:00:00.000Z`,
  });

  it("puts the approver's order first, then approved by score, then waiting, then on hold", () => {
    const sorted = [k(1, "pending", 99), k(2, "approved", 10), k(3, "approved", 50, 2), k(4, "approved", 20, 1), k(5, "on_hold", 100), k(6, "approved", 60)]
      .sort(compareQueue)
      .map((q) => q.task_id);
    expect(sorted).toEqual([4, 3, 6, 2, 1, 5]);
  });

  it("breaks score ties first come, first served", () => {
    expect([k(3, "pending", 40), k(1, "pending", 40)].sort(compareQueue).map((q) => q.task_id)).toEqual([1, 3]);
  });

  it("drops declined and done requests", () => {
    expect(inQueue("declined", "todo")).toBe(false);
    expect(inQueue("approved", "done")).toBe(false);
    expect(inQueue("on_hold", "in_progress")).toBe(true);
  });
});
