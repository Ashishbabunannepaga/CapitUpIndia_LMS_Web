import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";

vi.mock("server-only", () => ({}));

import { addDays, addYears, todayInBusinessTz } from "@/lib/dates";
import { NAV_SECTIONS, navForRole } from "@/lib/navigation";

import { leadTransactions } from "../../db/schema";
import { AccessDeniedError, InvalidInputError } from "../errors";
import { closedWonInMonth, countClosedWonInMonth, currentMonth, shiftMonth } from "../closed-won-report";
import { createLead, setLeadStatus } from "../leads";
import { confirmPolicy, uploadPolicy } from "../policies";
import { policyDocument } from "../transactions";
import { testWorld } from "./helpers";

// Closed Won by month (Ash, 2026-12-09, for Satish the account lead, who is an
// admin): a My Day card with this month's count and an Admin page listing
// every closing with its policy copy. Admins and the tech team only.

let w: Awaited<ReturnType<typeof testWorld>>;
const today = todayInBusinessTz();
const month = currentMonth(today);
const PDF = new TextEncoder().encode("%PDF-1.4\n% test policy\n");

beforeAll(async () => {
  w = await testWorld();
}, 60_000);

afterAll(async () => {
  await w?.dispose();
});

async function closeWithPolicy(name: string, premium: number) {
  const due = addDays(today, 20);
  const id = await createLead(w.ctx, w.amit, {
    client_name: name,
    business_type: "Corporate",
    policy_product: "Health",
    renewal_date: due,
    status: "Quoted",
  });
  const { row } = await uploadPolicy(w.ctx, w.amit, id, { bytes: PDF, name: `${name}.pdf` });
  await confirmPolicy(w.ctx, w.amit, row.id, {
    policy_start_date: due,
    policy_end_date: addDays(addYears(due, 1), -1),
    premium: String(premium),
    insurer: "Star Health",
    policy_number: `P-${id}`,
  });
  return { id, transactionId: row.id };
}

describe("monthly Closed Won", () => {
  let first: { id: number; transactionId: number };

  it("counts confirmed closings of the month and lists them with policy details", async () => {
    expect(await countClosedWonInMonth(w.ctx, w.admin, month)).toBe(0);
    first = await closeWithPolicy("Ravi Steels Pvt Ltd", 45000);
    await closeWithPolicy("Lakshmi Foods Ltd", 30000);

    expect(await countClosedWonInMonth(w.ctx, w.admin, month)).toBe(2);
    const report = await closedWonInMonth(w.ctx, w.admin, month);
    expect(report.totals).toMatchObject({ closings: 2, newClients: 2, renewals: 0, premium: 75000, withPolicyDoc: 2 });
    const ravi = report.rows.find((r) => r.lead_id === first.id)!;
    expect(ravi).toMatchObject({
      client_name: "Ravi Steels Pvt Ltd",
      kind: "won",
      agent_name: "Amit Agent",
      insurer: "Star Health",
      policy_number: `P-${first.id}`,
      premium: 45000,
      current_status: "Closed Won",
      has_policy_doc: true,
      transaction_date: today,
    });
    expect(ravi.client_code).toMatch(/^CAP-CLI-\d{4}-\d{4}$/);
  });

  it("lets an admin download each listed policy copy", async () => {
    const doc = await policyDocument(w.ctx, w.admin, first.transactionId);
    expect(doc?.contentType).toBe("application/pdf");
  });

  it("does not count an upload still waiting for confirmation", async () => {
    const id = await createLead(w.ctx, w.amit, { client_name: "Pending Policy Co", status: "Quoted", policy_product: "Health" });
    await uploadPolicy(w.ctx, w.amit, id, { bytes: PDF, name: "pending.pdf" });
    expect(await countClosedWonInMonth(w.ctx, w.admin, month)).toBe(2);
  });

  it("counts an admin's direct Closed Won (no policy copy yet)", async () => {
    const id = await createLead(w.ctx, w.admin, { client_name: "Override Traders", status: "Quoted", policy_product: "Fire or Property" });
    await setLeadStatus(w.ctx, w.admin, id, "Closed Won");
    const report = await closedWonInMonth(w.ctx, w.admin, month);
    expect(report.totals.closings).toBe(3);
    expect(report.rows.find((r) => r.lead_id === id)).toMatchObject({ has_policy_doc: false, verification: "not_checked" });
  });

  it("puts a closing in the month of its transaction date", async () => {
    const lastMonth = shiftMonth(month, -1);
    await w.ctx.db
      .update(leadTransactions)
      .set({ transaction_date: `${lastMonth}-15` })
      .where(eq(leadTransactions.id, first.transactionId));
    expect(await countClosedWonInMonth(w.ctx, w.admin, month)).toBe(2);
    expect(await countClosedWonInMonth(w.ctx, w.admin, lastMonth)).toBe(1);
    expect((await closedWonInMonth(w.ctx, w.admin, lastMonth)).rows.map((r) => r.lead_id)).toEqual([first.id]);
  });

  it("is for admins only, and rejects a bad month", async () => {
    await expect(countClosedWonInMonth(w.ctx, w.amit, month)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(closedWonInMonth(w.ctx, w.neha, month)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(closedWonInMonth(w.ctx, w.admin, "2026-13")).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("shifts months across the year end", () => {
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2027-01", -1)).toBe("2026-12");
  });

  it("is on the Admin sidebar, so admins and the tech team see it and agents don't", () => {
    const href = "/admin/closed-won";
    const admin = NAV_SECTIONS.find((s) => s.title === "Admin")!;
    expect(admin.items.map((i) => i.href)).toContain(href);
    const hrefs = (access: "AGENT" | "ADMIN" | "TECH") => navForRole(access).flatMap((s) => s.items.map((i) => i.href));
    expect(hrefs("ADMIN")).toContain(href);
    expect(hrefs("TECH")).toContain(href);
    expect(hrefs("AGENT")).not.toContain(href);
  });
});
