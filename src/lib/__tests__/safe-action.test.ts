import { redirect } from "next/navigation";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { actionFailureMessage, canAutoRetry, claimAutoRetry, isServerRenderError, isStaleBuildError, safeAction } from "@/lib/safe-action";

describe("safeAction", () => {
  it("passes the action's own result through", async () => {
    await expect(safeAction(async () => ({ ok: true as const }))).resolves.toEqual({ ok: true });
    await expect(safeAction(async () => ({ ok: false as const, error: "No access" }))).resolves.toEqual({
      ok: false,
      error: "No access",
    });
  });

  it("turns a failed call into an error result instead of throwing", async () => {
    const result = await safeAction(async () => {
      throw new Error("An unexpected response was received from the server.");
    });
    expect(result).toEqual({ ok: false, error: "The server did not answer, so nothing was saved. Try again in a moment." });
  });

  it("still lets Next.js redirects through", async () => {
    await expect(safeAction(async () => redirect("/leads/1"))).rejects.toMatchObject({
      digest: expect.stringContaining("NEXT_REDIRECT"),
    });
  });
});

describe("isStaleBuildError", () => {
  it.each([
    'Server Action "7f3a9c" was not found on the server.',
    "Failed to find Server Action. This request might be from an older or newer deployment.",
    "Loading chunk 812 failed.",
    "Failed to fetch dynamically imported module: https://lms.capitupindia.com/_next/static/chunks/a.js",
  ])("spots an old tab after a deploy: %s", (message) => {
    expect(isStaleBuildError(new Error(message))).toBe(true);
    expect(actionFailureMessage(new Error(message))).toMatch(/updated/);
  });

  it("does not treat ordinary failures as a new deploy", () => {
    expect(isStaleBuildError(new Error("Failed to fetch"))).toBe(false);
    expect(isStaleBuildError("boom")).toBe(false);
  });
});

describe("automatic retry of a page the server failed to render", () => {
  const store = new Map<string, string>();
  beforeEach(() => {
    store.clear();
    vi.stubGlobal("sessionStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("retries only errors the server sent (they carry a digest)", () => {
    // The 17 Dec /my-day 500 reached the browser as a digest-only error.
    expect(isServerRenderError(Object.assign(new Error("Minified React error #441"), { digest: "3685467713" }))).toBe(true);
    expect(isServerRenderError(new TypeError("x is undefined"))).toBe(false);
    expect(isServerRenderError(null)).toBe(false);
  });

  it("retries once a minute per tab, so a page that keeps failing shows the error", () => {
    const t = 1_000_000;
    expect(canAutoRetry(t)).toBe(true);
    expect(claimAutoRetry(t)).toBe(true);
    expect(canAutoRetry(t + 1_000)).toBe(false);
    expect(claimAutoRetry(t + 1_000)).toBe(false);
    expect(claimAutoRetry(t + 60_000)).toBe(true);
  });

  it("never retries on its own without session storage", () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    });
    expect(claimAutoRetry()).toBe(false);
  });
});
