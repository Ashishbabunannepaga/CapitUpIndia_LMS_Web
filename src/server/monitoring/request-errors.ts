import { AsyncLocalStorage } from "node:async_hooks";

// Carries the real reason for a server error from Next.js's onRequestError
// hook (src/instrumentation.ts) to worker.ts, which writes one app_errors row
// per failed request after the response has gone out. Without this, a 500
// was saved with no message: Next.js catches the error and only the
// response status reaches the Worker.
//
// worker.ts and the Next.js build are bundled separately, so the store lives
// on globalThis under a shared symbol rather than in a module variable.

export type RequestErrorScope = {
  /** Reasons reported by onRequestError for this request, oldest first. */
  errors: string[];
  /** True once worker.ts has the response; later errors (a streamed page) are saved by the hook itself. */
  settled: boolean;
};

const KEY = Symbol.for("capitup.lms.requestErrorScope");
type Holder = { [KEY]?: AsyncLocalStorage<RequestErrorScope> };

export function requestErrorScope(): AsyncLocalStorage<RequestErrorScope> {
  const holder = globalThis as Holder;
  holder[KEY] ??= new AsyncLocalStorage<RequestErrorScope>();
  return holder[KEY];
}

type ErrorContext = { routePath?: string; routeType?: string };

/**
 * "TypeError: x is undefined (digest 868380113; render /daily/page)". The
 * digest is the number shown on the error page and in Cloudflare's logs.
 */
export function describeRequestError(error: unknown, context?: ErrorContext): string {
  const base = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const digest = typeof error === "object" && error !== null && "digest" in error ? String((error as { digest: unknown }).digest) : null;
  const where = [
    digest ? `digest ${digest}` : null,
    context?.routeType && context.routePath ? `${context.routeType} ${context.routePath}` : null,
  ]
    .filter(Boolean)
    .join("; ");
  return (where ? `${base} (${where})` : base).slice(0, 1000);
}
