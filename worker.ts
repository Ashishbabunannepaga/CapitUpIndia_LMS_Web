// The Worker entry point: the Next.js app built by OpenNext, plus the
// Cron Trigger from wrangler.jsonc. It imports the build output, so it is
// left out of tsconfig.json and checked by `wrangler deploy --dry-run` in CI.
import app from "./.open-next/worker.js";

import { HEALTH_PATH, healthResponse } from "./src/server/monitoring/health";
import { requestErrorScope, type RequestErrorScope } from "./src/server/monitoring/request-errors";
import { recordFailedRequest, recordNotFound } from "./src/worker/errors";
import { runScheduled } from "./src/worker/scheduled";

export default {
  async fetch(request, env, ctx) {
    const startedAt = Date.now();
    // The uptime check is answered here, before the Next.js app runs, so it
    // measures the Worker and D1 only (Server-Timing says how long each took).
    if ((request.method === "GET" || request.method === "HEAD") && new URL(request.url).pathname === HEALTH_PATH) {
      return healthResponse(env, startedAt, request.method);
    }

    // Every 5xx, thrown error or error Next.js reports (src/instrumentation.ts)
    // is recorded with its real reason after the response has gone out, so it
    // never slows a page down.
    const scope: RequestErrorScope = { errors: [], settled: false };
    try {
      const response = await requestErrorScope().run(scope, () => app.fetch(request, env, ctx));
      scope.settled = true;
      if (response.status >= 500 || scope.errors.length) ctx.waitUntil(recordFailedRequest(env, request, response.status, scope.errors));
      // Missing pages are counted apart from errors (Admin > System health).
      else if (response.status === 404) ctx.waitUntil(recordNotFound(env, request));
      return response;
    } catch (error) {
      scope.settled = true;
      ctx.waitUntil(recordFailedRequest(env, request, 500, [...scope.errors, error]));
      throw error;
    }
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runScheduled(env, new Date(controller.scheduledTime)));
  },
} satisfies ExportedHandler<CloudflareEnv>;

export { DOQueueHandler, DOShardedTagCache, BucketCachePurge } from "./.open-next/worker.js";
