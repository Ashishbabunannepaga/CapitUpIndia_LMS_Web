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
 * The first few frames of an error's stack, shortened to "fn (file:line)":
 * "ResponseCache.get (handler.mjs:12:3) < handleResponse (handler.mjs:40:9)".
 * Errors like "This promise was created by a request that has since ended"
 * say nothing about where they came from; the frames do.
 */
export function stackSummary(error: unknown, frames = 6): string | null {
  if (!(error instanceof Error) || typeof error.stack !== "string") return null;
  const lines = error.stack
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("at "))
    .slice(0, frames)
    .map((line) =>
      line
        .slice(3)
        .replace(/^async /, "")
        // Keep the file name, drop the folders: paths are long and say nothing new.
        .replace(/(\(?)[^\s()]*\/([^/\s()]+)(\)?)$/, "$1$2$3"),
    );
  return lines.length ? lines.join(" < ") : null;
}

/**
 * "TypeError: x is undefined (digest 868380113; render /daily/page) at
 * render (page.js:1:200) < ...". The digest is the number shown on the error
 * page and in Cloudflare's logs; the frames say where it was thrown.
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
  const stack = stackSummary(error);
  const text = [where ? `${base} (${where})` : base, stack ? `at ${stack}` : null].filter(Boolean).join(" ");
  return text.slice(0, 1000);
}
