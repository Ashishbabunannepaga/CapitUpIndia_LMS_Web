import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";

vi.mock("server-only", () => ({}));

import { parseLeadFilters } from "@/lib/lead-filters";
import { addDays, startOfBusinessDay, todayInBusinessTz } from "@/lib/dates";

import { leadOwners, notifications } from "../../db/schema";
import { pipelineAnalytics } from "../analytics";
import { AccessDeniedError, InvalidInputError } from "../errors";
import { listCalendarEvents } from "../events";
import {
  addLeadNote,
  addLeadOwner,
  createLead,
  getLeadPage,
  listLeads,
  reassignLeads,
  setLeadOwners,
  setLeadStatus,
} from "../leads";
import { myDay } from "../my-day";
import { deliverDueReminders } from "../notifications";
import { ownersOfLead } from "../owners";
import { createUser, deactivateUser } from "../users";
import { sendWhatsAppAlerts, setWhatsApp } from "../whatsapp";
import type { WhatsAppAlert } from "../../whatsapp/client";
import { testWorld } from "./helpers";

// Equal co-owners of a lead (Ash, 2026-12-10): every owner sees and works the
// lead, gets its renewal reminders and counts it; only admins set owners.

let w: Awaited<ReturnType<typeof testWorld>>;
const today = todayInBusinessTz();
const filters = (q: Record<string, string> = {}) => parseLeadFilters(q);

beforeAll(async () => {
  w = await testWorld();
}, 60_000);

afterAll(async () => {
  await w?.dispose();
});

describe("equal co-owners", () => {
  it("lets every owner see and work the lead, its calendar entries and its My Day renewal", async () => {
    const due = addDays(today, 5);
    const id = await createLead(w.ctx, w.admin, { client_name: "Shared Steel Pvt Ltd", renewal_date: due, assigned_agent_id: w.amit.id });
    expect(await getLeadPage(w.ctx, w.neha, id)).toBeNull();

    expect(await setLeadOwners(w.ctx, w.admin, id, [w.amit.id, w.neha.id])).toEqual([w.amit.id, w.neha.id]);

    const page = await getLeadPage(w.ctx, w.neha, id);
    expect(page?.lead.owner_ids).toEqual([w.amit.id, w.neha.id]);
    expect(page?.lead.agent_name).toBe("Amit Agent, Neha Agent");
    expect(page?.events.some((e) => e.milestone === "DUE")).toBe(true);

    const nehaList = await listLeads(w.ctx, w.neha, filters());
    expect(nehaList.leads.map((l) => l.id)).toContain(id);
    expect((await listLeads(w.ctx, w.admin, filters({ agent: w.neha.id }))).leads.map((l) => l.id)).toContain(id);

    const range = { from: startOfBusinessDay(today), to: startOfBusinessDay(addDays(today, 10)) };
    expect((await listCalendarEvents(w.ctx, w.neha, range)).some((e) => e.lead_id === id)).toBe(true);
    expect((await myDay(w.ctx, w.neha)).renewals.map((l) => l.id)).toContain(id);

    // A co-owner works the lead like the first owner.
    await addLeadNote(w.ctx, w.neha, id, "Called the HR head");
    await setLeadStatus(w.ctx, w.neha, id, "Quoted");
    expect((await getLeadPage(w.ctx, w.amit, id))?.lead.status).toBe("Quoted");
  });

  it("sends the renewal reminder to every active owner", async () => {
    const due = addDays(today, 20);
    const id = await createLead(w.ctx, w.admin, { client_name: "Reminder Both Ltd", renewal_date: due, assigned_agent_id: w.amit.id });
    await setLeadOwners(w.ctx, w.admin, id, [w.amit.id, w.neha.id]);
    // Run the reminder job as if it were 4 days before the renewal.
    await deliverDueReminders(w.ctx, new Date(`${addDays(due, -4)}T12:00:00Z`), 1000);
    const sent = await w.ctx.db.select().from(notifications).where(and(eq(notifications.lead_id, id), eq(notifications.kind, "renewal_reminder")));
    expect(sent.map((n) => n.user_id).sort()).toEqual([w.amit.id, w.neha.id].sort());
  });

  it("counts a co-owned lead in each owner's row, once in the totals", async () => {
    const before = await pipelineAnalytics(w.ctx, w.admin);
    const id = await createLead(w.ctx, w.admin, { client_name: "Counted Once Ltd", assigned_agent_id: w.amit.id });
    await setLeadOwners(w.ctx, w.admin, id, [w.amit.id, w.neha.id]);
    const after = await pipelineAnalytics(w.ctx, w.admin);
    expect(after.total).toBe(before.total + 1);
    const row = (a: typeof after, agent: string) => a.agents.find((r) => r.agent_id === agent)?.total ?? 0;
    expect(row(after, w.amit.id)).toBe(row(before, w.amit.id) + 1);
    expect(row(after, w.neha.id)).toBe(row(before, w.neha.id) + 1);
    // An agent's own view: only their row, with the co-owned lead in it.
    const neha = await pipelineAnalytics(w.ctx, w.neha);
    expect(neha.agents.map((r) => r.agent_id)).toEqual([w.neha.id]);
  });

  it("moves the first owner's place and renewal entries when they are removed, and unassigns with nobody left", async () => {
    const id = await createLead(w.ctx, w.admin, { client_name: "Handed Along Ltd", renewal_date: addDays(today, 30), assigned_agent_id: w.amit.id });
    await setLeadOwners(w.ctx, w.admin, id, [w.amit.id, w.neha.id]);
    expect(await setLeadOwners(w.ctx, w.admin, id, [w.neha.id])).toEqual([w.neha.id]);
    const page = await getLeadPage(w.ctx, w.neha, id);
    expect(page?.lead.assigned_agent_id).toBe(w.neha.id);
    expect(page?.events.filter((e) => e.is_system_generated).every((e) => e.assigned_agent_id === w.neha.id)).toBe(true);
    expect(await getLeadPage(w.ctx, w.amit, id)).toBeNull();
    expect(await w.ctx.db.select().from(leadOwners).where(eq(leadOwners.lead_id, id))).toHaveLength(0);

    expect(await setLeadOwners(w.ctx, w.admin, id, [])).toEqual([]);
    expect((await getLeadPage(w.ctx, w.admin, id))?.lead.assigned_agent_id).toBeNull();
  });

  it("Reassign makes the lead only the new agent's", async () => {
    const id = await createLead(w.ctx, w.admin, { client_name: "Reassigned Solo Ltd", assigned_agent_id: w.amit.id });
    await setLeadOwners(w.ctx, w.admin, id, [w.amit.id, w.neha.id]);
    await reassignLeads(w.ctx, w.admin, [id], w.admin.id);
    expect(await ownersOfLead(w.ctx, id)).toEqual([w.admin.id]);
  });

  it("bulk Add co-owner: takes unassigned leads, joins owned ones", async () => {
    const free = await createLead(w.ctx, w.admin, { client_name: "Bulk Free Ltd", assigned_agent_id: null });
    const owned = await createLead(w.ctx, w.admin, { client_name: "Bulk Owned Ltd", assigned_agent_id: w.amit.id });
    expect(await addLeadOwner(w.ctx, w.admin, [free, owned], w.neha.id)).toBe(2);
    expect(await ownersOfLead(w.ctx, free)).toEqual([w.neha.id]);
    expect(await ownersOfLead(w.ctx, owned)).toEqual([w.amit.id, w.neha.id]);
    expect(await addLeadOwner(w.ctx, w.admin, [free, owned], w.neha.id)).toBe(0);
  });

  it("tells each new owner on WhatsApp too, with the lead's link", async () => {
    await setWhatsApp(w.ctx, w.admin, w.neha.id, "98765 11111", true);
    const sent: WhatsAppAlert[] = [];
    const send = async (a: WhatsAppAlert) => {
      sent.push(a);
      return { ok: true as const, id: `wamid.${sent.length}` };
    };
    await sendWhatsAppAlerts(w.ctx, send); // clear anything older
    sent.length = 0;

    const id = await createLead(w.ctx, w.admin, { client_name: "WhatsApp Owner Mills", assigned_agent_id: w.amit.id });
    await setLeadOwners(w.ctx, w.admin, id, [w.amit.id, w.neha.id]);
    const bulk = await createLead(w.ctx, w.admin, { client_name: "WhatsApp Bulk Owner A" });
    const bulk2 = await createLead(w.ctx, w.admin, { client_name: "WhatsApp Bulk Owner B" });
    await addLeadOwner(w.ctx, w.admin, [bulk, bulk2], w.neha.id);

    expect(await sendWhatsAppAlerts(w.ctx, send, new Date(), "https://lms.example")).toBe(2);
    const one = sent.find((a) => a.title.includes("WhatsApp Owner Mills"))!;
    expect(one.to).toBe("919876511111");
    expect(one.title).toMatch(/^Lead owner:/);
    expect(one.body).toContain(`https://lms.example/leads/${id}`);
    expect(sent.some((a) => a.title === "Lead owner: you now own 2 more leads")).toBe(true);
    await setWhatsApp(w.ctx, w.admin, w.neha.id, "", false);
  });

  it("is admin-only, active people only, and capped", async () => {
    const id = await createLead(w.ctx, w.amit, { client_name: "Agent Tries Ltd" });
    await expect(setLeadOwners(w.ctx, w.amit, id, [w.amit.id, w.neha.id])).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(addLeadOwner(w.ctx, w.amit, [id], w.neha.id)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(setLeadOwners(w.ctx, w.admin, id, ["not-a-person"])).rejects.toBeInstanceOf(InvalidInputError);
    await expect(setLeadOwners(w.ctx, w.admin, id, ["a", "b", "c", "d", "e", "f", "g"])).rejects.toBeInstanceOf(InvalidInputError);
  });

  it("hands a leaver's co-owned leads to whoever takes over their book", async () => {
    const leaver = await createUser(w.ctx, w.admin, { email: "co-leaver@capitup.test", fullName: "Co Leaver", password: "correct-horse-battery" });
    const id = await createLead(w.ctx, w.admin, { client_name: "Leaver Shared Ltd", assigned_agent_id: w.amit.id });
    await setLeadOwners(w.ctx, w.admin, id, [w.amit.id, leaver.id]);
    const own = await createLead(w.ctx, w.admin, { client_name: "Leaver First Ltd", assigned_agent_id: leaver.id });
    await setLeadOwners(w.ctx, w.admin, own, [leaver.id, w.amit.id]);

    await deactivateUser(w.ctx, w.admin, leaver.id, { to: w.neha.id });
    expect(await ownersOfLead(w.ctx, id)).toEqual([w.amit.id, w.neha.id]);
    // Neha takes the first place; Amit stays a co-owner.
    expect(await ownersOfLead(w.ctx, own)).toEqual([w.neha.id, w.amit.id]);
  });

  it("with nobody taking over, a lead someone else co-owns stays with them", async () => {
    const leaver = await createUser(w.ctx, w.admin, { email: "co-leaver2@capitup.test", fullName: "Co Leaver Two", password: "correct-horse-battery" });
    const id = await createLead(w.ctx, w.admin, { client_name: "Kept By Co Ltd", assigned_agent_id: leaver.id });
    await setLeadOwners(w.ctx, w.admin, id, [leaver.id, w.amit.id]);
    await deactivateUser(w.ctx, w.admin, leaver.id, { to: null });
    expect(await ownersOfLead(w.ctx, id)).toEqual([w.amit.id]);
  });
});
