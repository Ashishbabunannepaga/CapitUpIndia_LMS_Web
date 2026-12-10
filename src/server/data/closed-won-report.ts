import "server-only";

import { and, desc, eq, gte, inArray, isNotNull, lt, sql } from "drizzle-orm";

import { todayInBusinessTz } from "@/lib/dates";

import { leadTransactions, leads, profiles } from "../db/schema";
import { assertAdmin, type Actor } from "./actor";
import type { DataContext } from "./context";
import { ownerNamesSql } from "./owners";
import { InvalidInputError } from "./errors";

// Closed Won by month (Ash, 2026-12-09, for Satish): how many policies were
// closed as Closed Won in a month, and the full list with each policy copy.
//
// A "closing" is one confirmed policy year on a lead's Policy history
// (lead_transactions, kind "won" for a new client or "renewal" for an existing
// one), dated by its transaction date: the day the deal was done. Auto Renewed
// years roll by themselves, so they are not closings. Uploads still waiting
// for confirmation are not counted until they are confirmed. Admins and the
// tech team see the whole company; nobody else can read it.

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const CLOSING_KINDS = ["won", "renewal"] as const;

export function isMonth(value: unknown): value is string {
  return typeof value === "string" && MONTH.test(value);
}

/** This month in IST, "2026-12". */
export function currentMonth(today: string = todayInBusinessTz()): string {
  return today.slice(0, 7);
}

/** The month before or after `month` ("2026-12", 1 -> "2027-01"). */
export function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split("-").map(Number);
  const index = y * 12 + (m - 1) + by;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** The month's dates as [first day, first day of next month). */
function monthDates(month: string): { from: string; to: string } {
  if (!isMonth(month)) throw new InvalidInputError("Pick a month as YYYY-MM.");
  return { from: `${month}-01`, to: `${shiftMonth(month, 1)}-01` };
}

function closingsIn(month: string) {
  const { from, to } = monthDates(month);
  return and(
    isNotNull(leadTransactions.confirmed_at),
    inArray(leadTransactions.kind, [...CLOSING_KINDS]),
    gte(leadTransactions.transaction_date, from),
    lt(leadTransactions.transaction_date, to),
  );
}

/** How many policies were closed as Closed Won in `month`. Admins only. */
export async function countClosedWonInMonth(ctx: DataContext, actor: Actor, month: string = currentMonth()): Promise<number> {
  assertAdmin(actor);
  const [row] = await ctx.db
    .select({ n: sql<number>`count(*)` })
    .from(leadTransactions)
    .innerJoin(leads, eq(leads.id, leadTransactions.lead_id))
    .where(closingsIn(month));
  return Number(row?.n ?? 0);
}

export type ClosedWonRow = {
  transaction_id: number;
  lead_id: number;
  transaction_date: string;
  /** "won" = new client, "renewal" = an existing client renewed. */
  kind: (typeof CLOSING_KINDS)[number];
  client_code: string | null;
  client_name: string;
  business_type: string;
  product: string;
  sub_product: string;
  agent_name: string | null;
  insurer: string;
  policy_number: string;
  policy_start_date: string | null;
  policy_end_date: string | null;
  premium: number | null;
  sum_insured: number | null;
  poc_name: string;
  poc_contact_number: string;
  poc_email_id: string;
  verification: string;
  /** The lead's status now (it can have moved on since the closing). */
  current_status: string;
  next_renewal_date: string | null;
  /** True when a policy copy is stored for this year (download at /leads/<lead>/policy?t=<transaction>). */
  has_policy_doc: boolean;
  policy_doc_name: string;
};

export type ClosedWonTotals = {
  closings: number;
  newClients: number;
  renewals: number;
  premium: number;
  sumInsured: number;
  withPolicyDoc: number;
  /** Closings with no policy check: set Closed Won directly by an admin, or brought in by an import. */
  notChecked: number;
};

export type ClosedWonMonth = {
  month: string;
  rows: ClosedWonRow[];
  totals: ClosedWonTotals;
};

/** Corporate or Retail on the Closed Won page's toggle; null = both. */
export type BusinessFilter = "Corporate" | "Retail" | null;

export function parseBusinessFilter(value: unknown): BusinessFilter {
  return value === "Corporate" || value === "Retail" ? value : null;
}

export function filterByBusiness(rows: ClosedWonRow[], business: BusinessFilter): ClosedWonRow[] {
  return business ? rows.filter((r) => r.business_type === business) : rows;
}

/** The totals of some closings (the whole month, or one side of the Retail / Corporate toggle). */
export function summarizeClosings(rows: ClosedWonRow[]): ClosedWonTotals {
  return {
    closings: rows.length,
    newClients: rows.filter((r) => r.kind === "won").length,
    renewals: rows.filter((r) => r.kind === "renewal").length,
    premium: rows.reduce((sum, r) => sum + (r.premium ?? 0), 0),
    sumInsured: rows.reduce((sum, r) => sum + (r.sum_insured ?? 0), 0),
    withPolicyDoc: rows.filter((r) => r.has_policy_doc).length,
    notChecked: rows.filter((r) => r.verification === "not_checked").length,
  };
}

/** Every Closed Won closing of `month`, newest first, with its policy details. Admins only. */
export async function closedWonInMonth(ctx: DataContext, actor: Actor, month: string = currentMonth()): Promise<ClosedWonMonth> {
  assertAdmin(actor);
  const where = closingsIn(month);
  const rows = await ctx.db
    .select({
      transaction_id: leadTransactions.id,
      lead_id: leads.id,
      transaction_date: leadTransactions.transaction_date,
      kind: leadTransactions.kind,
      tx_client_code: leadTransactions.client_code,
      lead_client_code: leads.client_code,
      client_name: leads.client_name,
      business_type: leads.business_type,
      tx_product: leadTransactions.product,
      lead_product: leads.policy_product,
      sub_product: leads.sub_product_name,
      agent_name: ownerNamesSql(),
      insurer: leadTransactions.insurer,
      policy_number: leadTransactions.policy_number,
      policy_start_date: leadTransactions.policy_start_date,
      policy_end_date: leadTransactions.policy_end_date,
      premium: leadTransactions.premium,
      sum_insured: leadTransactions.sum_insured,
      poc_name: leads.poc_name,
      poc_contact_number: leads.poc_contact_number,
      poc_email_id: leads.poc_email_id,
      verification: leadTransactions.verification,
      current_status: leads.status,
      next_renewal_date: leadTransactions.next_renewal_date,
      policy_doc_path: leadTransactions.policy_doc_path,
      policy_doc_name: leadTransactions.policy_doc_name,
    })
    .from(leadTransactions)
    .innerJoin(leads, eq(leads.id, leadTransactions.lead_id))
    .leftJoin(profiles, eq(profiles.id, leads.assigned_agent_id))
    .where(where)
    .orderBy(desc(leadTransactions.transaction_date), desc(leadTransactions.id));

  const out: ClosedWonRow[] = rows.map((r) => ({
    transaction_id: r.transaction_id,
    lead_id: r.lead_id,
    transaction_date: r.transaction_date,
    kind: r.kind === "renewal" ? "renewal" : "won",
    client_code: r.tx_client_code ?? r.lead_client_code,
    client_name: r.client_name,
    business_type: r.business_type,
    product: r.tx_product ?? r.lead_product,
    sub_product: r.sub_product,
    agent_name: r.agent_name,
    insurer: r.insurer,
    policy_number: r.policy_number,
    policy_start_date: r.policy_start_date,
    policy_end_date: r.policy_end_date,
    premium: r.premium,
    sum_insured: r.sum_insured,
    poc_name: r.poc_name,
    poc_contact_number: r.poc_contact_number,
    poc_email_id: r.poc_email_id,
    verification: r.verification,
    current_status: r.current_status,
    next_renewal_date: r.next_renewal_date,
    has_policy_doc: Boolean(r.policy_doc_path),
    policy_doc_name: r.policy_doc_path ? r.policy_doc_name : "",
  }));

  return { month, rows: out, totals: summarizeClosings(out) };
}
