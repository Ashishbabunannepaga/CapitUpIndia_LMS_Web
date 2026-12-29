import "server-only";

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { nextCookies } from "better-auth/next-js";
import { twoFactor } from "better-auth/plugins/two-factor";
import { drizzle } from "drizzle-orm/d1";

import * as schema from "./db/schema";
import { hashPassword, verifyPassword } from "./password";

// Sign-in for the LMS: email + password, sessions stored in D1. There is no
// public sign-up; admins create accounts (src/server/data/users.ts).
//
// Being signed in is not the same as having access: a deactivated user keeps
// a valid session until it is revoked, so always go through getActor()
// (src/server/data/actor.ts), which also checks the profile.

export type AuthEnv = Pick<CloudflareEnv, "BETTER_AUTH_SECRET" | "BETTER_AUTH_URL">;

// Building a Better Auth instance (its endpoints, schema and plugins) costs
// a few milliseconds of CPU, so one instance per D1 binding and config is
// reused across the isolate's requests.
//
// But an instance carries a startup promise (`$context`) that every API call,
// getSession included, awaits. On Workers a promise belongs to the request
// that created it: if that request ends (a closed tab, an aborted prefetch)
// before the promise settles, it never settles, and every later request that
// awaits it fails with "This promise was created by a request that has since
// ended". So an instance is shared only once its startup has finished; until
// then each request builds its own, and the newest one is kept for next time.
type CachedAuth = { auth: ReturnType<typeof buildAuth>; ready: boolean };
const instances = new WeakMap<D1Database, Map<string, CachedAuth>>();

export function createAuth(d1: D1Database, env: AuthEnv) {
  const key = `${env.BETTER_AUTH_SECRET ?? ""}\n${env.BETTER_AUTH_URL ?? ""}`;
  let byConfig = instances.get(d1);
  if (!byConfig) {
    byConfig = new Map();
    instances.set(d1, byConfig);
  }
  const cached = byConfig.get(key);
  if (cached?.ready) return cached.auth;
  const entry: CachedAuth = { auth: buildAuth(d1, env), ready: false };
  byConfig.set(key, entry);
  const configs = byConfig;
  entry.auth.$context.then(
    () => {
      entry.ready = true;
    },
    () => {
      if (configs.get(key) === entry) configs.delete(key);
    },
  );
  return entry.auth;
}

function buildAuth(d1: D1Database, env: AuthEnv) {
  if (!env.BETTER_AUTH_SECRET || env.BETTER_AUTH_SECRET.length < 32) {
    throw new Error("BETTER_AUTH_SECRET must be set to a random string of at least 32 characters.");
  }
  return betterAuth({
    appName: "CapitUp LMS",
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.BETTER_AUTH_URL,
    database: drizzleAdapter(drizzle(d1, { schema }), {
      provider: "sqlite",
      // D1 has no interactive transactions.
      transaction: false,
      schema: {
        user: schema.authUser,
        session: schema.authSession,
        account: schema.authAccount,
        verification: schema.authVerification,
        rateLimit: schema.authRateLimit,
        twoFactor: schema.authTwoFactor,
      },
    }),
    emailAndPassword: {
      enabled: true,
      disableSignUp: true,
      minPasswordLength: 8,
      maxPasswordLength: 128,
      revokeSessionsOnPasswordReset: true,
      // Low-memory hashing for Workers; see src/server/password.ts.
      password: { hash: hashPassword, verify: verifyPassword },
    },
    session: {
      expiresIn: 60 * 60 * 24 * 7,
      updateAge: 60 * 60 * 24,
    },
    rateLimit: {
      enabled: true,
      storage: "database",
      window: 60,
      max: 100,
      customRules: {
        // Password guessing: 5 tries per minute per IP.
        "/sign-in/email": { window: 60, max: 5 },
      },
    },
    advanced: {
      // UUIDs, like the Supabase ids the rest of the app (and the Firebase
      // import) expects.
      database: { generateId: () => crypto.randomUUID() },
      // Better Auth skips its cross-site checks when NODE_ENV is "test"; keep
      // them on so tests see what production does.
      disableOriginCheck: false,
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    telemetry: { enabled: false },
    plugins: [
      // Two-step sign-in with an authenticator app (audit R11). Required for
      // admins (src/lib/auth.ts); a remembered device skips the code for 30 days.
      twoFactor({
        issuer: "CapitUp LMS",
        twoFactorCookieMaxAge: 10 * 60,
        trustDeviceMaxAge: 30 * 24 * 60 * 60,
        backupCodeOptions: { amount: 10, length: 10 },
      }),
      // Must stay last: writes auth cookies from server actions.
      nextCookies(),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

/** The auth instance for the current request's Worker environment. */
export async function getAuth(): Promise<Auth> {
  const { env } = await getCloudflareContext({ async: true });
  return createAuth(env.DB, env);
}
