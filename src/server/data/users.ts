import "server-only";

import { and, asc, count, eq, like } from "drizzle-orm";
import { z } from "zod";

import { authAccount, authTwoFactor, authUser, authVerification, profiles } from "../db/schema";
import { assertAdmin, assertTech, isTech, type Actor } from "./actor";
import { auditInsert } from "./audit";
import type { DataContext } from "./context";
import { countBook, handOverBook } from "./leads";
import { AccessDeniedError, InvalidInputError, isTriggerError } from "./errors";

// Team accounts. Ported from the profiles rules in the Supabase migrations:
//   * every active user can see the team list;
//   * a user can change their own display name, nothing else about themselves;
//   * only admins create accounts, change roles, deactivate or reset passwords;
//   * a password an admin set (new account or reset) must be replaced by the
//     user before they can do anything else (must_change_password);
//   * there is always at least one active admin (also a D1 trigger);
//   * the tech team (an ADMIN with is_tech) is managed only by the tech team:
//     a plain admin cannot grant it, or change, disable or reset a tech
//     account, and there is always at least one active tech team member.

const LAST_ADMIN = "The last active admin cannot be removed";
const SETUP_ACTOR_ID = "setup";

const passwordSchema = z
  .string()
  .min(8, "Use at least 8 characters for the password.")
  .max(128, "Use at most 128 characters for the password.");
const fullNameSchema = z
  .string()
  .trim()
  .min(1, "Enter a name.")
  .transform((name) => name.slice(0, 120));

export const newUserSchema = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email("Enter a valid email address.")),
  fullName: fullNameSchema,
  /** TECH = an ADMIN on the tech team (profiles.is_tech). */
  role: z.enum(["ADMIN", "AGENT", "TECH"]).default("AGENT"),
  password: passwordSchema,
});

/** Only the tech team may touch a tech team account. */
function assertCanManage(actor: Actor, member: Pick<TeamMember, "is_tech">): void {
  if (member.is_tech && !isTech(actor)) throw new AccessDeniedError("Only the tech team can change a tech team account.");
}

async function activeTechCount(ctx: DataContext): Promise<number> {
  const [{ n }] = await ctx.db
    .select({ n: count() })
    .from(profiles)
    .where(and(eq(profiles.role, "ADMIN"), eq(profiles.is_tech, true), eq(profiles.is_active, true)));
  return n;
}

const LAST_TECH = "Keep at least one active tech team member.";

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new InvalidInputError(result.error.issues[0]?.message ?? "Check the details.");
  return result.data;
}

export type TeamMember = typeof profiles.$inferSelect;

// Every active user may see the team; `actor` proves the caller was resolved.
export async function listTeam(ctx: DataContext, actor: Actor): Promise<TeamMember[]> {
  void actor;
  return ctx.db.select().from(profiles).orderBy(asc(profiles.full_name));
}

export async function listActiveAgents(ctx: DataContext, actor: Actor): Promise<Pick<TeamMember, "id" | "full_name">[]> {
  void actor;
  const rows = await ctx.db
    .select({ id: profiles.id, full_name: profiles.full_name, role: profiles.role, is_active: profiles.is_active })
    .from(profiles)
    .orderBy(asc(profiles.full_name));
  return rows.filter((r) => r.is_active && r.role === "AGENT").map(({ id, full_name }) => ({ id, full_name }));
}

/** Creates a sign-in account and its profile. Admins only. */
export async function createUser(ctx: DataContext, actor: Actor, input: unknown): Promise<TeamMember> {
  assertAdmin(actor);
  const data = parse(newUserSchema, input);
  if (data.role === "TECH") assertTech(actor);
  const auth = await ctx.auth.$context;

  if (await auth.internalAdapter.findUserByEmail(data.email)) {
    throw new InvalidInputError("Someone on the team already uses that email.");
  }
  const user = await auth.internalAdapter.createUser(
    { email: data.email, name: data.fullName, emailVerified: true },
    { method: "admin" },
  );
  try {
    await auth.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await auth.password.hash(data.password),
    });
    // The first admin chose their own password on /setup; anyone else got
    // theirs from an admin and must replace it.
    const [profile] = await ctx.db
      .insert(profiles)
      .values({
        id: user.id,
        email: data.email,
        full_name: data.fullName,
        role: data.role === "AGENT" ? "AGENT" : "ADMIN",
        is_tech: data.role === "TECH",
        must_change_password: actor.id !== SETUP_ACTOR_ID,
      })
      .returning();
    return profile;
  } catch (error) {
    // D1 has no transaction across these writes; undo the half-made account.
    await auth.internalAdapter.deleteUser(user.id);
    throw error;
  }
}

/**
 * The first account on a new deployment, made an admin. Only works while the
 * team is empty, so it cannot be used to add a second admin later.
 */
export async function createFirstAdmin(ctx: DataContext, input: unknown): Promise<TeamMember> {
  const [{ total }] = await ctx.db.select({ total: count() }).from(profiles);
  if (total > 0) throw new AccessDeniedError("This app is already set up. Ask an admin for an account.");
  const data = parse(newUserSchema, input);
  // Whoever sets the app up runs it, so the first account is the tech team.
  const bootstrap = { id: SETUP_ACTOR_ID, role: "ADMIN", is_tech: true } as Actor;
  return createUser(ctx, bootstrap, { ...data, role: "TECH" });
}

/**
 * Sets a temporary password and signs the user out everywhere; they must
 * choose their own on next sign-in. Admins only.
 */
export async function resetPassword(ctx: DataContext, actor: Actor, userId: string, password: unknown): Promise<void> {
  assertAdmin(actor);
  const value = parse(passwordSchema, password);
  const auth = await ctx.auth.$context;
  assertCanManage(actor, await findMember(ctx, userId));
  await auth.internalAdapter.updatePassword(userId, await auth.password.hash(value));
  await ctx.db.update(profiles).set({ must_change_password: true }).where(eq(profiles.id, userId));
  await auth.internalAdapter.deleteUserSessions(userId);
}

const changeOwnPasswordSchema = z.object({
  currentPassword: z.string().min(1, "Enter your current password."),
  newPassword: passwordSchema,
});

/**
 * The signed-in user replaces their own password. Signs out their other
 * sessions and keeps `keepSessionToken` (the one making this request).
 */
export async function changeOwnPassword(
  ctx: DataContext,
  actor: Actor,
  input: unknown,
  keepSessionToken: string | null,
): Promise<void> {
  const { currentPassword, newPassword } = parse(changeOwnPasswordSchema, input);
  if (currentPassword === newPassword) throw new InvalidInputError("Choose a password different from the current one.");

  const auth = await ctx.auth.$context;
  const account = await ctx.db.query.authAccount.findFirst({
    where: and(eq(authAccount.userId, actor.id), eq(authAccount.providerId, "credential")),
  });
  if (!account?.password || !(await auth.password.verify({ hash: account.password, password: currentPassword }))) {
    throw new InvalidInputError("Your current password is not right.");
  }

  await auth.internalAdapter.updatePassword(actor.id, await auth.password.hash(newPassword));
  await ctx.db.update(profiles).set({ must_change_password: false }).where(eq(profiles.id, actor.id));
  for (const session of await auth.internalAdapter.listSessions(actor.id)) {
    if (session.token !== keepSessionToken) await auth.internalAdapter.deleteSession(session.token);
  }
}

/**
 * What happens to a leaver's leads and open tasks: given to another active
 * team member (`to`, an id), put in the Unassigned pool (`to: null`, open
 * tasks then go to the admin), or left where they are (`skip`, the admin's
 * override: the leads keep the inactive owner and their reminders go to the
 * admins).
 */
export type Handover = { to: string | null } | "skip";

/** Leads and open tasks someone holds, for the Team page's "disable" prompt. Admins only. */
export async function offboardingSummary(ctx: DataContext, actor: Actor, userId: string) {
  assertAdmin(actor);
  await findMember(ctx, userId);
  return countBook(ctx, actor, userId);
}

/**
 * Disables an account after handing over what they hold (see Handover), so
 * nothing is stranded with someone who can no longer sign in. Admins only.
 * Returns what moved.
 */
export async function deactivateUser(
  ctx: DataContext,
  actor: Actor,
  userId: string,
  handover: Handover,
): Promise<{ leads: number; tasks: number }> {
  assertAdmin(actor);
  const member = await findMember(ctx, userId);
  if (userId === actor.id) throw new AccessDeniedError("You can't disable your own account.");
  assertCanManage(actor, member);
  if (!member.is_active) return { leads: 0, tasks: 0 };
  if (member.is_tech && (await activeTechCount(ctx)) <= 1) throw new AccessDeniedError(LAST_TECH);
  // Refuse before moving anything if this would remove the last admin.
  if (member.role === "ADMIN") {
    const [{ admins }] = await ctx.db
      .select({ admins: count() })
      .from(profiles)
      .where(and(eq(profiles.role, "ADMIN"), eq(profiles.is_active, true)));
    if (admins <= 1) throw new AccessDeniedError("Keep at least one active admin.");
  }
  const moved = handover === "skip" ? { leads: 0, tasks: 0 } : await handOverBook(ctx, actor, userId, handover.to);
  await applyActive(ctx, userId, false);
  return moved;
}

/**
 * Activates or deactivates an account. Deactivating signs them out, and is
 * refused while they still hold leads or open tasks: use deactivateUser to
 * hand those over (or skip on purpose). Admins only.
 */
export async function setActive(ctx: DataContext, actor: Actor, userId: string, active: boolean): Promise<void> {
  assertAdmin(actor);
  const member = await findMember(ctx, userId);
  assertCanManage(actor, member);
  if (!active && member.is_tech && member.is_active && (await activeTechCount(ctx)) <= 1) throw new AccessDeniedError(LAST_TECH);
  if (!active) {
    const book = await countBook(ctx, actor, userId);
    if (book.leads > 0 || book.tasks > 0) {
      throw new InvalidInputError(
        `Reassign their ${book.leads} lead${book.leads === 1 ? "" : "s"} and ${book.tasks} open task${book.tasks === 1 ? "" : "s"} first, or skip on purpose.`,
      );
    }
  }
  await applyActive(ctx, userId, active);
}

async function applyActive(ctx: DataContext, userId: string, active: boolean): Promise<void> {
  try {
    await ctx.db.update(profiles).set({ is_active: active }).where(eq(profiles.id, userId));
  } catch (error) {
    if (isTriggerError(error, LAST_ADMIN)) throw new AccessDeniedError("Keep at least one active admin.");
    throw error;
  }
  if (!active) await (await ctx.auth.$context).internalAdapter.deleteUserSessions(userId);
}

export async function setRole(ctx: DataContext, actor: Actor, userId: string, role: unknown): Promise<void> {
  assertAdmin(actor);
  const value = parse(z.enum(["ADMIN", "AGENT", "TECH"], "Pick a role."), role);
  const member = await findMember(ctx, userId);
  assertCanManage(actor, member);
  if (value === "TECH") assertTech(actor);
  if (member.is_tech && value !== "TECH" && member.is_active && (await activeTechCount(ctx)) <= 1) {
    throw new AccessDeniedError(LAST_TECH);
  }
  try {
    await ctx.db
      .update(profiles)
      .set({ role: value === "AGENT" ? "AGENT" : "ADMIN", is_tech: value === "TECH" })
      .where(eq(profiles.id, userId));
  } catch (error) {
    if (isTriggerError(error, LAST_ADMIN)) throw new AccessDeniedError("Keep at least one active admin.");
    throw error;
  }
}

/** Display name: users may change their own; admins anyone's. */
export async function renameUser(ctx: DataContext, actor: Actor, userId: string, fullName: unknown): Promise<void> {
  if (actor.id !== userId) assertAdmin(actor);
  const value = parse(fullNameSchema, fullName);
  const member = await findMember(ctx, userId);
  if (actor.id !== userId) assertCanManage(actor, member);
  await ctx.db.update(profiles).set({ full_name: value }).where(eq(profiles.id, userId));
}

async function findMember(ctx: DataContext, userId: string): Promise<TeamMember> {
  const member = await ctx.db.query.profiles.findFirst({ where: eq(profiles.id, userId) });
  if (!member) throw new InvalidInputError("That team member does not exist.");
  return member;
}

// --- Two-step sign-in (audit R11) --------------------------------------------
//
// Admins must sign in with a password and a code from an authenticator app.
// Agents may switch it on for themselves. An admin who loses their phone uses
// a backup code, or another admin resets it on Team.

/** Whether this person must have two-step sign-in before using the app. */
export function twoFactorRequired(actor: Pick<Actor, "role">): boolean {
  return actor.role === "ADMIN";
}

/** Whether two-step sign-in is switched on for this user. */
export async function hasTwoFactor(ctx: DataContext, userId: string): Promise<boolean> {
  const row = await ctx.db.query.authUser.findFirst({ columns: { twoFactorEnabled: true }, where: eq(authUser.id, userId) });
  return Boolean(row?.twoFactorEnabled);
}

/** Ids of the team members who have two-step sign-in on. Admins only. */
export async function listTwoFactorUsers(ctx: DataContext, actor: Actor): Promise<Set<string>> {
  assertAdmin(actor);
  const rows = await ctx.db.select({ id: authUser.id }).from(authUser).where(eq(authUser.twoFactorEnabled, true));
  return new Set(rows.map((r) => r.id));
}

/**
 * Switches another person's two-step sign-in off (lost phone) and signs them
 * out everywhere. An admin will be asked to set it up again at next sign-in.
 * Admins only, and not on their own account.
 */
export async function resetTwoFactor(ctx: DataContext, actor: Actor, userId: string): Promise<void> {
  assertAdmin(actor);
  if (actor.id === userId) throw new AccessDeniedError("Ask another admin to reset your two-step sign-in.");
  assertCanManage(actor, await findMember(ctx, userId));
  await ctx.db.batch([
    ctx.db.update(authUser).set({ twoFactorEnabled: false, updatedAt: new Date() }).where(eq(authUser.id, userId)),
    ctx.db.delete(authTwoFactor).where(eq(authTwoFactor.userId, userId)),
    // Remembered devices stop skipping the code.
    ctx.db.delete(authVerification).where(and(eq(authVerification.value, userId), like(authVerification.identifier, "trust-device-%"))),
    auditInsert(ctx, actor, "user", userId, "UPDATE", { two_factor_enabled: true }, { two_factor_enabled: false, reason: "two-step sign-in reset" }),
  ]);
  await (await ctx.auth.$context).internalAdapter.deleteUserSessions(userId);
}
