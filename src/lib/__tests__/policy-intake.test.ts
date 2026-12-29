import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { cleanPolicyLeadReading, isOwnIntermediary, policyReadingToLead, tidyInsuredName } from "@/lib/ai/policy-lead";
import { policyLeadSchema } from "@/lib/ai/schemas";

// Add lead > Policy document: what an AI reading of a policy becomes on the
// lead form. The readings in fixtures/policies are made up; they cover the
// kinds of policies the team adds (group health, an expired retail floater,
// motor, travel, a sparse scan, a reading full of placeholders).

const TODAY = "2026-12-15";

function fixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(__dirname, "fixtures", "policies", `${name}.json`), "utf8"));
}

function draftOf(name: string, fileName = `${name}.pdf`) {
  return policyReadingToLead(cleanPolicyLeadReading(fixture(name)), { today: TODAY, fileName });
}

const missingFields = (d: ReturnType<typeof draftOf>) => d.missing.map((m) => m.field);

describe("policyLeadSchema", () => {
  it("is strict: every property required, nothing extra (OpenAI structured output)", () => {
    const { properties, required, additionalProperties } = policyLeadSchema.schema;
    expect(additionalProperties).toBe(false);
    expect([...required].sort()).toEqual(Object.keys(properties).sort());
  });

  it("every fixture has exactly the schema's fields", () => {
    for (const name of ["corporate-gmc", "retail-health-expired", "motor", "travel", "sparse", "placeholders"]) {
      expect(Object.keys(fixture(name)).sort(), name).toEqual([...policyLeadSchema.schema.required].sort());
    }
  });
});

describe("tidyInsuredName", () => {
  it("drops M/s and honorifics and tidies ALL-CAPS names", () => {
    expect(tidyInsuredName("M/S. RENEE SYSTEMS INDIA PVT LTD")).toBe("Renee Systems India Pvt Ltd");
    expect(tidyInsuredName("MR. S V R PRASADA RAO")).toBe("S V R Prasada Rao");
    expect(tidyInsuredName("SMT LAKSHMI DEVI")).toBe("Lakshmi Devi");
    expect(tidyInsuredName("ABC TRADING AND EXPORTS LLP")).toBe("Abc Trading and Exports LLP");
    expect(tidyInsuredName("HDFC STAFF WELFARE TRUST")).toBe("HDFC Staff Welfare Trust");
  });

  it("keeps mixed-case names as printed", () => {
    expect(tidyInsuredName("Bluewave Logistics LLP")).toBe("Bluewave Logistics LLP");
    expect(tidyInsuredName("iTech Solutions")).toBe("iTech Solutions");
    expect(tidyInsuredName("Mr Anil")).toBe("Anil");
  });
});

describe("isOwnIntermediary", () => {
  it("recognises CapitUp however it is printed", () => {
    expect(isOwnIntermediary("CapitUp India Insurance Brokers Pvt Ltd")).toBe(true);
    expect(isOwnIntermediary("CAPITUP INDIA")).toBe(true);
    expect(isOwnIntermediary("Capit Up India")).toBe(true);
    expect(isOwnIntermediary("Sharma Insurance Agency")).toBe(false);
  });
});

describe("policyReadingToLead", () => {
  it("fills a corporate group health lead from a current policy", () => {
    const d = draftOf("corporate-gmc");
    expect(d.lead).toMatchObject({
      client_name: "Renee Systems India Pvt Ltd",
      business_type: "Corporate",
      policy_product: "Health",
      sub_product_name: "GMC",
      type: "Renewal",
      renewal_date: "2027-03-31",
      poc_name: "Rajesh Kumar",
      poc_designation: "HR Manager",
      poc_contact_number: "9845012345",
      poc_email_id: "rajesh.kumar@reneesystems.test",
      address: "4th Floor, Example Tech Park, Whitefield, Bengaluru 560066",
    });
    expect(d.extra).toEqual({ premium_inr: "452300", insurer_name: "Example General Insurance Co. Ltd.", policy_number: "EGI/GMC/2026/004512" });
    expect(d.lead.notes).toContain('From policy document "corporate-gmc.pdf":');
    expect(d.lead.notes).toContain("Sum insured: ₹3,00,00,000");
    expect(d.lead.notes).toContain("Lives covered: 118");
    expect(d.lead.notes).toContain("Plan: Group Mediclaim Policy");
    // The landline is kept for the team, in the notes.
    expect(d.lead.notes).toContain("Other numbers on the policy: 08041234567");
    expect(d.lead.notes).toContain("Maternity cover: Rs 50,000");
    expect(d.missing).toEqual([]);
    expect(d.notices).toEqual([]);
  });

  it("moves an expired retail policy to its next anniversary and makes another broker's policy a Rollover", () => {
    const d = draftOf("retail-health-expired");
    expect(d.lead).toMatchObject({
      client_name: "S V R Prasada Rao",
      business_type: "Retail",
      policy_product: "Health",
      sub_product_name: "Family Floater Gold",
      type: "Rollover",
      // Ended 30 Nov 2025; 30 Nov 2026 has also passed, so 30 Nov 2027.
      renewal_date: "2027-11-30",
      // A retail policy's contact is the policyholder.
      poc_name: "S V R Prasada Rao",
      poc_designation: "poc",
      poc_contact_number: "9440012345",
      poc_email_id: "svr.prasada@mail.test",
    });
    expect(d.extra.premium_inr).toBe("28450");
    expect(d.notices.join(" ")).toMatch(/ended on 30 Nov 2025.*next anniversary, 30 Nov 2027/);
    expect(d.notices.join(" ")).toMatch(/placed by Sharma Insurance Agency, so the lead is a Rollover/);
    expect(d.lead.notes).toContain("Policy period: 01 Dec 2024 to 30 Nov 2025");
    expect(d.lead.notes).toContain("Intermediary on the policy: Sharma Insurance Agency");
    expect(d.missing).toEqual([]);
  });

  it("keeps a renewal date that falls exactly today", () => {
    const raw = { ...fixture("retail-health-expired"), policy_end_date: TODAY, intermediary: "" };
    const d = policyReadingToLead(cleanPolicyLeadReading(raw), { today: TODAY });
    expect(d.lead.renewal_date).toBe(TODAY);
    expect(d.lead.type).toBe("Renewal");
    expect(d.notices).toEqual([]);
  });

  it("reads a motor policy: helplines dropped, the mobile kept, vehicle details in notes", () => {
    const d = draftOf("motor");
    expect(d.lead).toMatchObject({
      client_name: "Anita Desai",
      business_type: "Retail",
      policy_product: "Motor",
      sub_product_name: "Private Car Package Policy",
      type: "Renewal",
      renewal_date: "2027-03-09",
      poc_name: "Anita Desai",
      poc_contact_number: "7012345678",
      poc_email_id: "",
    });
    expect(d.extra.premium_inr).toBe("18900.5");
    expect(d.dropped).toContain("helpline number 18001234567");
    expect(d.lead.notes).toContain("Registration: TS09AB1234");
    expect(missingFields(d)).toEqual(["poc_email_id"]);
  });

  it("gives a travel policy no renewal date and does not ask for one", () => {
    const d = draftOf("travel");
    expect(d.lead.policy_product).toBe("Travel");
    expect(d.lead.renewal_date).toBe("");
    expect(d.lead.type).toBe("New");
    expect(missingFields(d)).not.toContain("renewal_date");
    expect(d.lead.notes).toContain("Policy period: 01 May 2026 to 20 May 2026");
  });

  it("never invents values a sparse scan doesn't show, and flags them", () => {
    const d = draftOf("sparse");
    expect(d.lead).toMatchObject({
      client_name: "Bluewave Logistics LLP",
      business_type: "Corporate",
      policy_product: "Not Specified",
      sub_product_name: "",
      type: "New",
      renewal_date: "",
      poc_name: "",
      poc_contact_number: "",
      poc_email_id: "",
    });
    expect(d.extra).toEqual({ premium_inr: "", insurer_name: "Example General Insurance Co. Ltd.", policy_number: "" });
    // Only the source line: no period, sum insured or lives from "N/A" and "about fifty".
    expect(d.lead.notes).toBe("");
    expect(missingFields(d)).toEqual(["policy_product", "renewal_date", "premium_inr", "policy_number", "poc_name", "poc_contact_number", "poc_email_id"]);
    expect(d.missing.find((m) => m.field === "premium_inr")?.label).toBe("Premium");
  });

  it("drops placeholders, an impossible period and a negative premium", () => {
    const d = draftOf("placeholders");
    expect(d.lead.renewal_date).toBe("");
    expect(d.lead.type).toBe("New");
    expect(d.dropped.join("; ")).toMatch(/policy period 15 Jan 2027 to 14 Jan 2026 \(ends before it starts\)/);
    expect(d.dropped.join("; ")).toMatch(/placeholder number 9999999999|placeholder email test@example.com/);
    expect(d.lead.poc_contact_number).toBe("");
    expect(d.lead.poc_email_id).toBe("");
    expect(d.extra.premium_inr).toBe("");
    expect(d.lead.notes).not.toContain("Lives covered");
    expect(d.lead.notes).toContain("Sum insured: ₹12,00,00,000");
    // CapitUp's own policy is never called a Rollover.
    expect(d.notices.join(" ")).not.toMatch(/Rollover/);
    expect(missingFields(d)).toEqual(expect.arrayContaining(["renewal_date", "premium_inr", "poc_contact_number", "poc_email_id"]));
  });

  it("treats anything malformed from the model as not shown", () => {
    const reading = cleanPolicyLeadReading({
      insured_name: 42,
      business_type: "Government",
      policy_product: "Pet insurance",
      cover_type: "XYZ",
      policy_start_date: "2026-13-01",
      policy_end_date: "2026-02-30",
      premium: "abc",
      lives_covered: "12.5",
      other_details: ["not", "a", "string"],
    });
    expect(reading).toMatchObject({
      insured_name: "",
      business_type: "",
      policy_product: "Not Specified",
      cover_type: "",
      policy_start_date: "",
      policy_end_date: "",
      premium: null,
      lives_covered: null,
      other_details: "",
    });
    const d = policyReadingToLead(reading, { today: TODAY });
    expect(d.lead.client_name).toBe("");
    expect(missingFields(d)).toContain("client_name");
  });

  it("works out the product and business type when the model left them out", () => {
    const base = fixture("sparse");
    const gpa = policyReadingToLead(cleanPolicyLeadReading({ ...base, business_type: "", cover_type: "GPA" }), { today: TODAY });
    expect(gpa.lead).toMatchObject({ business_type: "Corporate", policy_product: "Health", sub_product_name: "GPA" });
    const wc = policyReadingToLead(cleanPolicyLeadReading({ ...base, cover_type: "", plan_name: "Workmen's Compensation Policy" }), { today: TODAY });
    expect(wc.lead.policy_product).toBe("Liability");
    const person = policyReadingToLead(cleanPolicyLeadReading({ ...base, insured_name: "Meena Iyer", business_type: "", plan_name: "Individual health" }), {
      today: TODAY,
    });
    expect(person.lead.business_type).toBe("Retail");
  });

  it("gives the same form for the same reading every time", () => {
    expect(draftOf("corporate-gmc")).toEqual(draftOf("corporate-gmc"));
  });
});
