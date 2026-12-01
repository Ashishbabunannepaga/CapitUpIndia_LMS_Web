import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

import { parseLeadFilters } from "@/lib/lead-filters";
import { parseExtraCards, leadFormSchema } from "@/lib/lead-schema";
import {
  deleteCompanyGroup,
  ensureCompanyGroup,
  getCompanyGroup,
  listCompanyGroups,
  renameCompanyGroup,
  setLeadCompanyGroup,
} from "../company-groups";
import { AccessDeniedError } from "../errors";
import { findSimilarLeads } from "../duplicates";
import { addLeadContact, addPolicyCard, assignLead, createLead, getLead, linkPolicyCards, listLeads, listPolicyCards, updateLead } from "../leads";
import { testWorld } from "./helpers";

// One company, several policies (GMC + GPA as cards of one lead), and groups
// of sister companies under a parent.

let w: Awaited<ReturnType<typeof testWorld>>;

beforeAll(async () => {
  w = await testWorld();
});
afterAll(async () => {
  await w?.dispose();
});

describe("policy cards", () => {
  it("adds a card with the company's details and no duplicate flag", async () => {
    const gmc = await createLead(w.ctx, w.amit, {
      client_name: "Navami Ventures Pvt Ltd",
      business_type: "Corporate",
      sub_product_name: "GMC",
      policy_product: "Health",
      poc_name: "Rajesh",
      poc_contact_number: "9845012345",
      lead_source: "Referral",
    });
    const gpa = await addPolicyCard(w.ctx, w.amit, gmc, { sub_product_name: "GPA", policy_product: "Health", type: "Renewal", renewal_date: "2027-03-01" });
    const card = (await getLead(w.ctx, w.amit, gpa))!;
    expect([card.client_name, card.poc_name, card.poc_contact_number, card.lead_source, card.assigned_agent_id]).toEqual([
      "Navami Ventures Pvt Ltd",
      "Rajesh",
      "9845012345",
      "Referral",
      w.amit.id,
    ]);
    expect(card.is_duplicate).toBe(false);
    expect(card.account_id).toBe(gmc);
    expect((await getLead(w.ctx, w.amit, gmc))!.account_id).toBe(gmc);
    const cards = await listPolicyCards(w.ctx, w.amit, gpa);
    expect(cards.map((c) => c.sub_product_name)).toEqual(["GMC", "GPA"]);
    // The new card has its own renewal countdown.
    const due = await w.d1.prepare(`select count(*) n from events where lead_id = ? and milestone = 'DUE'`).bind(gpa).first<{ n: number }>();
    expect(due?.n).toBe(1);
  });

  it("copies company edits (name, POC, owner) to the other cards, not policy fields", async () => {
    const first = await createLead(w.ctx, w.admin, { client_name: "Essen Foods", assigned_agent_id: w.amit.id, premium_inr: 1000 });
    const second = await addPolicyCard(w.ctx, w.admin, first, { sub_product_name: "WC", premium_inr: 2000 });
    await updateLead(w.ctx, w.amit, first, { client_name: "Essen Foods India", poc_name: "Meena", premium_inr: 1500 });
    let other = (await getLead(w.ctx, w.admin, second))!;
    expect([other.client_name, other.poc_name, other.premium_inr]).toEqual(["Essen Foods India", "Meena", 2000]);
    expect(other.is_duplicate).toBe(false);

    await addLeadContact(w.ctx, w.amit, second, { name: "Kiran", designation: "HR", phone: "", email: "kiran@essen.test" });
    expect((await getLead(w.ctx, w.admin, first))!.poc2_name).toBe("Kiran");

    await assignLead(w.ctx, w.admin, first, w.neha.id);
    other = (await getLead(w.ctx, w.admin, second))!;
    expect(other.assigned_agent_id).toBe(w.neha.id);
  });

  it("refuses a card on someone else's lead", async () => {
    const theirs = await createLead(w.ctx, w.neha, { client_name: "Nivaas Homes" });
    await expect(addPolicyCard(w.ctx, w.amit, theirs, { sub_product_name: "GPA" })).rejects.toThrow(/isn't yours/);
  });

  it("links leads entered one per product, clearing their duplicate flags", async () => {
    const a = await createLead(w.ctx, w.amit, { client_name: "Susan Textiles", sub_product_name: "GMC" });
    const b = await createLead(w.ctx, w.amit, { client_name: "Susan Textiles", sub_product_name: "GPA" });
    expect((await getLead(w.ctx, w.amit, b))!.is_duplicate).toBe(true);
    await linkPolicyCards(w.ctx, w.amit, a, b);
    const [la, lb] = [(await getLead(w.ctx, w.amit, a))!, (await getLead(w.ctx, w.amit, b))!];
    expect([la.account_id, lb.account_id]).toEqual([a, a]);
    expect([la.is_duplicate, lb.is_duplicate]).toEqual([false, false]);
    // A third, separate lead of the same name is still a duplicate.
    const c = await createLead(w.ctx, w.admin, { client_name: "Susan Textiles" });
    expect((await getLead(w.ctx, w.admin, c))!.is_duplicate).toBe(true);
  });

  it("does not let an agent link a lead that belongs to someone else", async () => {
    const mine = await createLead(w.ctx, w.amit, { client_name: "Shared Name Co" });
    const theirs = await createLead(w.ctx, w.neha, { client_name: "Shared Name Co" });
    await expect(linkPolicyCards(w.ctx, w.amit, mine, theirs)).rejects.toThrow(/isn't yours/);
    // An admin can.
    await linkPolicyCards(w.ctx, w.admin, mine, theirs);
    expect((await getLead(w.ctx, w.admin, theirs))!.account_id).toBe(mine);
    // Amit sees the other card's product and owner only.
    const cards = await listPolicyCards(w.ctx, w.amit, mine);
    const other = cards.find((c) => c.id === theirs)!;
    expect([other.visible, other.renewal_date, other.assigned_agent_name]).toEqual([false, null, "Neha Agent"]);
  });

  it("does not call a company's own cards duplicates when it is renamed", async () => {
    const first = await createLead(w.ctx, w.amit, { client_name: "Rename Check Pvt Ltd", poc_contact_number: "9845099999" });
    const gpa = await addPolicyCard(w.ctx, w.amit, first, { sub_product_name: "GPA" });
    const similar = await findSimilarLeads(w.ctx, w.amit, "Rename Check Pvt Ltd", { excludeId: first, phones: ["9845099999"] });
    // Only the separate company shows; the GPA card of this company does not.
    expect(similar.map((s) => s.lead_id)).not.toContain(gpa);
    expect(similar.map((s) => s.lead_id)).not.toContain(first);
  });

  it("lists the number of cards per company", async () => {
    const { leads } = await listLeads(w.ctx, w.amit, parseLeadFilters({ q: "Navami Ventures" }));
    expect(leads.map((l) => l.card_count)).toEqual([2, 2]);
  });
});

describe("lead form cards", () => {
  it("reads extra cards and files a corporate cover under its product", () => {
    const ok = parseExtraCards(JSON.stringify([{ sub_product_name: "GTL", type: "New" }]));
    expect(ok.ok && ok.cards[0].policy_product).toBe("Life");
    const empty = parseExtraCards(JSON.stringify([{ type: "New" }]));
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.error).toMatch(/Pick the cover or product/);
    const bad = parseExtraCards(JSON.stringify([{ type: "Renewal" }]));
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toMatch(/Policy card 2/);
    const main = leadFormSchema.parse({ client_name: "X", business_type: "Corporate", sub_product_name: "WC" });
    expect(main.policy_product).toBe("Liability");
  });
});

describe("groups of sister companies", () => {
  it("groups companies under a parent, with all their cards", async () => {
    const groupId = await ensureCompanyGroup(w.ctx, w.amit, "Navanavami Consulting Pvt Ltd");
    expect(await ensureCompanyGroup(w.ctx, w.neha, "navanavami consulting")).toBe(groupId);

    const parent = await createLead(w.ctx, w.amit, { client_name: "Navanavami Consulting", company_group_id: groupId });
    await setLeadCompanyGroup(w.ctx, w.amit, parent, groupId, { main: true });
    const ventures = await createLead(w.ctx, w.amit, { client_name: "Navami Group Ventures" });
    const gpa = await addPolicyCard(w.ctx, w.amit, ventures, { sub_product_name: "GPA" });
    await setLeadCompanyGroup(w.ctx, w.amit, ventures, groupId);
    expect((await getLead(w.ctx, w.amit, gpa))!.company_group_id).toBe(groupId);
    const nehaCo = await createLead(w.ctx, w.neha, { client_name: "Nivaas Builders", company_group_id: groupId });

    const view = (await getCompanyGroup(w.ctx, w.amit, groupId))!;
    expect(view.main_lead_id).toBe(parent);
    expect(new Set(view.members.map((m) => m.company_key)).size).toBe(3);
    const hidden = view.members.find((m) => m.lead_id === nehaCo)!;
    expect([hidden.visible, hidden.status, hidden.assigned_agent_name]).toEqual([false, "", "Neha Agent"]);
    expect((await listCompanyGroups(w.ctx, w.neha)).find((g) => g.id === groupId)?.companies).toBe(3);

    const { leads } = await listLeads(w.ctx, w.admin, parseLeadFilters({ group: String(groupId) }));
    expect(leads).toHaveLength(4);
    expect(leads[0].group_name).toBe("Navanavami Consulting Pvt Ltd");
  });

  it("keeps agents to their own leads, and renames and removals to admins or the creator", async () => {
    const groupId = await ensureCompanyGroup(w.ctx, w.amit, "Amit's Group");
    const theirs = await createLead(w.ctx, w.neha, { client_name: "Other Agent Co" });
    await expect(setLeadCompanyGroup(w.ctx, w.amit, theirs, groupId)).rejects.toThrow(/isn't yours/);
    await expect(renameCompanyGroup(w.ctx, w.neha, groupId, "Renamed")).rejects.toBeInstanceOf(AccessDeniedError);
    await renameCompanyGroup(w.ctx, w.amit, groupId, "Amit Holdings");
    await expect(deleteCompanyGroup(w.ctx, w.amit, groupId)).rejects.toBeInstanceOf(AccessDeniedError);

    const member = await createLead(w.ctx, w.amit, { client_name: "Holding Member", company_group_id: groupId });
    await deleteCompanyGroup(w.ctx, w.admin, groupId);
    expect((await getLead(w.ctx, w.amit, member))!.company_group_id).toBeNull();
  });

  it("refuses a group that does not exist", async () => {
    await expect(createLead(w.ctx, w.amit, { client_name: "Ghost Group Co", company_group_id: 999999 })).rejects.toThrow(/no longer exists/);
  });
});
