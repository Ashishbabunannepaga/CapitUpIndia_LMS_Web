import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { addDays, todayInBusinessTz } from "@/lib/dates";
import { statusReportSheets } from "@/lib/reports/status-report";
import { parseStatusReportFilters } from "@/lib/reports/status-report-filters";
import { createLead, rollMissedRenewals } from "../leads";
import { statusReport } from "../status-report";
import { testWorld } from "./helpers";

// The renewals-by-status Excel download (Calendar and Leads): windows forward
// and back, status groups, corporate/retail, and agents limited to their own.

let w: Awaited<ReturnType<typeof testWorld>>;
const today = todayInBusinessTz();
const f = (q: Record<string, string> = {}) => parseStatusReportFilters(q);

beforeAll(async () => {
  w = await testWorld();
  await createLead(w.ctx, w.amit, { client_name: "Soon Corp", type: "Renewal", renewal_date: addDays(today, 20), status: "Quoted" });
  await createLead(w.ctx, w.amit, { client_name: "Later Corp", type: "Renewal", renewal_date: addDays(today, 50), status: "Follow-up" });
  await createLead(w.ctx, w.amit, {
    client_name: "Lost Retail",
    business_type: "Retail",
    type: "Renewal",
    renewal_date: addDays(today, -10),
    status: "Closed Lost",
    lost_reason: "Price",
  });
  await createLead(w.ctx, w.neha, { client_name: "Neha Co", type: "Renewal", renewal_date: addDays(today, 5) });
  await createLead(w.ctx, w.amit, { client_name: "No Date Co" });
  // Last year's lost date moves on, and stays on the calendar as done.
  await rollMissedRenewals(w.ctx, today);
});
afterAll(async () => {
  await w?.dispose();
});

const names = async (actor: "amit" | "admin", q: Record<string, string>) =>
  (await statusReport(w.ctx, w[actor], f(q), today)).rows.map((r) => r.client_name).sort();

describe("renewals by status report", () => {
  it("filters by window both ways, status and type", async () => {
    expect(await names("amit", { window: "next30" })).toEqual(["Soon Corp"]);
    expect(await names("amit", { window: "next60" })).toEqual(["Later Corp", "Soon Corp"]);
    expect(await names("amit", { window: "past30" })).toEqual(["Lost Retail"]);
    expect(await names("amit", { status: "lost" })).toEqual(["Lost Retail", "Lost Retail"]);
    expect(await names("amit", { business: "Retail" })).toEqual(["Lost Retail", "Lost Retail"]);
    const past = (await statusReport(w.ctx, w.amit, f({ window: "past30" }), today)).rows[0];
    expect(past.result).toBe("Closed Lost");
  });

  it("defaults to everything, including leads without a date, and keeps agents to their own", async () => {
    expect(await names("amit", {})).toEqual(["Later Corp", "Lost Retail", "Lost Retail", "No Date Co", "Soon Corp"]);
    expect(await names("admin", { window: "next30" })).toEqual(["Neha Co", "Soon Corp"]);
    expect(await names("amit", { agent: w.neha.id, window: "next30" })).toEqual(["Soon Corp"]);
    expect(await names("admin", { agent: w.neha.id, window: "next30" })).toEqual(["Neha Co"]);
  });

  it("builds a summary with per-agent win rates and one sheet per status", async () => {
    const { rows } = await statusReport(w.ctx, w.admin, f(), today);
    const sheets = statusReportSheets(rows, f(), { generatedAt: new Date().toISOString(), agentLabel: "All agents", truncated: false });
    expect(sheets.map((s) => s.name)).toEqual(["Summary", "Pending", "Awaiting policy", "Won", "Lost"]);
    const retail = sheets[0].rows.findIndex((r) => r[0] === "Retail, by agent");
    expect(sheets[0].rows[retail + 2]).toEqual(["Amit Agent", 0, 0, 0, 2, 2, "0%"]);
    expect(sheets.find((s) => s.name === "Lost")!.rows).toHaveLength(3);
  });
});
