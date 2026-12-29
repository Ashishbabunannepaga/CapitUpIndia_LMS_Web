import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { recordNotFound } from "../../../worker/errors";
import { AccessDeniedError } from "../errors";
import { getMissingPages, isBotRequest, MISSING_PATHS_PER_DAY, recordMissingPage } from "../missing-pages";
import { runMonitor } from "../monitoring";
import { testWorld } from "./helpers";

let w: Awaited<ReturnType<typeof testWorld>>;

beforeAll(async () => {
  w = await testWorld();
}, 60_000);
afterAll(async () => {
  await w?.dispose();
});
beforeEach(async () => {
  await w.d1.prepare("delete from missing_pages").run();
});

const CHROME = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const T0 = new Date("2026-12-16T06:00:00.000Z"); // 11:30 IST
const later = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const hit = (path: string, extra: Partial<Parameters<typeof recordMissingPage>[1]> = {}) => ({
  method: "GET",
  url: `https://lms.example.test${path}`,
  userAgent: CHROME,
  ...extra,
});

describe("missing pages (404)", () => {
  it("tells scanners and crawlers apart from people", () => {
    for (const p of ["/wp-admin/setup.php", "/.env", "/.git/config", "/xmlrpc.php", "/phpmyadmin/", "/cgi-bin/luci", "/backup.sql", "/.well-known/security.txt"]) {
      expect(isBotRequest(p, CHROME), p).toBe(true);
    }
    for (const ua of ["Googlebot/2.1", "curl/8.4.0", "python-requests/2.31", "Go-http-client/1.1", "", null]) {
      expect(isBotRequest("/leads/12", ua), String(ua)).toBe(true);
    }
    for (const p of ["/leads/999", "/tasks/12", "/admin/teams", "/_next/static/chunks/app-old.js", "/apple-touch-icon.png"]) {
      expect(isBotRequest(p, CHROME), p).toBe(false);
    }
  });

  it("counts one row per day and path, with the page that linked to it", async () => {
    await recordMissingPage(w.ctx, hit("/leads/999?tab=notes", { referrer: "https://lms.example.test/my-day?x=1", signedIn: true }), T0);
    await recordMissingPage(w.ctx, hit("/leads/999"), later(5));
    await recordMissingPage(w.ctx, hit("/leads/999", { referrer: "https://www.google.com/" }), later(6));
    const rows = await w.d1.prepare("select day, path, bot, hits, signed_in, referrer, first_at, last_at from missing_pages").all();
    expect(rows.results).toEqual([
      {
        day: "2026-12-16",
        path: "GET /leads/999",
        bot: 0,
        hits: 3,
        signed_in: 1,
        referrer: "outside",
        first_at: T0.toISOString(),
        last_at: later(6).toISOString(),
      },
    ]);
  });

  it("stops adding new paths for the day past the cap, but keeps counting known ones", async () => {
    // One statement for all the rows: 500 separate inserts took ~3.5 s against
    // the 5 s test timeout and failed when the machine was busy.
    await w.d1
      .prepare(
        `with recursive n(i) as (select 0 union all select i + 1 from n where i + 1 < ?)
         insert into missing_pages (day, path, bot, hits, first_at, last_at)
         select '2026-12-16', 'GET /scan/' || i, 1, 1, ?, ? from n`,
      )
      .bind(MISSING_PATHS_PER_DAY, T0.toISOString(), T0.toISOString())
      .run();
    await recordMissingPage(w.ctx, hit("/brand-new"), later(1));
    await recordMissingPage(w.ctx, hit("/scan/7"), later(1));
    const n = await w.d1.prepare("select count(*) as n from missing_pages").first<{ n: number }>();
    expect(n?.n).toBe(MISSING_PATHS_PER_DAY);
    const scan = await w.d1.prepare("select hits from missing_pages where path = 'GET /scan/7'").first<{ hits: number }>();
    expect(scan?.hits).toBe(2);
    // The next India day starts fresh.
    await recordMissingPage(w.ctx, hit("/brand-new"), new Date("2026-12-16T19:00:00.000Z"));
    const next = await w.d1.prepare("select day from missing_pages where path = 'GET /brand-new'").all();
    expect(next.results).toEqual([{ day: "2026-12-17" }]);
  });

  it("is counted by the Worker for every 404, except the health endpoint", async () => {
    const env = { DB: w.d1 };
    await recordNotFound(env, new Request("https://lms.example.test/tasks/404", { headers: { "user-agent": CHROME, cookie: "__Secure-better-auth.session_token=abc" } }));
    await recordNotFound(env, new Request("https://lms.example.test/wp-login.php", { headers: { "user-agent": CHROME } }));
    await recordNotFound(env, new Request("https://lms.example.test/api/health"));
    const rows = await w.d1.prepare("select path, bot, signed_in from missing_pages order by path").all();
    expect(rows.results).toEqual([
      { path: "GET /tasks/404", bot: 0, signed_in: 1 },
      { path: "GET /wp-login.php", bot: 1, signed_in: 0 },
    ]);
  });

  it("shows the tech team people's 404s for the last week and bots only as totals", async () => {
    await recordMissingPage(w.ctx, hit("/leads/999", { referrer: "https://lms.example.test/calendar" }), T0);
    await recordMissingPage(w.ctx, hit("/leads/999"), new Date("2026-12-14T06:00:00.000Z"));
    await recordMissingPage(w.ctx, hit("/old-page"), T0);
    await recordMissingPage(w.ctx, hit("/very-old"), new Date("2026-12-01T06:00:00.000Z"));
    for (let i = 0; i < 3; i++) await recordMissingPage(w.ctx, hit("/.env"), T0);
    await recordMissingPage(w.ctx, hit("/leads/1", { userAgent: "Googlebot/2.1" }), T0);

    const summary = await getMissingPages(w.ctx, w.admin, T0);
    expect(summary.pages.map((p) => [p.path, p.hits, p.days, p.referrer])).toEqual([
      ["GET /leads/999", 2, 2, "/calendar"],
      ["GET /old-page", 1, 1, null],
    ]);
    expect(summary).toMatchObject({ people_hits: 3, bot_hits: 4, bot_paths: 2 });
    expect(summary.bot_top[0]).toEqual({ path: "GET /.env", hits: 3 });
    await expect(getMissingPages(w.ctx, w.amit, T0)).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("is pruned with the monitor's other records after 30 days", async () => {
    await recordMissingPage(w.ctx, hit("/ancient"), new Date("2026-11-01T06:00:00.000Z"));
    await recordMissingPage(w.ctx, hit("/recent"), T0);
    await runMonitor(w.ctx, { siteUrl: null, probe: async () => ({ status: 200, ms: 50, ok: true }), send: async () => {}, sleep: async () => {} }, later(1));
    const rows = await w.d1.prepare("select path from missing_pages").all();
    expect(rows.results).toEqual([{ path: "GET /recent" }]);
  });
});
