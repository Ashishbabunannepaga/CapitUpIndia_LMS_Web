import { describe, expect, it } from "vitest";

import { isSameOriginRequest } from "../same-origin";

// The policy upload is a route handler, so it checks the Origin itself
// (server actions get Next.js's check).
describe("same-origin check for upload routes", () => {
  const workers = "https://capitup-lms-web.example.workers.dev/leads/5/policy/upload";
  const pub = "https://lms.capitupindia.com";
  const h = (origin?: string) => new Headers(origin ? { origin } : {});

  it("accepts the request's own address and the public address", () => {
    expect(isSameOriginRequest(h("https://capitup-lms-web.example.workers.dev"), workers, pub)).toBe(true);
    expect(isSameOriginRequest(h("https://lms.capitupindia.com"), workers, pub)).toBe(true);
  });

  it("refuses other sites, a missing or null Origin, and junk", () => {
    expect(isSameOriginRequest(h("https://evil.example"), workers, pub)).toBe(false);
    expect(isSameOriginRequest(h(), workers, pub)).toBe(false);
    expect(isSameOriginRequest(h("null"), workers, pub)).toBe(false);
    expect(isSameOriginRequest(h("not a url"), workers, pub)).toBe(false);
    expect(isSameOriginRequest(h("https://lms.capitupindia.com"), workers)).toBe(false);
  });
});
