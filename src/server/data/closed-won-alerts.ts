import "server-only";

import { and, desc, eq, gte, inArray, like } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";

import { formatDate } from "@/lib/dates";
import { calendarProductLabel, formatInr } from "@/lib/domain";
import type { BusinessType, PolicyProduct } from "@/lib/database.types";

import {
  appSettings,
  leads,
  leadTransactions,
  notifications,
  profiles,
} from "../db/schema";
import { assertTech, type Actor } from "./actor";
import { auditInsert } from "./audit";
import type { DataContext } from "./context";
import { ownersOfLead } from "./owners";
import { InvalidInputError } from "./errors";
import { clientWithProduct } from "./milestones";

// Closed Won alerts for the accounts team. When a lead moves INTO Closed Won
// (by an admin, the edit form, the board, or a confirmed policy upload), each
// person picked on Admin > WhatsApp gets a bell message for that lead. The
// per-minute WhatsApp cron (sendWhatsAppAlerts) sends it to their WhatsApp
// with the lead's details, read fresh at send time, and the lead's link.
// Edits to a lead that is already Closed Won send nothing; a lead flipped
// back and forth only alerts once a day.

export const CLOSED_WON_ALERT_SETTING = "closed_won_whatsapp_to";
/** Title prefix of the bell message; the WhatsApp cron picks these up. */
export const CLOSED_WON_ALERT_PREFIX = "Closed Won:";
/** A second move into Closed Won within this window sends nothing new. */
export const CLOSED_WON_ALERT_DEDUPE_MS = 24 * 60 * 60_000;
/** WhatsApp template parameter cap used by the sender (src/server/whatsapp/client.ts). */
export const CLOSED_WON_DETAILS_MAX = 600;

type LeadRow = typeof leads.$inferSelect;

/** Who gets Closed Won alerts (profile ids). */
export async function getClosedWonAlertRecipients(
  ctx: DataContext,
): Promise<string[]> {
  const row = await ctx.db.query.appSettings.findFirst({
    where: eq(appSettings.key, CLOSED_WON_ALERT_SETTING),
  });
  const value = row?.value;
  return Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];
}

/** The tech team picks who gets Closed Won alerts (Admin > WhatsApp). */
export async function setClosedWonAlertRecipients(
  ctx: DataContext,
  actor: Actor,
  ids: string[],
): Promise<void> {
  assertTech(actor);
  const wanted = [...new Set(ids.filter(Boolean))];
  if (wanted.length > 10)
    throw new InvalidInputError("Pick at most 10 people.");
  const found = wanted.length
    ? await ctx.db
        .select({ id: profiles.id })
        .from(profiles)
        .where(inArray(profiles.id, wanted))
    : [];
  if (found.length !== wanted.length)
    throw new InvalidInputError("Someone in that list no longer exists.");
  const before = await getClosedWonAlertRecipients(ctx);
  const stamp = new Date().toISOString();
  await ctx.db.batch([
    ctx.db
      .insert(appSettings)
      .values({
        key: CLOSED_WON_ALERT_SETTING,
        value: wanted,
        description:
          "People who get a WhatsApp (and bell) alert with the lead's details when a lead becomes Closed Won.",
        updated_at: stamp,
        updated_by: actor.id,
      })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { value: wanted, updated_at: stamp, updated_by: actor.id },
      }),
    auditInsert(
      ctx,
      actor,
      "app_settings",
      CLOSED_WON_ALERT_SETTING,
      "UPDATE",
      { value: before },
      { value: wanted },
    ),
  ]);
}

/**
 * The bell messages for a change that moves a lead INTO Closed Won, one per
 * alert recipient. None for any other change, for whoever made the change
 * themselves, or for someone already alerted about this lead in the last day.
 */
export async function closedWonAlertStatements(
  ctx: DataContext,
  actor: Actor | null,
  before: Pick<LeadRow, "status">,
  after: Pick<LeadRow, "id" | "status" | "client_name" | "policy_product">,
  at: Date = new Date(),
): Promise<BatchItem<"sqlite">[]> {
  if (after.status !== "Closed Won" || before.status === "Closed Won")
    return [];
  const recipients = (await getClosedWonAlertRecipients(ctx)).filter(
    (id) => id !== actor?.id,
  );
  if (recipients.length === 0) return [];
  const since = new Date(
    at.getTime() - CLOSED_WON_ALERT_DEDUPE_MS,
  ).toISOString();
  const already = await ctx.db
    .select({ user_id: notifications.user_id })
    .from(notifications)
    .where(
      and(
        eq(notifications.lead_id, after.id),
        like(notifications.title, `${CLOSED_WON_ALERT_PREFIX}%`),
        gte(notifications.created_at, since),
        inArray(notifications.user_id, recipients),
      ),
    );
  const skip = new Set(already.map((r) => r.user_id));
  const active = await ctx.db
    .select({ id: profiles.id })
    .from(profiles)
    .where(and(inArray(profiles.id, recipients), eq(profiles.is_active, true)));
  const by = actor
    ? `${actor.full_name} marked it Closed Won.`
    : "It was marked Closed Won.";
  return active
    .filter((p) => !skip.has(p.id))
    .map((p) =>
      ctx.db.insert(notifications).values({
        user_id: p.id,
        kind: "other",
        title:
          `${CLOSED_WON_ALERT_PREFIX} ${clientWithProduct(after.client_name, after.policy_product)}`.slice(
            0,
            300,
          ),
        body: `${by} Open the lead for the full details.`,
        lead_id: after.id,
      }),
    );
}

/** The lead's link in the LMS. */
export function leadUrl(appUrl: string | undefined, leadId: number): string {
  return `${(appUrl ?? "").trim().replace(/\/+$/, "")}/leads/${leadId}`;
}

/**
 * The lead's details for the WhatsApp message, on one line (template
 * parameters can't hold line breaks), at most 600 characters. The link
 * always fits; notes are cut first when the rest is long.
 */
export async function closedWonDetails(
  ctx: DataContext,
  leadId: number,
  appUrl?: string,
): Promise<string> {
  const link = `Open: ${leadUrl(appUrl, leadId)}`;
  const lead = await ctx.db.query.leads.findFirst({
    where: eq(leads.id, leadId),
  });
  if (!lead) return link;
  // Every owner of the lead (co-owners are equal), first owner first.
  const ownerIds = await ownersOfLead(ctx, leadId);
  const ownerRows = ownerIds.length
    ? await ctx.db.select({ id: profiles.id, name: profiles.full_name }).from(profiles).where(inArray(profiles.id, ownerIds))
    : [];
  const agent = ownerRows.length
    ? { name: ownerIds.map((id) => ownerRows.find((r) => r.id === id)?.name ?? "").filter(Boolean).join(", ") }
    : undefined;
  const [tx] = await ctx.db
    .select()
    .from(leadTransactions)
    .where(eq(leadTransactions.lead_id, leadId))
    .orderBy(desc(leadTransactions.created_at), desc(leadTransactions.id))
    .limit(1);

  const join = (...parts: (string | null | undefined)[]) =>
    parts
      .map((p) => (p ?? "").trim())
      .filter(Boolean)
      .join(", ");
  const product = [
    calendarProductLabel(
      lead.policy_product as PolicyProduct,
      lead.business_type as BusinessType,
      lead.sub_product_name,
    ),
    lead.sub_product_name &&
    lead.sub_product_name !==
      calendarProductLabel(
        lead.policy_product as PolicyProduct,
        lead.business_type as BusinessType,
        lead.sub_product_name,
      )
      ? lead.sub_product_name
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  const premium = tx?.premium ?? lead.premium_inr;
  const fields: [string, string][] = [
    ["Client", join(lead.client_name, lead.client_code)],
    [
      "Product",
      join(
        product === "Renewal" ? lead.policy_product : product,
        lead.business_type,
        lead.type,
      ),
    ],
    ["Agent", agent?.name ?? "Unassigned"],
    [
      "POC",
      join(
        lead.poc_name,
        lead.poc_designation && lead.poc_designation !== "poc"
          ? lead.poc_designation
          : "",
        lead.poc_contact_number,
        lead.poc_email_id,
      ),
    ],
    [
      "POC 2",
      join(
        lead.poc2_name,
        lead.poc2_designation,
        lead.poc2_contact_number,
        lead.poc2_email_id,
      ),
    ],
    ["Premium", premium != null ? formatInr(premium) : ""],
    ["Sum insured", tx?.sum_insured != null ? formatInr(tx.sum_insured) : ""],
    ["Insurer", tx?.insurer || lead.insurer_name || ""],
    ["Policy no", tx?.policy_number || lead.policy_number || ""],
    [
      "Policy",
      join(
        tx?.policy_start_date ? `from ${formatDate(tx.policy_start_date)}` : "",
        tx?.policy_end_date ? `to ${formatDate(tx.policy_end_date)}` : "",
      ),
    ],
    ["Next renewal", lead.renewal_date ? formatDate(lead.renewal_date) : ""],
    ["Source", lead.lead_source ?? ""],
  ];
  const head = fields
    .filter(([, v]) => v)
    .map(([k, v]) => `${k}: ${v}`)
    .join(" | ")
    .replace(/[\n\t]+/g, " ");
  const notes = (lead.notes ?? "").replace(/\s+/g, " ").trim();

  const room = CLOSED_WON_DETAILS_MAX - link.length - 3;
  let text =
    head.length > room ? `${head.slice(0, Math.max(0, room - 1))}…` : head;
  const left = room - text.length - " | Notes: ".length;
  if (notes && left > 20)
    text += ` | Notes: ${notes.length > left ? `${notes.slice(0, left - 1)}…` : notes}`;
  return `${text} | ${link}`.replace(/ {4,}/g, "   ");
}
