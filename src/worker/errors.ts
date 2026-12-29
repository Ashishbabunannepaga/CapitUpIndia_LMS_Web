import { getSessionCookie } from "better-auth/cookies";

import { databaseFor } from "@/server/data/context";
import { recordMissingPage } from "@/server/data/missing-pages";
import { recordAppError } from "@/server/data/monitoring";
import { HEALTH_PATH } from "@/server/monitoring/health";

/** Paths whose failures are already counted elsewhere. */
const SKIP = new Set([HEALTH_PATH]);

const reason = (error: unknown) => (typeof error === "string" ? error : error instanceof Error ? `${error.name}: ${error.message}` : String(error));

/**
 * Records a request the Worker answered with a 5xx, that threw, or during
 * which Next.js reported an error, so the monitor can alert on it and System
 * health shows why (worker.ts runs this after the response is sent).
 * `errors` are the reasons from onRequestError and/or what was thrown; the
 * status is left out when the page still answered below 500.
 */
export async function recordFailedRequest(
  env: Pick<CloudflareEnv, "DB">,
  request: Request,
  status: number,
  errors: unknown[] = [],
): Promise<void> {
  const { pathname } = new URL(request.url);
  if (SKIP.has(pathname)) return;
  const reasons = [...new Set(errors.map(reason))];
  const message = reasons.length ? reasons.join(" | ") : null;
  const path = `${request.method} ${pathname}`;
  await recordAppError({ db: databaseFor(env.DB) }, { source: "server", path, status: status >= 500 ? status : null, message });
}

/**
 * Counts a 404 for Admin > System health (worker.ts runs this after the
 * response is sent). The health endpoint is skipped like for errors.
 */
export async function recordNotFound(env: Pick<CloudflareEnv, "DB">, request: Request): Promise<void> {
  const { pathname } = new URL(request.url);
  if (SKIP.has(pathname)) return;
  await recordMissingPage(
    { db: databaseFor(env.DB) },
    {
      method: request.method,
      url: request.url,
      userAgent: request.headers.get("user-agent"),
      referrer: request.headers.get("referer"),
      signedIn: Boolean(getSessionCookie(request)),
    },
  );
}
