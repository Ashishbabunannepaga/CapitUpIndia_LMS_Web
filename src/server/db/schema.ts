import { sql } from "drizzle-orm";
import { blob, check, index, integer, primaryKey, real, sqliteTable, text, uniqueIndex, type AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import { ITEM_SOURCES, LABEL_COLORS, LABEL_NAME_MAX, ITEM_CLIENT_MAX, ITEM_NOTE_MAX, MOODS, SUMMARY_MAX, UPDATE_STATUSES, WORK_STAGES } from "../../lib/daily-update-vocab";

// D1 (SQLite) schema. Ported from the old Supabase migrations (see git history
// before the Cloudflare move); their comments explained the business rules. Differences from Postgres:
//   * Enums are text columns with CHECK constraints.
//   * Timestamps are ISO-8601 UTC strings ("2026-10-09T10:00:00.000Z"), the
//     same shape the app already passes around, and they sort correctly.
//   * Nothing here knows who the user is. Who can read or change what is
//     enforced in src/server/data, the only code allowed to query D1.
//   * client_name_normalized is written by the data layer with
//     normalizeCompanyName() (SQLite cannot call it from a generated column).

export const USER_ROLES = ["ADMIN", "AGENT"] as const;
export const LEAD_TYPES = ["New", "Renewal", "Rollover"] as const;
export const BUSINESS_TYPES = ["Corporate", "Retail"] as const;
/** "Not Specified" (the default) is for leads whose product is not known yet. */
export const POLICY_PRODUCTS = ["Not Specified", "Health", "Fire or Property", "Life", "Motor", "Liability", "Travel", "Marine", "Credit"] as const;
/** What the original `policy_product` column allows (see `leads.policy_product`). */
const LEGACY_POLICY_PRODUCTS = ["Health", "Fire or Property", "Life", "Motor", "Liability", "Travel", "Marine", "Credit"] as const;
/**
 * The pipeline (migration 0012). Closed Won is a client with us, new or
 * renewed ("Renewed" was folded into it); it is reached by uploading and
 * confirming the policy, and until then a closed deal is Closed Awaiting
 * Policy. Auto Renewed is retail term life that renews itself every year.
 */
export const LEAD_STATUSES = [
  "Prospect",
  "Quoted",
  "Follow-up",
  "Closed Awaiting Policy",
  "Closed Won",
  "Auto Renewed",
  "Closed Lost",
] as const;
/** What the `lead_status` column (migrations 0011 to 0012) allows. */
const LEAD_STATUSES_0011 = ["Prospect", "Quoted", "Follow-up", "Closed Won", "Renewed", "Closed Lost"] as const;
/**
 * What the original `status` column's CHECK allows (see `leads.status`). It
 * has no "Renewed", and SQLite changes a CHECK only by rebuilding the table,
 * which on D1 deletes every event and note.
 */
const LEGACY_LEAD_STATUSES = ["Prospect", "Quoted", "Active Client", "Follow-up", "Closed Won", "Closed Lost"] as const;
/** Whether a won or renewed policy has reached CapitUp yet (lead_transactions). */
export const POLICY_DOC_STATUSES = ["Policy Received", "Policy Yet to Receive"] as const;
/** What one policy year was: the first win, a later year's renewal, or a term life policy renewing itself. */
export const POLICY_CYCLE_KINDS = ["won", "renewal", "auto_renewed"] as const;
/**
 * How a policy year was checked: `pending` (uploaded, not confirmed yet),
 * `verified` (the policy matched), `differences` (confirmed despite
 * differences), `manual` (confirmed without an AI reading) or `not_checked`
 * (entered before policy checks existed, or logged by the system).
 */
export const POLICY_VERIFICATIONS = ["pending", "verified", "differences", "manual", "not_checked"] as const;
export const EVENT_KINDS = ["task", "meeting"] as const; // Mirrored in src/lib/domain.ts.
/** Labels agents put on leads; admins filter by them. Mirrored in src/lib/domain.ts. */
export const LEAD_TAGS = ["Hot", "VIP", "Price sensitive", "Referral", "Cold"] as const;
/** Where a lead came from (chosen on create; import and card scans set it). Mirrored in src/lib/domain.ts. */
/** What a group of leads is: sister companies, or a family (company_groups.kind). */
export const COMPANY_GROUP_KINDS = ["company", "family"] as const;
export const LEAD_SOURCES = ["WhatsApp", "Referral", "Cold Call", "Walk-in", "Website", "LinkedIn", "Excel Import", "OCR/Card", "Other"] as const;
/** Why a lead was lost (required when it moves to Closed Lost). Mirrored in src/lib/domain.ts. */
export const LOST_REASONS = ["Price", "Competitor", "No Response", "Client Deceased", "Not Interested", "Other"] as const;
/** Task Grid (work_tasks): P1 is urgent, P3 can wait. Mirrored in src/lib/work-tasks.ts. */
export const WORK_TASK_PRIORITIES = ["P1", "P2", "P3"] as const;
export const WORK_TASK_STATUSES = ["todo", "in_progress", "blocked", "done"] as const;
/** `personal`: someone's own to-do, seen only by them. `assigned`: given by one person to another, shared by both (and admins). */
export const WORK_TASK_KINDS = ["personal", "assigned"] as const;
export const AI_FEATURES = ["lead_intake", "card_ocr", "follow_up", "follow_up_rephrase", "bulk_mapping", "policy_ocr", "other"] as const;

const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;
const inList = (values: readonly string[]) => sql.raw(values.map((v) => `'${v.replace(/'/g, "''")}'`).join(", "));
const createdAt = () => text("created_at").notNull().default(now);
const updatedAt = () => text("updated_at").notNull().default(now);
const bool = (name: string) => integer(name, { mode: "boolean" });

// --- Better Auth tables (names and columns follow its Drizzle schema) -------

export const authUser = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: bool("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  // Better Auth two-factor plugin (audit R11): set once an authenticator app is confirmed.
  twoFactorEnabled: bool("two_factor_enabled").default(false),
});

export const authSession = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
  },
  (t) => [index("session_user_idx").on(t.userId)],
);

export const authAccount = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
    refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
    scope: text("scope"),
    password: text("password"),
    createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" }).notNull(),
  },
  (t) => [index("account_user_idx").on(t.userId)],
);

export const authVerification = sqliteTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" }),
});

// Authenticator-app secrets and backup codes (Better Auth two-factor plugin),
// both encrypted with BETTER_AUTH_SECRET. One row per user.
export const authTwoFactor = sqliteTable(
  "two_factor",
  {
    id: text("id").primaryKey(),
    secret: text("secret").notNull(),
    backupCodes: text("backup_codes").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUser.id, { onDelete: "cascade" }),
    verified: bool("verified").default(true),
    failedVerificationCount: integer("failed_verification_count").default(0),
    lockedUntil: integer("locked_until", { mode: "timestamp_ms" }),
  },
  (t) => [index("two_factor_user_idx").on(t.userId), index("two_factor_secret_idx").on(t.secret)],
);

// Sign-in attempts per IP and endpoint (Better Auth rate limiting). Stored in
// D1 so every Worker instance sees the same counts.
export const authRateLimit = sqliteTable("rate_limit", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: integer("last_request").notNull(),
});

// --- App tables ------------------------------------------------------------

export const profiles = sqliteTable(
  "profiles",
  {
    id: text("id")
      .primaryKey()
      .references(() => authUser.id, { onDelete: "cascade" }),
    email: text("email").notNull().unique(),
    full_name: text("full_name").notNull(),
    role: text("role", { enum: USER_ROLES }).notNull().default("AGENT"),
    /**
     * Tech team: an ADMIN who also runs the technical pages (imports, playbooks,
     * task rules, WhatsApp, system health, AI usage...). Plain admins see only
     * the business pages. A flag, not a third role, so D1 never rebuilds
     * profiles (a rebuild cascades through every table that references it).
     */
    is_tech: bool("is_tech").notNull().default(false),
    is_active: bool("is_active").notNull().default(true),
    /** Set when an admin creates the account or resets its password; the user must pick their own before anything else. */
    must_change_password: bool("must_change_password").notNull().default(false),
    /** WhatsApp number for task alerts, digits with country code (91XXXXXXXXXX); set by an admin. */
    whatsapp_phone: text("whatsapp_phone"),
    /** Task alerts also go to WhatsApp (needs whatsapp_phone and the WHATSAPP_* secrets). */
    whatsapp_on: bool("whatsapp_on").notNull().default(false),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [
    index("profiles_role_active_idx").on(t.role, t.is_active),
    check("profiles_full_name_len", sql`length(trim(${t.full_name})) between 1 and 120`),
    check("profiles_role", sql`${t.role} in (${inList(USER_ROLES)})`),
  ],
);

export const leads = sqliteTable(
  "leads",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    client_name: text("client_name").notNull(),
    client_name_normalized: text("client_name_normalized").notNull(),
    /**
     * New, Renewal or Rollover. Stored in `lead_type`: the original `type`
     * column's CHECK allowed only New and Renewal, and SQLite can only change a
     * CHECK by rebuilding the table, which on D1 cascades and deletes every
     * event and note. So the type moved to a new column (migration 0006).
     */
    type: text("lead_type", { enum: LEAD_TYPES }).notNull().default("New"),
    /** Unused since migration 0006 (see `type`). Kept because dropping it needs a table rebuild. */
    legacy_type: text("type", { enum: ["New", "Renewal"] }).notNull().default("New"),
    business_type: text("business_type", { enum: BUSINESS_TYPES }).notNull().default("Corporate"),
    /**
     * The policy product, "Not Specified" until someone knows it. Stored in
     * `product`: the original `policy_product` column's CHECK has no "Not
     * Specified", and changing a CHECK means a table rebuild that would delete
     * every event and note (migration 0009, same as `type` in 0006).
     */
    policy_product: text("product", { enum: POLICY_PRODUCTS }).notNull().default("Not Specified"),
    /** Unused since migration 0009 (see `policy_product`). Kept because dropping it needs a table rebuild. */
    legacy_policy_product: text("policy_product", { enum: LEGACY_POLICY_PRODUCTS }).notNull().default("Health"),
    sub_product_name: text("sub_product_name").notNull().default(""),
    renewal_date: text("renewal_date"),
    poc_name: text("poc_name").notNull().default(""),
    poc_designation: text("poc_designation").notNull().default("poc"),
    poc_contact_number: text("poc_contact_number").notNull().default(""),
    poc_email_id: text("poc_email_id").notNull().default(""),
    poc2_name: text("poc2_name").notNull().default(""),
    poc2_designation: text("poc2_designation").notNull().default(""),
    poc2_contact_number: text("poc2_contact_number").notNull().default(""),
    poc2_email_id: text("poc2_email_id").notNull().default(""),
    address: text("address").notNull().default(""),
    notes: text("notes").notNull().default(""),
    /**
     * The pipeline status. Stored in `pipeline_status`: the earlier columns'
     * CHECKs lack the current statuses, and changing a CHECK means a table
     * rebuild that would delete every event and note (migration 0012; the
     * same move as 0011, `type` in 0006 and `policy_product` in 0009).
     */
    status: text("pipeline_status", { enum: LEAD_STATUSES }).notNull().default("Prospect"),
    /** Unused since migration 0012 (see `status`). Kept because dropping it needs a table rebuild. */
    legacy_lead_status: text("lead_status", { enum: LEAD_STATUSES_0011 }).notNull().default("Prospect"),
    /** Unused since migration 0011 (see `status`). Kept because dropping it needs a table rebuild. */
    legacy_status: text("status", { enum: LEGACY_LEAD_STATUSES }).notNull().default("Prospect"),
    /** When the status last changed (null: not since migration 0012). */
    status_changed_at: text("status_changed_at"),
    /**
     * The client's permanent number, given the first time the lead becomes
     * Closed Won or Auto Renewed and never reused. The client code is
     * CAP-CLI-<policy year>-<number> (src/lib/codes.ts).
     */
    client_no: integer("client_no"),
    /** The current client code (this policy year's); each year's code stays on its lead_transactions row. */
    client_code: text("client_code"),
    assigned_agent_id: text("assigned_agent_id").references(() => profiles.id, { onDelete: "set null" }),
    assigned_at: text("assigned_at"),
    is_duplicate: bool("is_duplicate").notNull().default(false),
    duplicate_label: text("duplicate_label").notNull().default(""),
    duplicate_resolved_at: text("duplicate_resolved_at"),
    duplicate_resolved_by: text("duplicate_resolved_by").references(() => profiles.id, { onDelete: "set null" }),
    visiting_card_path: text("visiting_card_path"),
    /** The insurer's relationship manager for this account (name, phone), so agents know whom to ask for details. */
    relationship_manager: text("relationship_manager").notNull().default(""),
    /** The capitupindia.com/office call request this lead was handed over from, if any. */
    office_lead_id: text("office_lead_id"),
    /** The CapitUp app user this lead was handed over from (they opted in to be contacted), if any. */
    app_user_id: text("app_user_id"),
    // Added in migration 0012 with ADD COLUMN only (a CHECK on `leads` would
    // need a table rebuild, which on D1 deletes every event and note), so the
    // allowed values are enforced in src/server/data/leads.ts.
    /** Where the lead came from (LEAD_SOURCES); "" for leads made before it existed. */
    lead_source: text("lead_source", { enum: ["", ...LEAD_SOURCES] }).notNull().default(""),
    /** Why it was lost (LOST_REASONS); set only while the status is Closed Lost. */
    lost_reason: text("lost_reason", { enum: ["", ...LOST_REASONS] }).notNull().default(""),
    /** Free text with the lost reason (required for "Other"). */
    lost_reason_detail: text("lost_reason_detail").notNull().default(""),
    /** Premium in rupees (quoted or written), when known. */
    premium_inr: real("premium_inr"),
    insurer_name: text("insurer_name").notNull().default(""),
    policy_number: text("policy_number").notNull().default(""),
    /**
     * Policy cards of one company (migration 0025): every card of the company
     * carries the id of its first card, so one client can hold GMC, GPA, WC...
     * as separate cards, each with its own renewal date, status and policy
     * history. Null while the company has only one card. No foreign key: the
     * first card can be deleted and the others still belong together.
     */
    account_id: integer("account_id"),
    /** The group of sister companies this company belongs to (company_groups), if any. */
    company_group_id: integer("company_group_id").references((): AnySQLiteColumn => companyGroups.id, { onDelete: "set null" }),
    created_by: text("created_by").references(() => profiles.id, { onDelete: "set null" }),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [
    // One LMS lead per office call request (NULLs do not clash).
    uniqueIndex("leads_office_lead_id_idx").on(t.office_lead_id),
    // One LMS lead per app user (NULLs do not clash).
    uniqueIndex("leads_app_user_id_idx").on(t.app_user_id),
    index("leads_client_name_normalized_idx").on(t.client_name_normalized),
    index("leads_renewal_date_idx").on(t.renewal_date),
    index("leads_assigned_pipeline_status_idx").on(t.assigned_agent_id, t.status),
    index("leads_pipeline_status_idx").on(t.status),
    uniqueIndex("leads_client_no_idx").on(t.client_no),
    index("leads_client_code_idx").on(t.client_code),
    index("leads_created_at_idx").on(t.created_at),
    index("leads_updated_at_idx").on(t.updated_at),
    index("leads_duplicate_idx").on(t.is_duplicate),
    index("leads_account_idx").on(t.account_id),
    index("leads_company_group_idx").on(t.company_group_id),
    check("leads_client_name_len", sql`length(trim(${t.client_name})) between 1 and 300`),
    check("leads_type", sql`${t.legacy_type} in ('New', 'Renewal')`),
    check("leads_lead_type", sql`${t.type} in (${inList(LEAD_TYPES)})`),
    check("leads_business_type", sql`${t.business_type} in (${inList(BUSINESS_TYPES)})`),
    check("leads_policy_product", sql`${t.legacy_policy_product} in (${inList(LEGACY_POLICY_PRODUCTS)})`),
    check("leads_product", sql`${t.policy_product} in (${inList(POLICY_PRODUCTS)})`),
    check("leads_status", sql`${t.legacy_status} in (${inList(LEGACY_LEAD_STATUSES)})`),
    check("leads_lead_status", sql`${t.legacy_lead_status} in (${inList(LEAD_STATUSES_0011)})`),
    check("leads_pipeline_status", sql`${t.status} in (${inList(LEAD_STATUSES)})`),
    check("leads_renewal_date", sql`${t.renewal_date} is null or coalesce(${t.renewal_date} = date(${t.renewal_date}), 0)`),
    check("leads_sub_product_len", sql`length(${t.sub_product_name}) <= 200`),
    check("leads_poc_name_len", sql`length(${t.poc_name}) <= 120 and length(${t.poc2_name}) <= 120`),
    check("leads_poc_designation_len", sql`length(${t.poc_designation}) <= 120 and length(${t.poc2_designation}) <= 120`),
    check("leads_poc_phone_len", sql`length(${t.poc_contact_number}) <= 32 and length(${t.poc2_contact_number}) <= 32`),
    check(
      "leads_poc_email",
      sql`(${t.poc_email_id} = '' or ${t.poc_email_id} glob '?*@?*.?*') and (${t.poc2_email_id} = '' or ${t.poc2_email_id} glob '?*@?*.?*')`,
    ),
    check("leads_address_len", sql`length(${t.address}) <= 1000`),
    check("leads_notes_len", sql`length(${t.notes}) <= 20000`),
    check("leads_relationship_manager_len", sql`length(${t.relationship_manager}) <= 200`),
  ],
);

/**
 * A group of sister companies under one parent (migration 0025), for example
 * Navami Ventures, Nivaas, Essen and Susan under Navanavami Consulting. Leads
 * point at their group (leads.company_group_id); `main_lead_id` is the parent
 * company's own lead when it is in the CRM too.
 */
export const companyGroups = sqliteTable(
  "company_groups",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    name_normalized: text("name_normalized").notNull(),
    main_lead_id: integer("main_lead_id").references((): AnySQLiteColumn => leads.id, { onDelete: "set null" }),
    /**
     * "company": sister companies under a parent. "family": relatives (a
     * retail family, or a family that owns several companies). Checked in
     * src/server/data/company-groups.ts, not by a CHECK constraint, so adding
     * it stayed a plain ADD COLUMN (no table rebuild).
     */
    kind: text("kind", { enum: COMPANY_GROUP_KINDS }).notNull().default("company"),
    created_by: text("created_by").references(() => profiles.id, { onDelete: "set null" }),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [
    uniqueIndex("company_groups_name_idx").on(t.name_normalized),
    check("company_groups_name_len", sql`length(trim(${t.name})) between 1 and 200`),
  ],
);

/**
 * A small, compressed copy of each visiting card (resized in the browser),
 * kept in D1 so the lead page can show it instantly. The full photo stays in
 * R2 under the same path. Rows are read only through src/server/data/cards.ts.
 */
export const visitingCardPreviews = sqliteTable(
  "visiting_card_previews",
  {
    path: text("path").primaryKey(),
    mime: text("mime").notNull(),
    data: blob("data", { mode: "buffer" }).notNull(),
    byte_size: integer("byte_size").notNull(),
    created_by: text("created_by").references(() => profiles.id, { onDelete: "set null" }),
    created_at: createdAt(),
  },
  (t) => [
    check("visiting_card_previews_mime", sql`${t.mime} in ('image/jpeg', 'image/png', 'image/webp')`),
    check("visiting_card_previews_size", sql`${t.byte_size} between 1 and 307200`),
  ],
);

export const events = sqliteTable(
  "events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    lead_id: integer("lead_id").references(() => leads.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    event_timestamp: text("event_timestamp").notNull(),
    notes: text("notes").notNull().default(""),
    /** What someone planned: a task (call, send a quote) or a meeting. Renewal milestones are tasks. */
    kind: text("kind", { enum: EVENT_KINDS }).notNull().default("task"),
    milestone: text("milestone"),
    is_completed: bool("is_completed").notNull().default(false),
    completed_at: text("completed_at"),
    is_system_generated: bool("is_system_generated").notNull().default(false),
    is_background_reminder: bool("is_background_reminder").notNull().default(false),
    reminder_sent_at: text("reminder_sent_at"),
    assigned_agent_id: text("assigned_agent_id").references(() => profiles.id, { onDelete: "set null" }),
    created_by: text("created_by").references(() => profiles.id, { onDelete: "set null" }),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [
    uniqueIndex("events_lead_milestone_key")
      .on(t.lead_id, t.milestone)
      .where(sql`${t.is_system_generated} = 1`),
    index("events_agent_time_idx").on(t.assigned_agent_id, t.event_timestamp),
    index("events_lead_idx").on(t.lead_id),
    index("events_pending_reminders_idx")
      .on(t.event_timestamp)
      .where(sql`${t.is_background_reminder} = 1 and ${t.reminder_sent_at} is null`),
    // Tasks and meetings still to remind (deliverTaskReminders, every minute).
    index("events_pending_task_reminders_idx")
      .on(t.event_timestamp)
      .where(sql`${t.is_system_generated} = 0 and ${t.is_completed} = 0 and ${t.reminder_sent_at} is null`),
    check("events_title_len", sql`length(trim(${t.title})) between 1 and 300`),
    check("events_notes_len", sql`length(${t.notes}) <= 5000`),
    check("events_kind", sql`${t.kind} in (${inList(EVENT_KINDS)})`),
    check(
      "events_system_milestone",
      sql`not ${t.is_system_generated} or (${t.lead_id} is not null and ${t.milestone} is not null)`,
    ),
  ],
);

export const leadNotes = sqliteTable(
  "lead_notes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    lead_id: integer("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    agent_id: text("agent_id").references(() => profiles.id, { onDelete: "set null" }),
    agent_name: text("agent_name").notNull(),
    content: text("content").notNull(),
    created_at: createdAt(),
    /** When the note was last edited (null: never). The writer's name and time stay as written. */
    edited_at: text("edited_at"),
  },
  (t) => [
    index("lead_notes_lead_idx").on(t.lead_id, t.created_at),
    index("lead_notes_created_idx").on(t.created_at),
    check("lead_notes_content_len", sql`length(trim(${t.content})) between 1 and 5000`),
  ],
);

/**
 * Labels on a lead ("Hot", "VIP", ...), one row per tag. A separate table so
 * adding it did not touch `leads` (changing that table means a rebuild that
 * deletes every event and note on D1).
 */
/**
 * Co-owners of a lead besides leads.assigned_agent_id. Every owner is equal:
 * each sees and works the lead, gets its renewal reminders and counts it in
 * their numbers. assigned_agent_id stays the first owner (null = unassigned,
 * and then this table has no rows for the lead); the data layer keeps a
 * co-owner out of this table when they are the first owner.
 */
export const leadOwners = sqliteTable(
  "lead_owners",
  {
    lead_id: integer("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    user_id: text("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    added_by: text("added_by").references(() => profiles.id, { onDelete: "set null" }),
    created_at: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.lead_id, t.user_id] }), index("lead_owners_user_idx").on(t.user_id, t.lead_id)],
);

export const leadTags = sqliteTable(
  "lead_tags",
  {
    lead_id: integer("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    tag: text("tag", { enum: LEAD_TAGS }).notNull(),
    created_by: text("created_by").references(() => profiles.id, { onDelete: "set null" }),
    created_at: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.lead_id, t.tag] }),
    index("lead_tags_tag_idx").on(t.tag, t.lead_id),
    check("lead_tags_tag", sql`${t.tag} in (${inList(LEAD_TAGS)})`),
  ],
);

/**
 * Policy history: one row per policy year of a client (the first win, each
 * renewal, each auto-renewal), so every year keeps its own dates, premium,
 * client code and policy copy (shown on the lead's Policy history tab). The
 * policy file sits in the private R2 bucket under `policy_doc_path`; it is
 * read only through src/server/data/transactions.ts, for someone who can see
 * the lead. Columns from `policy_end_date` on came in migration 0012.
 */
export const leadTransactions = sqliteTable(
  "lead_transactions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    lead_id: integer("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    transaction_date: text("transaction_date").notNull(),
    policy_start_date: text("policy_start_date"),
    policy_status: text("policy_status", { enum: POLICY_DOC_STATUSES }).notNull().default("Policy Yet to Receive"),
    policy_doc_path: text("policy_doc_path"),
    policy_doc_name: text("policy_doc_name").notNull().default(""),
    policy_doc_mime: text("policy_doc_mime"),
    created_by: text("created_by").references(() => profiles.id, { onDelete: "set null" }),
    updated_by: text("updated_by").references(() => profiles.id, { onDelete: "set null" }),
    created_at: createdAt(),
    updated_at: updatedAt(),
    policy_end_date: text("policy_end_date"),
    premium: real("premium"),
    sum_insured: real("sum_insured"),
    insurer: text("insurer").notNull().default(""),
    policy_number: text("policy_number").notNull().default(""),
    product: text("product"),
    kind: text("kind", { enum: POLICY_CYCLE_KINDS }).notNull().default("won"),
    verification: text("verification", { enum: POLICY_VERIFICATIONS }).notNull().default("not_checked"),
    /** This policy year's client code (CAP-CLI-<year>-<number>), set when the year is confirmed. */
    client_code: text("client_code"),
    /** What the AI read from the policy (JSON), kept so the checks can be re-run and audited. */
    extracted: text("extracted", { mode: "json" }),
    /** The checks of the policy against the lead and the agent's entries (JSON), as confirmed. */
    checks: text("checks", { mode: "json" }),
    /** The lead's renewal date before this year was confirmed, and the one it moved to. */
    previous_renewal_date: text("previous_renewal_date"),
    next_renewal_date: text("next_renewal_date"),
    confirmed_at: text("confirmed_at"),
    confirmed_by: text("confirmed_by").references(() => profiles.id, { onDelete: "set null" }),
  },
  (t) => [
    index("lead_transactions_lead_idx").on(t.lead_id, t.transaction_date),
    index("lead_transactions_client_code_idx").on(t.client_code),
    index("lead_transactions_start_idx").on(t.policy_start_date),
    check("lead_transactions_dates", sql`${t.transaction_date} = date(${t.transaction_date}) and (${t.policy_start_date} is null or ${t.policy_start_date} = date(${t.policy_start_date}))`),
    check("lead_transactions_policy_status", sql`${t.policy_status} in (${inList(POLICY_DOC_STATUSES)})`),
    check("lead_transactions_doc_name_len", sql`length(${t.policy_doc_name}) <= 200`),
    check("lead_transactions_doc_mime", sql`${t.policy_doc_mime} is null or ${t.policy_doc_mime} in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')`),
    check("lead_transactions_end_date", sql`${t.policy_end_date} is null or ${t.policy_end_date} = date(${t.policy_end_date})`),
    check("lead_transactions_premium", sql`${t.premium} is null or ${t.premium} >= 0`),
    check("lead_transactions_sum_insured", sql`${t.sum_insured} is null or ${t.sum_insured} >= 0`),
    check("lead_transactions_insurer_len", sql`length(${t.insurer}) <= 200`),
    check("lead_transactions_policy_number_len", sql`length(${t.policy_number}) <= 100`),
    check("lead_transactions_kind", sql`${t.kind} in (${inList(POLICY_CYCLE_KINDS)})`),
    check("lead_transactions_verification", sql`${t.verification} in (${inList(POLICY_VERIFICATIONS)})`),
  ],
);

/** Every Call, WhatsApp and Email button press on a lead, so admins can see who followed up and when. */
export const leadContactLogs = sqliteTable(
  "lead_contact_logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    lead_id: integer("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    agent_id: text("agent_id").references(() => profiles.id, { onDelete: "set null" }),
    agent_name: text("agent_name").notNull(),
    channel: text("channel", { enum: ["call", "whatsapp", "email"] }).notNull(),
    /** True when the message was an AI follow-up draft. */
    with_draft: bool("with_draft").notNull().default(false),
    created_at: createdAt(),
  },
  (t) => [
    index("lead_contact_logs_lead_idx").on(t.lead_id, t.created_at),
    check("lead_contact_logs_channel", sql`${t.channel} in ('call', 'whatsapp', 'email')`),
  ],
);

export const leadNoteReads = sqliteTable(
  "lead_note_reads",
  {
    note_id: integer("note_id")
      .notNull()
      .references(() => leadNotes.id, { onDelete: "cascade" }),
    user_id: text("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    read_at: text("read_at").notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.note_id, t.user_id] }), index("lead_note_reads_user_idx").on(t.user_id)],
);

export const notifications = sqliteTable(
  "notifications",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    user_id: text("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["renewal_reminder", "other"] }).notNull(),
    title: text("title").notNull(),
    body: text("body").notNull().default(""),
    lead_id: integer("lead_id").references(() => leads.id, { onDelete: "cascade" }),
    event_id: integer("event_id").references(() => events.id, { onDelete: "set null" }),
    /** A Task Grid task the notification is about (migration 0014); the bell links to its thread. */
    task_id: integer("task_id").references(() => workTasks.id, { onDelete: "cascade" }),
    milestone: text("milestone"),
    created_at: createdAt(),
    read_at: text("read_at"),
    /** When the cron pushed it to the person's browsers (or decided there was nothing to push to). */
    pushed_at: text("pushed_at"),
    /** When the cron sent it to WhatsApp (or decided not to), and the WhatsApp message id replies point back to. */
    whatsapp_at: text("whatsapp_at"),
    whatsapp_msg_id: text("whatsapp_msg_id"),
    /**
     * Shown in the bell (and pushed to browsers). False for an admin alert
     * routed to WhatsApp only on Admin > Alert recipients (migration 0037).
     */
    in_bell: integer("in_bell", { mode: "boolean" }).notNull().default(true),
    /** An admin alert routed to WhatsApp on Admin > Alert recipients; the WhatsApp cron sends it whatever its title. */
    via_whatsapp: integer("via_whatsapp", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [
    index("notifications_user_idx").on(t.user_id, t.read_at, t.created_at),
    index("notifications_task_idx").on(t.task_id).where(sql`${t.task_id} is not null`),
    index("notifications_whatsapp_idx").on(t.whatsapp_msg_id).where(sql`${t.whatsapp_msg_id} is not null`),
    uniqueIndex("notifications_event_user_key").on(t.event_id, t.user_id),
    check("notifications_kind", sql`${t.kind} in ('renewal_reminder', 'other')`),
    check("notifications_title_len", sql`length(${t.title}) between 1 and 300`),
    check("notifications_body_len", sql`length(${t.body}) <= 2000`),
  ],
);

// --- Task Grid (src/server/data/work-tasks.ts, migration 0014) ---------------
// Work items with a conversation, apart from calendar `events`: an admin gives
// an agent a task and both talk it through in its thread, or anyone keeps
// their own to-do list. New tables only, so nothing touches `leads`.

export const WORK_TASK_REPEATS = ["none", "daily", "weekly", "monthly"] as const;

export const workTasks = sqliteTable(
  "work_tasks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    kind: text("kind", { enum: WORK_TASK_KINDS }).notNull().default("personal"),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    priority: text("priority", { enum: WORK_TASK_PRIORITIES }).notNull().default("P2"),
    status: text("status", { enum: WORK_TASK_STATUSES }).notNull().default("todo"),
    /** When it is due (ISO UTC), or null for no deadline. */
    due_at: text("due_at"),
    assignee_id: text("assignee_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    /** Who created (and, for assigned tasks, gave) it. */
    created_by: text("created_by").references(() => profiles.id, { onDelete: "set null" }),
    /** An agent raised it to an admin (the admin is the assignee), as opposed to an admin giving work. */
    raised: integer("raised", { mode: "boolean" }).notNull().default(false),
    created_by_name: text("created_by_name").notNull().default(""),
    lead_id: integer("lead_id").references(() => leads.id, { onDelete: "set null" }),
    /** When the assignee first opened an assigned task (the giver sees "Seen"). */
    seen_at: text("seen_at"),
    /** Last time an admin nudged the assignee about it. */
    nudged_at: text("nudged_at"),
    /** Due-time reminder ladder: 0 none yet, 1 due soon, 2 due now, 3 overdue nudge, 4 escalated to the giver. */
    reminder_stage: integer("reminder_stage").notNull().default(0),
    /** The due_at the stage above belongs to; a new due time starts the ladder again. */
    reminder_for: text("reminder_for"),
    /** An approval request raised to an admin: pending until they approve or reject it. */
    approval: text("approval", { enum: ["pending", "approved", "rejected"] }),
    approval_note: text("approval_note"),
    /** The admin who decided (profile id; kept as text so it survives their removal). */
    approval_by: text("approval_by"),
    approval_at: text("approval_at"),
    /** Repeats after it is done: the next one is created with the due date moved on. */
    repeat: text("repeat", { enum: WORK_TASK_REPEATS }).notNull().default("none"),
    /** Days it repeats on, ISO weekdays "1,3,5" (1 Monday ... 7 Sunday); "" means every day (daily) or the due date's weekday (weekly). */
    repeat_days: text("repeat_days").notNull().default(""),
    /** Day of the month a monthly task falls on (1-31, short months use their last day); null: the due date's day. */
    repeat_month_day: integer("repeat_month_day"),
    /** A separate reminder before (or after) the due time, sent to the assignee's bell and WhatsApp (ISO UTC). */
    remind_at: text("remind_at"),
    /** The reminder's own text; empty uses the task's title and due time. */
    remind_message: text("remind_message").notNull().default(""),
    /** The remind_at that was last sent, so a new reminder time sends again. */
    remind_sent_for: text("remind_sent_for"),
    /** The assignee paused its reminders until this time (ISO UTC). */
    snoozed_until: text("snoozed_until"),
    completed_at: text("completed_at"),
    last_activity_at: text("last_activity_at").notNull().default(now),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [
    index("work_tasks_assignee_idx").on(t.assignee_id, t.status, t.due_at),
    index("work_tasks_creator_idx").on(t.created_by, t.status),
    index("work_tasks_lead_idx").on(t.lead_id),
    index("work_tasks_remind_idx").on(t.remind_at),
    check("work_tasks_kind", sql`${t.kind} in (${inList(WORK_TASK_KINDS)})`),
    check("work_tasks_priority", sql`${t.priority} in (${inList(WORK_TASK_PRIORITIES)})`),
    check("work_tasks_status", sql`${t.status} in (${inList(WORK_TASK_STATUSES)})`),
    check("work_tasks_title_len", sql`length(trim(${t.title})) between 1 and 200`),
    check("work_tasks_description_len", sql`length(${t.description}) <= 5000`),
  ],
);

/** Free-text labels on a task, stored lower case ("renewal", "health", "docs pending"). */
export const workTaskTags = sqliteTable(
  "work_task_tags",
  {
    task_id: integer("task_id")
      .notNull()
      .references(() => workTasks.id, { onDelete: "cascade" }),
    tag: text("tag").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.task_id, t.tag] }),
    index("work_task_tags_tag_idx").on(t.tag, t.task_id),
    check("work_task_tags_tag_len", sql`length(${t.tag}) between 1 and 30`),
  ],
);

/**
 * A task's thread. `kind` message is something someone wrote (typed or
 * dictated, `via`); `system` is a line the app writes (status changed,
 * reassigned, nudged), so the thread is the task's whole history.
 */
export const workTaskMessages = sqliteTable(
  "work_task_messages",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    task_id: integer("task_id")
      .notNull()
      .references(() => workTasks.id, { onDelete: "cascade" }),
    author_id: text("author_id").references(() => profiles.id, { onDelete: "set null" }),
    author_name: text("author_name").notNull(),
    kind: text("kind", { enum: ["message", "system"] }).notNull().default("message"),
    via: text("via", { enum: ["text", "voice"] }).notNull().default("text"),
    body: text("body").notNull(),
    /** A recorded voice note in R2 (the body holds its transcript), and its length. */
    audio_key: text("audio_key"),
    audio_ms: integer("audio_ms"),
    created_at: createdAt(),
  },
  (t) => [
    index("work_task_messages_task_idx").on(t.task_id, t.id),
    check("work_task_messages_kind", sql`${t.kind} in ('message', 'system')`),
    check("work_task_messages_via", sql`${t.via} in ('text', 'voice')`),
    check("work_task_messages_body_len", sql`length(trim(${t.body})) between 1 and 4000`),
  ],
);

/**
 * Reusable task starters. Everyone keeps their own; admins can share one with
 * the whole team. Picking one fills the New task form (nothing is linked
 * afterwards, so editing a template never changes existing tasks).
 */
export const workTaskTemplates = sqliteTable(
  "work_task_templates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    owner_id: text("owner_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    shared: integer("shared", { mode: "boolean" }).notNull().default(false),
    name: text("name").notNull(),
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    priority: text("priority", { enum: WORK_TASK_PRIORITIES }).notNull().default("P2"),
    /** Comma separated, already normalised. */
    tags: text("tags").notNull().default(""),
    /** Due this many days after the task is created, or null for no deadline. */
    due_in_days: integer("due_in_days"),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [
    index("work_task_templates_owner_idx").on(t.owner_id),
    index("work_task_templates_shared_idx").on(t.shared),
    check("work_task_templates_priority", sql`${t.priority} in (${inList(WORK_TASK_PRIORITIES)})`),
    check("work_task_templates_name_len", sql`length(trim(${t.name})) between 1 and 80`),
    check("work_task_templates_title_len", sql`length(trim(${t.title})) between 1 and 200`),
    check("work_task_templates_description_len", sql`length(${t.description}) <= 5000`),
    check("work_task_templates_due", sql`${t.due_in_days} is null or ${t.due_in_days} between 0 and 365`),
  ],
);

/**
 * Admin-set reminder timings for tasks with a tag (and optionally a priority),
 * in minutes: due soon before the due time, nudge and escalation after it.
 * Tasks without a matching rule use REMINDER_LADDER in task-reminders.ts.
 */
export const taskSlaRules = sqliteTable(
  "task_sla_rules",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    tag: text("tag").notNull(),
    /** Null: any priority. */
    priority: text("priority", { enum: WORK_TASK_PRIORITIES }),
    soon_minutes: integer("soon_minutes").notNull(),
    nudge_minutes: integer("nudge_minutes").notNull(),
    escalate_minutes: integer("escalate_minutes").notNull(),
    created_at: createdAt(),
  },
  (t) => [
    // One rule per tag and priority (a null priority is checked in the data layer).
    uniqueIndex("task_sla_rules_tag_priority").on(t.tag, t.priority),
    check("task_sla_rules_minutes", sql`${t.soon_minutes} between 0 and 10080 and ${t.nudge_minutes} between 5 and 43200 and ${t.escalate_minutes} between 5 and 43200`),
  ],
);

/** Days (IST) when overdue nudges and escalations pause and lateness does not count. Sundays always do. */
export const businessHolidays = sqliteTable("business_holidays", {
  date: text("date").primaryKey(),
  name: text("name").notNull(),
  created_at: createdAt(),
});

/**
 * Renewal playbooks: a chain of steps (day offsets from the renewal date) that
 * becomes Task Grid tasks for the lead's agent as each step's date comes up.
 * Created switched off; an admin turns each one on (Admin > Playbooks).
 */
export const PLAYBOOK_SCOPES = ["any", "Corporate", "Retail"] as const;
export const taskPlaybooks = sqliteTable(
  "task_playbooks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    name: text("name").notNull(),
    /** Which leads it runs for, by business type. */
    applies_to: text("applies_to", { enum: PLAYBOOK_SCOPES }).notNull().default("any"),
    active: integer("active", { mode: "boolean" }).notNull().default(false),
    created_at: createdAt(),
  },
  (t) => [
    check("task_playbooks_name_len", sql`length(trim(${t.name})) between 1 and 80`),
    check("task_playbooks_scope", sql`${t.applies_to} in (${inList(PLAYBOOK_SCOPES)})`),
  ],
);

export const taskPlaybookSteps = sqliteTable(
  "task_playbook_steps",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    playbook_id: integer("playbook_id")
      .notNull()
      .references(() => taskPlaybooks.id, { onDelete: "cascade" }),
    /** Due this many days from the renewal date (negative: before it). */
    day_offset: integer("day_offset").notNull(),
    /** {client} is replaced with the lead's client name. */
    title: text("title").notNull(),
    description: text("description").notNull().default(""),
    priority: text("priority", { enum: WORK_TASK_PRIORITIES }).notNull().default("P2"),
    tags: text("tags").notNull().default(""),
  },
  (t) => [
    index("task_playbook_steps_playbook_idx").on(t.playbook_id, t.day_offset),
    check("task_playbook_steps_offset", sql`${t.day_offset} between -365 and 60`),
    check("task_playbook_steps_title_len", sql`length(trim(${t.title})) between 1 and 200`),
    check("task_playbook_steps_priority", sql`${t.priority} in (${inList(WORK_TASK_PRIORITIES)})`),
  ],
);

/** One row per step, lead and renewal cycle: the task a playbook already created. */
export const playbookTasks = sqliteTable(
  "playbook_tasks",
  {
    step_id: integer("step_id")
      .notNull()
      .references(() => taskPlaybookSteps.id, { onDelete: "cascade" }),
    lead_id: integer("lead_id")
      .notNull()
      .references(() => leads.id, { onDelete: "cascade" }),
    renewal_date: text("renewal_date").notNull(),
    task_id: integer("task_id").references(() => workTasks.id, { onDelete: "set null" }),
    created_at: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.step_id, t.lead_id, t.renewal_date] })],
);

/** How far each person has read a task's thread, for unread badges. */
export const workTaskReads = sqliteTable(
  "work_task_reads",
  {
    task_id: integer("task_id")
      .notNull()
      .references(() => workTasks.id, { onDelete: "cascade" }),
    user_id: text("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    last_read_message_id: integer("last_read_message_id").notNull().default(0),
    read_at: text("read_at").notNull().default(now),
  },
  (t) => [primaryKey({ columns: [t.task_id, t.user_id] }), index("work_task_reads_user_idx").on(t.user_id)],
);

// --- Requests desk (src/server/data/requests.ts) ----------------------------
// A request someone sends the desk owner (the tech lead) from the QR form. The
// work itself is an ordinary assigned work_task, so its thread, status,
// reminders and alerts work as in the Task Grid; this row adds what the queue
// ranks by (kind, urgency, impact) and the approver's (the boss's) decision
// and order. The approver's order beats the computed score.

export const REQUEST_CATEGORIES = ["bug", "feature", "access", "data", "report", "idea", "other"] as const;
export const REQUEST_URGENCIES = ["blocked", "this_week", "whenever"] as const;
export const REQUEST_IMPACTS = ["me", "team", "company", "clients"] as const;
export const REQUEST_SOURCES = ["app", "idea"] as const;
export const REQUEST_DECISIONS = ["pending", "approved", "on_hold", "declined"] as const;

export const workRequests = sqliteTable(
  "work_requests",
  {
    task_id: integer("task_id")
      .primaryKey()
      .references(() => workTasks.id, { onDelete: "cascade" }),
    category: text("category", { enum: REQUEST_CATEGORIES }).notNull().default("other"),
    urgency: text("urgency", { enum: REQUEST_URGENCIES }).notNull().default("whenever"),
    impact: text("impact", { enum: REQUEST_IMPACTS }).notNull().default("me"),
    /** Where it came from: the request form, or the approver's dictated idea. */
    source: text("source", { enum: REQUEST_SOURCES }).notNull().default("app"),
    decision: text("decision", { enum: REQUEST_DECISIONS }).notNull().default("pending"),
    /** The approver's order, 1 first; null leaves it to the score. */
    boss_rank: integer("boss_rank"),
    decision_note: text("decision_note").notNull().default(""),
    /** Who decided (profile id, kept as text so it survives their removal). */
    decided_by: text("decided_by"),
    decided_at: text("decided_at"),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [
    index("work_requests_decision_idx").on(t.decision, t.boss_rank),
    check("work_requests_category", sql`${t.category} in (${inList(REQUEST_CATEGORIES)})`),
    check("work_requests_urgency", sql`${t.urgency} in (${inList(REQUEST_URGENCIES)})`),
    check("work_requests_impact", sql`${t.impact} in (${inList(REQUEST_IMPACTS)})`),
    check("work_requests_source", sql`${t.source} in (${inList(REQUEST_SOURCES)})`),
    check("work_requests_decision", sql`${t.decision} in (${inList(REQUEST_DECISIONS)})`),
    check("work_requests_rank", sql`${t.boss_rank} is null or ${t.boss_rank} >= 1`),
    check("work_requests_note_len", sql`length(${t.decision_note}) <= 500`),
  ],
);

/**
 * Browsers that agreed to push notifications (Web Push). One row per browser;
 * a person signed in on a laptop and a phone has two. Rows are removed when
 * the push service says the subscription is gone (404 or 410).
 */
export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    user_id: text("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull().unique(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    user_agent: text("user_agent").notNull().default(""),
    created_at: createdAt(),
    last_sent_at: text("last_sent_at"),
  },
  (t) => [
    index("push_subscriptions_user_idx").on(t.user_id),
    check("push_subscriptions_endpoint", sql`${t.endpoint} like 'https://%' and length(${t.endpoint}) <= 1000`),
    check("push_subscriptions_keys_len", sql`length(${t.p256dh}) <= 200 and length(${t.auth}) <= 100`),
  ],
);

export const renewalMilestoneOffsets = sqliteTable("renewal_milestone_offsets", {
  milestone: text("milestone").primaryKey(),
  offset_seconds: integer("offset_seconds").notNull(),
  sort_order: integer("sort_order").notNull(),
});

export const aiModelPricing = sqliteTable(
  "ai_model_pricing",
  {
    model_name: text("model_name").primaryKey(),
    display_name: text("display_name").notNull(),
    input_usd_per_million: real("input_usd_per_million").notNull(),
    output_usd_per_million: real("output_usd_per_million").notNull(),
    is_active: bool("is_active").notNull().default(true),
    updated_at: updatedAt(),
    updated_by: text("updated_by").references(() => profiles.id, { onDelete: "set null" }),
  },
  (t) => [check("ai_model_pricing_non_negative", sql`${t.input_usd_per_million} >= 0 and ${t.output_usd_per_million} >= 0`)],
);

export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  // JSON text, as the jsonb column held before.
  value: text("value", { mode: "json" }).notNull(),
  description: text("description").notNull().default(""),
  updated_at: updatedAt(),
  updated_by: text("updated_by").references(() => profiles.id, { onDelete: "set null" }),
});

export const aiUsageLogs = sqliteTable(
  "ai_usage_logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    user_id: text("user_id").references(() => profiles.id, { onDelete: "set null" }),
    agent_name: text("agent_name").notNull(),
    feature_name: text("feature_name", { enum: AI_FEATURES }).notNull(),
    model_name: text("model_name").notNull(),
    input_tokens: integer("input_tokens").notNull(),
    output_tokens: integer("output_tokens").notNull(),
    cost_inr: real("cost_inr").notNull(),
    created_at: createdAt(),
  },
  (t) => [
    index("ai_usage_logs_user_idx").on(t.user_id, t.created_at),
    index("ai_usage_logs_feature_idx").on(t.feature_name, t.created_at),
    index("ai_usage_logs_created_idx").on(t.created_at),
    check("ai_usage_logs_feature", sql`${t.feature_name} in (${inList(AI_FEATURES)})`),
    check("ai_usage_logs_tokens", sql`${t.input_tokens} >= 0 and ${t.output_tokens} >= 0 and ${t.cost_inr} >= 0`),
  ],
);

/**
 * Failed sign-ins (wrong password, unknown email, disabled account), for the
 * admins' Team page and the failed sign-in alert (src/server/data/sign-in-failures.ts).
 * Attempts the rate limit already blocked are only logged, not stored, so a
 * flood cannot fill the table.
 */
export const signInFailures = sqliteTable(
  "sign_in_failures",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    email: text("email").notNull(),
    ip: text("ip"),
    user_agent: text("user_agent"),
    reason: text("reason", { enum: ["invalid", "inactive"] }).notNull(),
    created_at: createdAt(),
  },
  (t) => [
    index("sign_in_failures_created_idx").on(t.created_at),
    index("sign_in_failures_email_idx").on(t.email, t.created_at),
    index("sign_in_failures_ip_idx").on(t.ip, t.created_at),
    check("sign_in_failures_reason", sql`${t.reason} in ('invalid', 'inactive')`),
    check("sign_in_failures_email_len", sql`length(${t.email}) <= 320`),
  ],
);

export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    table_name: text("table_name").notNull(),
    record_id: text("record_id").notNull(),
    action: text("action", { enum: ["INSERT", "UPDATE", "DELETE"] }).notNull(),
    actor_id: text("actor_id"),
    old_data: text("old_data", { mode: "json" }),
    new_data: text("new_data", { mode: "json" }),
    created_at: createdAt(),
  },
  (t) => [
    index("audit_logs_record_idx").on(t.table_name, t.record_id, t.created_at),
    index("audit_logs_created_idx").on(t.created_at),
  ],
);

/**
 * Leads an admin deleted, kept for restoring (src/server/data/deleted-leads.ts):
 * the lead row and everything that hung off it (notes, calendar entries,
 * tags, transactions, contact log, read marks, linked Task Grid tasks), as
 * JSON taken in the same batch as the delete. Restoring puts them back with
 * their original ids. Not a foreign key to `leads`: the lead is gone.
 */
export const deletedLeads = sqliteTable(
  "deleted_leads",
  {
    lead_id: integer("lead_id").primaryKey(),
    client_name: text("client_name").notNull(),
    assigned_agent_id: text("assigned_agent_id"),
    deleted_by: text("deleted_by").references(() => profiles.id, { onDelete: "set null" }),
    deleted_at: text("deleted_at").notNull(),
    snapshot: text("snapshot", { mode: "json" }).notNull(),
  },
  (t) => [index("deleted_leads_deleted_idx").on(t.deleted_at)],
);

/**
 * One row: the unix second of the last change to anything a screen shows.
 * SQLite triggers (migrations/0003) bump it, at most once a second, so open
 * tabs can ask "did anything change?" by reading one row instead of
 * re-rendering the page every minute.
 */
export const changeVersion = sqliteTable("change_version", {
  id: integer("id").primaryKey(),
  version: integer("version").notNull().default(0),
});

// --- Monitoring (src/server/data/monitoring.ts) ------------------------------

/** One row per scheduled health check (every 5 minutes, from the cron). */
export const healthChecks = sqliteTable(
  "health_checks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    checked_at: text("checked_at").notNull(),
    /** Up: the database and the public /api/health both answered. App errors do not make a check fail; they are counted below. */
    ok: bool("ok").notNull(),
    db_ok: bool("db_ok").notNull(),
    db_ms: integer("db_ms"),
    /** HTTP status of the public /api/health; null when not checked, 0 for no answer. */
    site_status: integer("site_status"),
    site_ms: integer("site_ms"),
    /** Of site_ms, the time spent inside the Worker (its Server-Timing "app"); the rest is network. */
    app_ms: integer("app_ms"),
    server_errors: integer("server_errors").notNull().default(0),
    browser_errors: integer("browser_errors").notNull().default(0),
    job_errors: integer("job_errors").notNull().default(0),
    problem: text("problem"),
  },
  (t) => [index("health_checks_checked_idx").on(t.checked_at)],
);

/** Server 5xx responses, failed background jobs and browser-side crashes. */
export const appErrors = sqliteTable(
  "app_errors",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    created_at: text("created_at").notNull(),
    source: text("source", { enum: ["server", "browser", "job"] }).notNull(),
    path: text("path"),
    status: integer("status"),
    message: text("message"),
    user_id: text("user_id"),
  },
  (t) => [
    index("app_errors_created_idx").on(t.created_at),
    check("app_errors_source", sql`${t.source} in ('server', 'browser', 'job')`),
    check("app_errors_path_len", sql`length(${t.path}) <= 300`),
    check("app_errors_message_len", sql`length(${t.message}) <= 1000`),
  ],
);

/**
 * Pages that answered 404, counted per India day and path (one row each, so
 * a bot scan only bumps counters). `bot` marks scanner paths and crawler user
 * agents, which System health shows apart from people's missing pages.
 */
export const missingPages = sqliteTable(
  "missing_pages",
  {
    day: text("day").notNull(),
    path: text("path").notNull(),
    bot: bool("bot").notNull().default(false),
    hits: integer("hits").notNull().default(1),
    signed_in: integer("signed_in").notNull().default(0),
    referrer: text("referrer"),
    first_at: text("first_at").notNull(),
    last_at: text("last_at").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.day, t.path] }),
    index("missing_pages_last_idx").on(t.last_at),
    check("missing_pages_path_len", sql`length(${t.path}) <= 300`),
    check("missing_pages_referrer_len", sql`length(${t.referrer}) <= 300`),
  ],
);

/**
 * WhatsApp webhook messages already handled (Meta's wamid), so a retried
 * delivery is never acted on twice; also "once a day" markers for the client
 * auto-reply. Rows older than a few days are pruned.
 */
export const whatsappInbound = sqliteTable(
  "whatsapp_inbound",
  {
    id: text("id").primaryKey(),
    created_at: createdAt(),
  },
  (t) => [index("whatsapp_inbound_created_idx").on(t.created_at)],
);

/**
 * A lead the AI read from something a team member sent on WhatsApp (a
 * forwarded message, a photo or a PDF). Nothing is a lead until that person
 * opens /leads/new?wa=<id>, checks the fields and saves. Old drafts are pruned.
 */
export const whatsappLeadDrafts = sqliteTable(
  "whatsapp_lead_drafts",
  {
    id: text("id").primaryKey(),
    user_id: text("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    /** The cleaned ExtractedLead fields, as JSON. */
    lead: text("lead", { mode: "json" }).notNull(),
    /** Values the clean-up rules removed, shown to the person. */
    dropped: text("dropped", { mode: "json" }).notNull(),
    /** text, image or pdf. */
    kind: text("kind").notNull(),
    created_at: createdAt(),
  },
  (t) => [index("whatsapp_lead_drafts_user_idx").on(t.user_id, t.created_at)],
);

/**
 * Daily update desk labels (migration 0033). A label with no owner is a team
 * label (made by an admin); otherwise it belongs to the agent who made it and
 * only they see it. `stage` maps it to a work-cycle stage of the old Excel
 * register, so reports still add up whatever an agent calls it.
 */
export const dailyLabels = sqliteTable(
  "daily_labels",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    owner_id: text("owner_id").references(() => profiles.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    stage: text("stage", { enum: WORK_STAGES }),
    color: text("color", { enum: LABEL_COLORS }).notNull().default("slate"),
    /** Hidden labels stay on old items but are not offered any more. */
    hidden: integer("hidden", { mode: "boolean" }).notNull().default(false),
    created_at: createdAt(),
  },
  (t) => [
    index("daily_labels_owner_idx").on(t.owner_id),
    check("daily_labels_name_len", sql`length(${t.name}) between 1 and ${sql.raw(String(LABEL_NAME_MAX))}`),
    check("daily_labels_stage", sql`${t.stage} is null or ${t.stage} in (${inList(WORK_STAGES)})`),
    check("daily_labels_color", sql`${t.color} in (${inList(LABEL_COLORS)})`),
  ],
);

/**
 * One person's update for one India date (migration 0033). Private: the
 * person and the reviewers (src/server/data/daily-updates.ts) only.
 */
export const dailyUpdates = sqliteTable(
  "daily_updates",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    user_id: text("user_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    /** The India date the update is for (YYYY-MM-DD). */
    date: text("date").notNull(),
    status: text("status", { enum: UPDATE_STATUSES }).notNull().default("draft"),
    /** First time it was sent. Later edits keep it. */
    submitted_at: text("submitted_at"),
    /** Sent after midnight at the end of its day. */
    late: integer("late", { mode: "boolean" }).notNull().default(false),
    summary: text("summary").notNull().default(""),
    mood: text("mood", { enum: MOODS }),
    /** Who marked the day as leave, when it was not the person. */
    leave_by: text("leave_by").references(() => profiles.id, { onDelete: "set null" }),
    created_at: createdAt(),
    updated_at: updatedAt(),
  },
  (t) => [
    uniqueIndex("daily_updates_user_date_key").on(t.user_id, t.date),
    index("daily_updates_date_idx").on(t.date),
    check("daily_updates_status", sql`${t.status} in (${inList(UPDATE_STATUSES)})`),
    check("daily_updates_mood", sql`${t.mood} is null or ${t.mood} in (${inList(MOODS)})`),
    check("daily_updates_summary_len", sql`length(${t.summary}) <= ${sql.raw(String(SUMMARY_MAX))}`),
  ],
);

/** The labelled lines of a daily update (migration 0033). */
export const dailyUpdateItems = sqliteTable(
  "daily_update_items",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    update_id: integer("update_id")
      .notNull()
      .references(() => dailyUpdates.id, { onDelete: "cascade" }),
    label_id: integer("label_id").references(() => dailyLabels.id, { onDelete: "set null" }),
    /** The label's name and stage when the line was written, so renames and deletes keep history. */
    label: text("label").notNull(),
    stage: text("stage", { enum: WORK_STAGES }),
    lead_id: integer("lead_id").references(() => leads.id, { onDelete: "set null" }),
    client: text("client").notNull().default(""),
    /** Rupees, when the line has an amount (premium, payment). */
    amount: real("amount"),
    note: text("note").notNull().default(""),
    source: text("source", { enum: ITEM_SOURCES }).notNull().default("typed"),
    /** For a line taken from the LMS's own record of the day ("status_changed:42"), so it is offered once. */
    auto_key: text("auto_key"),
    created_at: createdAt(),
  },
  (t) => [
    index("daily_update_items_update_idx").on(t.update_id),
    uniqueIndex("daily_update_items_auto_key").on(t.update_id, t.auto_key),
    check("daily_update_items_source", sql`${t.source} in (${inList(ITEM_SOURCES)})`),
    check("daily_update_items_stage", sql`${t.stage} is null or ${t.stage} in (${inList(WORK_STAGES)})`),
    check("daily_update_items_amount", sql`${t.amount} is null or ${t.amount} >= 0`),
    check("daily_update_items_label_len", sql`length(${t.label}) between 1 and ${sql.raw(String(LABEL_NAME_MAX))}`),
    check("daily_update_items_note_len", sql`length(${t.note}) <= ${sql.raw(String(ITEM_NOTE_MAX))}`),
    check("daily_update_items_client_len", sql`length(${t.client}) <= ${sql.raw(String(ITEM_CLIENT_MAX))}`),
  ],
);
