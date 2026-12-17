import { readFileSync } from "node:fs";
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
  setCompanyGroupKind,
  setCompanyGroupMain,
  setLeadCompanyGroup,
} from "../company-groups";
import { AccessDeniedError } from "../errors";
import { findSimilarLeads } from "../duplicates";
import { addLeadContact, addPolicyCard, assignLead, createLead, getLead, linkPolicyCards, listLeads, listPolicyCards, updateLead } from "../leads";
import { freshD1 } from "@/server/db/test-d1";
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

describe("families", () => {
  it("starts a group as a family or a group of companies, and keeps an existing group's kind", async () => {
    const family = await ensureCompanyGroup(w.ctx, w.amit, "Reddygari family", "family");
    expect((await getCompanyGroup(w.ctx, w.amit, family))!.kind).toBe("family");
    // Picking the same name again (from a corporate form, say) does not turn it into a company group.
    expect(await ensureCompanyGroup(w.ctx, w.neha, "reddygari family", "company")).toBe(family);
    expect((await listCompanyGroups(w.ctx, w.neha)).find((g) => g.id === family)?.kind).toBe("family");
    expect((await getCompanyGroup(w.ctx, w.amit, await ensureCompanyGroup(w.ctx, w.amit, "Plain Holdings")))!.kind).toBe("company");
    // An unknown kind (a tampered form) falls back to a group of companies.
    expect((await getCompanyGroup(w.ctx, w.amit, await ensureCompanyGroup(w.ctx, w.amit, "Odd Group", "tribe")))!.kind).toBe("company");
  });

  it("lets only an admin or the creator change the kind", async () => {
    const groupId = await ensureCompanyGroup(w.ctx, w.amit, "Vantari family", "company");
    await expect(setCompanyGroupKind(w.ctx, w.neha, groupId, "family")).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(setCompanyGroupKind(w.ctx, w.amit, groupId, "clan")).rejects.toThrow(/family/);
    await setCompanyGroupKind(w.ctx, w.amit, groupId, "family");
    expect((await getCompanyGroup(w.ctx, w.amit, groupId))!.kind).toBe("family");
    await setCompanyGroupKind(w.ctx, w.admin, groupId, "company");
    expect((await getCompanyGroup(w.ctx, w.admin, groupId))!.kind).toBe("company");
    const audit = await w.d1
      .prepare(`select count(*) n from audit_logs where table_name = 'company_groups' and record_id = ? and action = 'UPDATE' and new_data like '%kind%'`)
      .bind(String(groupId))
      .first<{ n: number }>();
    expect(audit?.n).toBe(2);
  });

  it("makes a member the head: the creator, an admin or that member's owner, but only for a member", async () => {
    const groupId = await ensureCompanyGroup(w.ctx, w.amit, "Akkala family", "family");
    const father = await createLead(w.ctx, w.amit, { client_name: "Akkala Ravi", business_type: "Retail", company_group_id: groupId });
    const son = await createLead(w.ctx, w.neha, { client_name: "Akkala Kiran", business_type: "Retail", company_group_id: groupId });
    const outsider = await createLead(w.ctx, w.neha, { client_name: "Someone Else", business_type: "Retail" });

    await setCompanyGroupMain(w.ctx, w.amit, groupId, father);
    expect((await getCompanyGroup(w.ctx, w.amit, groupId))!.main_lead_id).toBe(father);
    // Neha did not make the group, but Kiran is hers.
    await setCompanyGroupMain(w.ctx, w.neha, groupId, son);
    expect((await getCompanyGroup(w.ctx, w.neha, groupId))!.main_lead_id).toBe(son);
    // Not someone else's member, and not a lead outside the group.
    const third = await ensureCompanyGroup(w.ctx, w.admin, "Admin family", "family");
    const amitMember = await createLead(w.ctx, w.amit, { client_name: "Admin Fam Amit", business_type: "Retail", company_group_id: third });
    await expect(setCompanyGroupMain(w.ctx, w.neha, third, amitMember)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(setCompanyGroupMain(w.ctx, w.amit, groupId, outsider)).rejects.toThrow(/not in this group/);
    // Clearing the head is for the creator or an admin.
    await expect(setCompanyGroupMain(w.ctx, w.neha, groupId, null)).rejects.toBeInstanceOf(AccessDeniedError);
    await setCompanyGroupMain(w.ctx, w.amit, groupId, null);
    expect((await getCompanyGroup(w.ctx, w.amit, groupId))!.main_lead_id).toBeNull();

    // Removing the head from the family clears the head.
    await setCompanyGroupMain(w.ctx, w.admin, groupId, father);
    await setLeadCompanyGroup(w.ctx, w.amit, father, null);
    const view = (await getCompanyGroup(w.ctx, w.amit, groupId))!;
    expect(view.main_lead_id).toBeNull();
    expect(view.members.map((m) => m.lead_id)).toEqual([son]);
  });

  it("migration 0027 marks existing groups named '... family' as families", async () => {
    const { db, dispose } = await freshD1({ stopBefore: "0027" });
    try {
      const stamp = "2026-12-03T00:00:00.000Z";
      for (const name of ["Reddygari family", "Maithri Group", "Family Foods Pvt Ltd"]) {
        await db
          .prepare("insert into company_groups (name, name_normalized, created_at, updated_at) values (?, ?, ?, ?)")
          .bind(name, name.toLowerCase(), stamp, stamp)
          .run();
      }
      const sqlText = readFileSync("migrations/0027_company_group_kind.sql", "utf8");
      for (const statement of sqlText.split("--> statement-breakpoint")) {
        if (statement.trim()) await db.prepare(statement).run();
      }
      const rows = await db.prepare("select name, kind from company_groups order by id").all<{ name: string; kind: string }>();
      expect(rows.results.map((r) => [r.name, r.kind])).toEqual([
        ["Reddygari family", "family"],
        ["Maithri Group", "company"],
        ["Family Foods Pvt Ltd", "company"],
      ]);
    } finally {
      await dispose();
    }
    // Starts its own database and applies 26 migrations (~3 s), like the
    // beforeAll setups that get 60 s; 5 s was too tight on a busy machine.
  }, 60_000);
});
