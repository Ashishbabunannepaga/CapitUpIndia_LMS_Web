import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { accessOf, navForRole, TECH_PAGES } from "@/lib/navigation";

import { isTech } from "../actor";
import { updateSetting } from "../ai";
import { listDeletedLeads, listExports } from "../data-safety";
import { listDuplicateGroups } from "../leads";
import { getHealthSummary } from "../monitoring";
import { listPlaybooks } from "../playbooks";
import { listTaskRules } from "../task-rules";
import { createUser, listTeam, renameUser, resetPassword, setActive, setRole } from "../users";
import { listWhatsAppTeam } from "../whatsapp";
import { testWorld } from "./helpers";

// Tech team (2026-12-08, Ash): the tech lead sees everything; a plain admin
// (the boss) keeps every business power but only the Admin pages Team
// activity, Audit log, Analytics and Team. Only the tech team manages tech
// team accounts.

let world: Awaited<ReturnType<typeof testWorld>>;
let boss: Awaited<ReturnType<typeof createUser>>;

beforeAll(async () => {
  world = await testWorld();
  boss = await createUser(world.ctx, world.admin, {
    email: "boss@capitup.test",
    fullName: "Boss Admin",
    password: "correct-horse-battery",
    role: "ADMIN",
  });
}, 60_000);

afterAll(async () => {
  await world?.dispose();
});

describe("tech team access", () => {
  it("makes the first account the tech team and a new admin a plain admin", () => {
    expect(isTech(world.admin)).toBe(true);
    expect(accessOf(world.admin)).toBe("TECH");
    expect(accessOf(boss)).toBe("ADMIN");
    expect(accessOf(world.amit)).toBe("AGENT");
  });

  it("shows the boss only Team activity, Daily updates, Closed Won by month, Audit log, Analytics and Team under Admin", () => {
    const admin = navForRole("ADMIN");
    expect(admin.map((s) => s.title)).toEqual(["Workspace", "Admin"]);
    const boss = ["/admin/activity", "/admin/daily-updates", "/admin/closed-won", "/admin/audit", "/admin/analytics", "/admin/team"];
    expect(admin[1].items.map((i) => i.href)).toEqual(boss);
    const tech = navForRole("TECH").flatMap((s) => s.items.map((i) => i.href));
    for (const href of [...TECH_PAGES, ...boss]) {
      expect(tech).toContain(href);
    }
    expect(TECH_PAGES).toHaveLength(10); // incl. Alert recipients (2026-12-16)
    expect(navForRole("AGENT").map((s) => s.title)).toEqual(["Workspace"]);
  });

  it("keeps the technical pages' data from a plain admin", async () => {
    const { ctx, admin } = world;
    const checks = [
      (a: typeof admin) => listPlaybooks(ctx, a),
      (a: typeof admin) => listTaskRules(ctx, a),
      (a: typeof admin) => getHealthSummary(ctx, a),
      (a: typeof admin) => listWhatsAppTeam(ctx, a),
      (a: typeof admin) => listDeletedLeads(ctx, a),
      (a: typeof admin) => listExports(ctx, a),
      (a: typeof admin) => listDuplicateGroups(ctx, a),
      (a: typeof admin) => updateSetting(ctx, a, "ai_hourly_limit_per_user", 50),
    ];
    for (const check of checks) {
      await expect(check(boss)).rejects.toThrow("Only the tech team");
      await expect(check(admin)).resolves.not.toThrow();
    }
  });

  it("still lets a plain admin manage agents", async () => {
    const { ctx, amit } = world;
    await renameUser(ctx, boss, amit.id, "Amit Kumar");
    expect((await listTeam(ctx, boss)).find((m) => m.id === amit.id)?.full_name).toBe("Amit Kumar");
  });

  it("only lets the tech team grant or change tech team accounts", async () => {
    const { ctx, admin, neha } = world;
    await expect(
      createUser(ctx, boss, { email: "x@capitup.test", fullName: "X", password: "correct-horse-battery", role: "TECH" }),
    ).rejects.toThrow("Only the tech team");
    await expect(setRole(ctx, boss, neha.id, "TECH")).rejects.toThrow("Only the tech team");
    await expect(setRole(ctx, boss, admin.id, "AGENT")).rejects.toThrow("Only the tech team");
    await expect(setActive(ctx, boss, admin.id, false)).rejects.toThrow("Only the tech team");
    await expect(resetPassword(ctx, boss, admin.id, "another-password")).rejects.toThrow("Only the tech team");
    await expect(renameUser(ctx, boss, admin.id, "Renamed")).rejects.toThrow("Only the tech team");
  });

  it("keeps at least one active tech team member", async () => {
    const { ctx, admin } = world;
    // Another admin exists, so only the tech rule stands in the way.
    await expect(setRole(ctx, admin, admin.id, "ADMIN")).rejects.toThrow("Keep at least one active tech team member.");
  });

  it("lets the tech team grant and remove tech team", async () => {
    const { ctx, admin } = world;
    await setRole(ctx, admin, boss.id, "TECH");
    let team = await listTeam(ctx, admin);
    expect(accessOf(team.find((m) => m.id === boss.id)!)).toBe("TECH");
    await setRole(ctx, admin, boss.id, "ADMIN");
    team = await listTeam(ctx, admin);
    expect(accessOf(team.find((m) => m.id === boss.id)!)).toBe("ADMIN");
  });
});
