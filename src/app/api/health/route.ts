import { getCloudflareContext } from "@opennextjs/cloudflare";

import { healthResponse } from "@/server/monitoring/health";

// Public, for uptime checkers (the cron's own check and UptimeRobot). In
// production worker.ts answers this path before Next.js runs; this route is
// the same answer for `next dev` and anything that reaches Next.js directly.
export const dynamic = "force-dynamic";

export async function GET() {
  const startedAt = Date.now();
  const { env } = await getCloudflareContext({ async: true });
  return healthResponse(env, startedAt);
}
