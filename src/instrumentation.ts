import type { Instrumentation } from "next";

import { describeRequestError, requestErrorScope } from "./server/monitoring/request-errors";

// Next.js calls onRequestError for every error it catches on the server (a
// page or layout that throws, a route handler, a server action). It is the
// only place the real reason is visible: the response just says 500 and the
// browser gets a digest number. The reason goes to System health
// (app_errors) through worker.ts; see src/server/monitoring/request-errors.ts.
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  const path = `${request.method} ${request.path.split("?")[0]}`;
  try {
    const text = describeRequestError(error, context);
    // Handed over synchronously, before worker.ts gets the response.
    const scope = requestErrorScope().getStore();
    if (scope && !scope.settled) {
      scope.errors.push(text);
      return;
    }
    // The response already went out (an error while a page streamed), or
    // this is not running under worker.ts: save it here.
    const [{ getCloudflareContext }, { databaseFor }, { recordAppError }] = await Promise.all([
      import("@opennextjs/cloudflare"),
      import("./server/data/context"),
      import("./server/data/monitoring"),
    ]);
    const { env, ctx } = await getCloudflareContext({ async: true });
    const saving = recordAppError({ db: databaseFor(env.DB) }, { source: "server", path, status: null, message: text });
    // Keeps the Worker alive until the row is written, even if Next.js does not wait for this hook.
    ctx.waitUntil(saving);
    await saving;
  } catch (failure) {
    console.error("Could not record a request error.", path, failure instanceof Error ? failure.message : String(failure));
  }
};
