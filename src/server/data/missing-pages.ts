import "server-only";

import { and, desc, eq, gte, sql } from "drizzle-orm";

import { todayInBusinessTz } from "@/lib/dates";
import { missingPages } from "../db/schema";
import { assertTech, type Actor } from "./actor";
import type { DataContext } from "./context";

// Missing pages (HTTP 404). The Worker (worker.ts -> src/worker/errors.ts)
// counts every 404 here after the response has gone out, one row per India
// day and path, so Admin > System health can show which links people hit
// that lead nowhere. Scanner paths (/wp-admin, .php, .env, ...) and crawler
// user agents are marked as bots and shown only as a total.

type Ctx = Pick<DataContext, "db">;

/** New paths stored per day; past this a bot scan can't grow the table. Known paths keep counting. */
export const MISSING_PATHS_PER_DAY = 500;
/** How many days System health looks back. Rows older than the monitor's KEEP_DAYS are deleted. */
export const MISSING_WINDOW_DAYS = 7;

// Paths no page of the LMS has ever used: probes for other software.
const BOT_PATH =
  /\.(php\d?|aspx?|jsp|cgi|pl|env|git|svn|sql|bak|old|orig|swp|ini|ya?ml|toml|log|conf|cfg|config|zip|tar|gz|tgz|rar|7z|xml|jar|war|sh|exe|dll)(\/|$)|\/(\.env|\.git|\.aws|\.ssh|\.vscode|\.DS_Store|\.well-known|wp-|wordpress|wp\/|phpmyadmin|pma|myadmin|cgi-bin|vendor\/|actuator|xmlrpc|boaform|hnap1|owa\/|ecp\/|autodiscover|solr|telescope|_profiler|server-status|druid|geoserver|remote\/|cdn-cgi|sitemap|ads\.txt|humans\.txt|security\.txt|login\.action|webui|manager\/html)/i;
// Crawlers, scanners and scripts (people's browsers never send these).
const BOT_AGENT =
  /bot|crawl|spider|slurp|scan|curl|wget|python|go-http|java\/|okhttp|httpclient|axios|node-fetch|undici|libwww|zgrab|masscan|nmap|nuclei|headless|phantom|facebookexternalhit|whatsapp|preview|monitor|uptime|^-?$/i;

/** True for scanner paths and non-browser user agents. */
export function isBotRequest(pathname: string, userAgent: string | null): boolean {
  return BOT_PATH.test(pathname) || BOT_AGENT.test((userAgent ?? "").trim());
}

export type MissingPageHit = {
  method: string;
  url: string;
  userAgent?: string | null;
  referrer?: string | null;
  /** The request carried a sign-in cookie, so a person using the LMS hit it. */
  signedIn?: boolean;
};

/** "/leads/12" when the link came from a page of this site, "outside" otherwise, null when none. */
function referrerOf(referrer: string | null | undefined, origin: string): string | null {
  if (!referrer) return null;
  try {
    const r = new URL(referrer);
    return r.origin === origin ? r.pathname.slice(0, 300) : "outside";
  } catch {
    return null;
  }
}

/**
 * Counts one 404. Never throws: counting a missing page must not cause an
 * error of its own.
 */
export async function recordMissingPage(ctx: Ctx, hit: MissingPageHit, at: Date = new Date()): Promise<void> {
  try {
    const url = new URL(hit.url);
    const path = `${hit.method.toUpperCase()} ${url.pathname}`.slice(0, 300);
    const bot = isBotRequest(url.pathname, hit.userAgent ?? null);
    const referrer = referrerOf(hit.referrer, url.origin);
    const day = todayInBusinessTz(at);
    const iso = at.toISOString();
    const signed = hit.signedIn ? 1 : 0;
    // Known path today: bump it. Otherwise add it, unless the day is full.
    const bumped = await ctx.db
      .update(missingPages)
      .set({
        hits: sql`${missingPages.hits} + 1`,
        signed_in: sql`${missingPages.signed_in} + ${signed}`,
        last_at: iso,
        referrer: sql`coalesce(${referrer}, ${missingPages.referrer})`,
      })
      .where(and(eq(missingPages.day, day), eq(missingPages.path, path)))
      .returning({ day: missingPages.day });
    if (bumped.length) return;
    await ctx.db.run(sql`
      insert into missing_pages (day, path, bot, hits, signed_in, referrer, first_at, last_at)
      select ${day}, ${path}, ${bot ? 1 : 0}, 1, ${signed}, ${referrer}, ${iso}, ${iso}
      where (select count(*) from missing_pages where day = ${day}) < ${MISSING_PATHS_PER_DAY}
      on conflict (day, path) do update set hits = hits + 1, last_at = excluded.last_at`);
  } catch (error) {
    console.error("Could not count a missing page.", error instanceof Error ? error.message : String(error));
  }
}

export type MissingPageRow = {
  path: string;
  hits: number;
  signed_in: number;
  days: number;
  referrer: string | null;
  last_at: string;
};

export type MissingPagesSummary = {
  /** People's missing pages, most hits first. */
  pages: MissingPageRow[];
  people_hits: number;
  bot_hits: number;
  bot_paths: number;
  bot_top: { path: string; hits: number }[];
};

const LIST_LIMIT = 25;

/** Admin > System health: the last MISSING_WINDOW_DAYS days of 404s. Tech team only. */
export async function getMissingPages(ctx: DataContext, actor: Actor, at: Date = new Date()): Promise<MissingPagesSummary> {
  assertTech(actor);
  const from = new Date(at.getTime() - (MISSING_WINDOW_DAYS - 1) * 86_400_000);
  const since = todayInBusinessTz(from);
  const inWindow = gte(missingPages.day, since);
  const [pages, totals, botTop] = await Promise.all([
    ctx.db
      .select({
        path: missingPages.path,
        hits: sql<number>`sum(${missingPages.hits})`.mapWith(Number),
        signed_in: sql<number>`sum(${missingPages.signed_in})`.mapWith(Number),
        days: sql<number>`count(*)`.mapWith(Number),
        referrer: sql<string | null>`max(${missingPages.referrer})`,
        last_at: sql<string>`max(${missingPages.last_at})`,
      })
      .from(missingPages)
      .where(and(inWindow, eq(missingPages.bot, false)))
      .groupBy(missingPages.path)
      .orderBy(desc(sql`sum(${missingPages.hits})`), desc(sql`max(${missingPages.last_at})`))
      .limit(LIST_LIMIT),
    ctx.db
      .select({
        bot: missingPages.bot,
        hits: sql<number>`coalesce(sum(${missingPages.hits}), 0)`.mapWith(Number),
        paths: sql<number>`count(distinct ${missingPages.path})`.mapWith(Number),
      })
      .from(missingPages)
      .where(inWindow)
      .groupBy(missingPages.bot),
    ctx.db
      .select({ path: missingPages.path, hits: sql<number>`sum(${missingPages.hits})`.mapWith(Number) })
      .from(missingPages)
      .where(and(inWindow, eq(missingPages.bot, true)))
      .groupBy(missingPages.path)
      .orderBy(desc(sql`sum(${missingPages.hits})`))
      .limit(5),
  ]);
  const people = totals.find((t) => !t.bot);
  const bots = totals.find((t) => t.bot);
  return {
    pages,
    people_hits: people?.hits ?? 0,
    bot_hits: bots?.hits ?? 0,
    bot_paths: bots?.paths ?? 0,
    bot_top: botTop,
  };
}
