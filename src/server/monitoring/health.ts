import { databaseFor } from "../data/context";
import { checkDatabase } from "../data/monitoring";

export const HEALTH_PATH = "/api/health";

/**
 * The public uptime answer: is the Worker up and can it reach D1? Says
 * nothing else about the app. worker.ts answers GET /api/health with this
 * before the Next.js app is loaded, so a slow or broken page render cannot
 * make the health check slow or fail; src/app/api/health/route.ts serves the
 * same answer under `next dev`.
 *
 * Server-Timing splits the time: "db" is the D1 round trip and "app" all the
 * time spent in the Worker. A checker's total minus "app" is network time.
 */
export async function healthResponse(
  env: Pick<CloudflareEnv, "DB" | "CF_VERSION_METADATA">,
  startedAt: number = Date.now(),
  method = "GET",
): Promise<Response> {
  const db = await checkDatabase({ db: databaseFor(env.DB) });
  const body = JSON.stringify({
    status: db.ok ? "ok" : "error",
    db: db.ok ? "ok" : "error",
    timestamp: new Date().toISOString(),
    version: env.CF_VERSION_METADATA?.id ?? "unknown",
  });
  const app = Math.max(0, Date.now() - startedAt);
  return new Response(method === "HEAD" ? null : body, {
    status: db.ok ? 200 : 503,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "server-timing": `db;dur=${db.ms};desc="D1 select 1", app;dur=${app};desc="Worker total"`,
    },
  });
}
