import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { createAuth } from "../../auth";

// On Workers a promise belongs to the request that created it. A Better Auth
// instance whose startup promise is still pending must not be handed to
// another request, or a cancelled first request leaves every later sign-in
// failing with "This promise was created by a request that has since ended"
// (System health, /login and /my-day, Dec 2026).

const env = { BETTER_AUTH_SECRET: "cache-test-secret-".padEnd(48, "x"), BETTER_AUTH_URL: "http://localhost:3000" };
const binding = () => ({}) as unknown as D1Database;

describe("auth instance reuse", () => {
  it("does not share an instance until its startup has settled", async () => {
    const d1 = binding();
    const first = createAuth(d1, env);
    // A second request while the first instance is still starting gets its own.
    const second = createAuth(d1, env);
    expect(second).not.toBe(first);

    await second.$context;
    await Promise.resolve();
    // Once settled, the newest instance is reused.
    expect(createAuth(d1, env)).toBe(second);
    expect(createAuth(d1, env)).toBe(second);
  });

  it("keeps separate instances per config", async () => {
    const d1 = binding();
    const a = createAuth(d1, env);
    await a.$context;
    await Promise.resolve();
    const b = createAuth(d1, { ...env, BETTER_AUTH_URL: "http://example.test" });
    expect(b).not.toBe(a);
    expect(createAuth(d1, env)).toBe(a);
  });
});
