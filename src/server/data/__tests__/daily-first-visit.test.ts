import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { addItem, myDailyNudge, myDesk } from "../daily-updates";
import { createUser } from "../users";
import { PASSWORD, testWorld } from "./helpers";

// Own test world, so the extra agents made here don't change the counts in
// daily-updates.test.ts.
let w: Awaited<ReturnType<typeof testWorld>>;

/** A time on an India date: ist("2026-12-14", "17:00"). */
const ist = (date: string, time: string) => new Date(`${date}T${time}:00+05:30`);
const MON = "2026-12-14";
const TUE = "2026-12-15";

beforeAll(async () => {
  w = await testWorld();
}, 60_000);
afterAll(async () => {
  await w?.dispose();
});

describe("daily update desk on an agent's first visit", () => {
  // 14 Dec 2026 18:22 IST: a brand-new agent's first-ever open of /daily
  // answered 500 once (live System health). Whatever the hour, a person with
  // no updates, no labels of their own and no leads must get a desk.
  const times = [
    ["Monday after the 5 PM nudge", ist(MON, "18:22")],
    ["Monday morning", ist(MON, "09:05")],
    ["just after midnight, yesterday still open", ist(TUE, "00:30")],
    ["Sunday, a day off", ist("2026-12-20", "11:00")],
  ] as const;

  it.each(times)("opens for a brand-new agent: %s", async (_label, at) => {
    const fresh = await createUser(w.ctx, w.admin, {
      email: `new-${at.getTime()}@capitup.test`,
      fullName: "Syamala New",
      password: PASSWORD,
    });
    const desk = await myDesk(w.ctx, fresh, at);
    expect(desk.expected).toBe(true);
    expect(desk.today.update).toBeNull();
    expect(desk.today.items).toEqual([]);
    expect(desk.history).toEqual([]);
    expect(desk.streak).toBeGreaterThanOrEqual(0);
    expect(desk.labels.length).toBeGreaterThan(0);
    expect(await myDailyNudge(w.ctx, fresh, at)).toMatchObject({ lines: 0 });
    // The first line saves, and the desk then shows it.
    const label = desk.labels[0];
    if (desk.today.open) {
      await addItem(w.ctx, fresh, { date: desk.today.date, label_id: label.id, note: "First call" }, at);
      expect((await myDesk(w.ctx, fresh, at)).today.items).toHaveLength(1);
    }
  });

  it("opens the same way twice at once (two tabs on the first visit)", async () => {
    const fresh = await createUser(w.ctx, w.admin, { email: "twotabs@capitup.test", fullName: "Two Tabs", password: PASSWORD });
    const at = ist(MON, "18:22");
    const [a, b] = await Promise.all([myDesk(w.ctx, fresh, at), myDesk(w.ctx, fresh, at)]);
    expect(a.today.date).toBe(b.today.date);
  });
});
