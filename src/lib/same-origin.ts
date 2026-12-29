// A check for route handlers that change data (server actions get Next.js's
// own). The browser's Origin must be the address the request came in on, or
// the app's public address (lms.capitupindia.com reaches the Worker through
// CloudFront with the workers.dev Host header; see src/lib/app-url.ts).

export function isSameOriginRequest(headers: Headers, requestUrl: string, publicAddress?: string): boolean {
  const origin = headers.get("origin");
  if (!origin || origin === "null") return false;
  let host: string;
  try {
    host = new URL(origin).host;
  } catch {
    return false;
  }
  if (host === new URL(requestUrl).host) return true;
  if (!publicAddress) return false;
  try {
    return host === new URL(publicAddress).host;
  } catch {
    return false;
  }
}
