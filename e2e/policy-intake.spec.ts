import { readFileSync } from "node:fs";
import { join } from "node:path";

import { expect, type Page, test } from "@playwright/test";
import { PDFDocument, StandardFonts } from "pdf-lib";

import { cleanPolicyLeadReading, policyReadingToLead } from "@/lib/ai/policy-lead";
import { todayInBusinessTz } from "@/lib/dates";
import { createLead } from "@/server/data/leads";

import { actor, BASE_URL, clientAddress, execute, openLocalDb, passTwoFactor, PASSWORD, queryFirst, retrying, USERS, type LocalDb, type UserKey } from "./fixtures";

// Add lead > Policy document (Ash, 2026-12-15): upload an older policy and
// the lead form fills itself, ready to check and save.
//
// The e2e Worker runs without an AI key, so the AI answer is played back in
// the browser (page.route) from a made-up reading put through the real
// mapping rules (src/lib/ai/policy-lead.ts). The route itself, the model
// request and the mapping have unit tests (src/lib/__tests__/policy-intake*).
// Everything after the answer is real: the review form, flags, duplicate
// check and the saved lead.

test.describe.configure({ mode: "serial" });

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(__dirname, "..", "src", "lib", "__tests__", "fixtures", "policies", `${name}.json`), "utf8"));

async function signIn(page: Page, user: UserKey) {
  await page.setExtraHTTPHeaders({ "cf-connecting-ip": clientAddress() });
  await page.goto("/login");
  await page.getByLabel("Work email").fill(USERS[user].email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await passTwoFactor(page);
  await expect(page).not.toHaveURL(/\/login/);
}

/** A made-up two-page policy schedule. */
async function policyPdf(): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  doc.addPage([595, 842]).drawText("POLICY SCHEDULE - Group Mediclaim (sample, made up)", { x: 50, y: 780, size: 14, font });
  doc.addPage([595, 842]).drawText("Annexure: member list", { x: 50, y: 780, size: 14, font });
  return Buffer.from(await doc.save());
}

/** Plays back an AI reading of the policy for the next upload, as /intake/policy would answer. */
async function answerWith(page: Page, reading: Record<string, unknown>, fileName: string) {
  const draft = policyReadingToLead(cleanPolicyLeadReading(reading), { today: todayInBusinessTz(), fileName });
  const seen: { size: number; name: string }[] = [];
  await page.route("**/intake/policy", async (route) => {
    const request = route.request();
    seen.push({ size: request.postDataBuffer()?.length ?? 0, name: decodeURIComponent(request.headers()["x-file-name"] ?? "") });
    await route.fulfill({ json: { ok: true, ...draft, fileName } });
  });
  return seen;
}

async function upload(page: Page, name: string) {
  await page.getByLabel("Policy file").setInputFiles({ name, mimeType: "application/pdf", buffer: await policyPdf() });
}

let db: LocalDb;

test.beforeAll(async () => {
  db = await openLocalDb();
  await execute(db, "delete from leads where client_name like 'Policyscan %'");
});

test.afterAll(async () => {
  await db?.dispose();
});

test("the panel says when AI is off, and the route answers plainly", async ({ page }) => {
  await signIn(page, "amit");
  await page.goto("/leads/new");
  const panel = page.getByRole("region", { name: "Policy document" });
  await expect(panel).toBeVisible();
  await expect(panel.getByRole("button", { name: "Upload policy" })).toBeDisabled();
  await expect(page.getByText(/card and policy reading are unavailable/)).toBeVisible();

  // The real route, signed in, with no AI key on this Worker.
  const res = await page.request.post("/intake/policy", {
    headers: { origin: BASE_URL, "content-type": "application/octet-stream", "x-file-name": "sample.pdf" },
    data: await policyPdf(),
  });
  expect(res.status()).toBe(200);
  expect(await res.json()).toEqual({ ok: false, error: expect.stringMatching(/AI is not configured.*add the lead manually/) });

  // Not signed in, and from another site: refused.
  const outsider = await page.request.post("/intake/policy", {
    headers: { origin: "https://evil.test", "content-type": "application/octet-stream" },
    data: await policyPdf(),
  });
  expect(outsider.status()).toBe(403);
});

test("an uploaded group policy fills the lead form, flags what's missing, and saves", async ({ page }) => {
  await signIn(page, "amit");
  await page.goto("/leads/new");
  // A phone no other spec uses, so the contact isn't flagged as already on another lead.
  const reading = { ...fixture("corporate-gmc"), insured_name: "M/S. POLICYSCAN TEXTILES PVT LTD", contact_phone: "+91 73388 41290 / 080-41234567", contact_email: "" };
  const seen = await answerWith(page, reading, "Policyscan GMC 2026.pdf");
  await upload(page, "Policyscan GMC 2026.pdf");

  await expect(page.getByText("Review the extracted lead")).toBeVisible();
  await expect(page.getByText('from the policy "Policyscan GMC 2026.pdf"')).toBeVisible();
  expect(seen).toEqual([{ size: expect.any(Number), name: "Policyscan GMC 2026.pdf" }]);
  expect(seen[0].size).toBeGreaterThan(500);

  await expect(page.getByLabel("Client or company name")).toHaveValue("Policyscan Textiles Pvt Ltd");
  await expect(page.locator("#type")).toHaveValue("Renewal");
  await expect(page.locator("#business_type")).toHaveValue("Corporate");
  await expect(page.locator("#policy_product")).toHaveValue("Health");
  await expect(page.locator("#sub_product_name_input")).toHaveValue("GMC");
  await expect(page.locator("#renewal_date")).toHaveValue("2027-03-31");
  await expect(page.locator("#premium_inr")).toHaveValue("452300");
  await expect(page.locator("#insurer_name")).toHaveValue("Example General Insurance Co. Ltd.");
  await expect(page.locator("#policy_number")).toHaveValue("EGI/GMC/2026/004512");
  await expect(page.locator("#poc_name")).toHaveValue("Rajesh Kumar");
  await expect(page.locator("#poc_designation")).toHaveValue("HR Manager");
  await expect(page.locator("#poc_contact_number")).toHaveValue("7338841290");
  await expect(page.locator("#notes")).toHaveValue(/Sum insured: ₹3,00,00,000\nLives covered: 118/);
  await expect(page.getByText("Address (from the card or policy)")).toBeVisible();

  // The email isn't on this policy: left empty and pointed out, never guessed.
  await expect(page.getByTestId("policy-missing")).toHaveText(/Contact email\./);
  await expect(page.locator("#poc_email_id")).toHaveValue("");
  const flagged = page.locator("[data-flagged]");
  await expect(flagged).toHaveCount(1);
  await expect(flagged).toContainText("Not found in the policy");
  await expect(flagged.getByLabel("Email")).toBeVisible();

  await page.locator("#lead_source").selectOption("Referral");
  await page.getByRole("button", { name: "Save lead" }).click();
  await expect(page.getByText("Lead saved.")).toBeVisible();

  const row = await queryFirst<Record<string, unknown>>(
    db,
    "select * from leads where client_name = ?",
    "Policyscan Textiles Pvt Ltd",
  );
  expect(row).toMatchObject({
    lead_type: "Renewal",
    business_type: "Corporate",
    policy_product: "Health",
    sub_product_name: "GMC",
    renewal_date: "2027-03-31",
    premium_inr: 452300,
    insurer_name: "Example General Insurance Co. Ltd.",
    policy_number: "EGI/GMC/2026/004512",
    poc_name: "Rajesh Kumar",
    poc_contact_number: "7338841290",
    address: "4th Floor, Example Tech Park, Whitefield, Bengaluru 560066",
  });
  expect(String(row?.notes)).toContain('From policy document "Policyscan GMC 2026.pdf":');
});

test("a policy for a company already in the LMS shows the duplicate warning before saving", async ({ page }) => {
  const neha = await actor(db, "neha");
  await retrying(() => createLead(db.ctx, neha, { client_name: "Policyscan Agro Foods Pvt Ltd", business_type: "Corporate", status: "Quoted" }));
  await signIn(page, "amit");
  await page.goto("/leads/new");
  await answerWith(page, { ...fixture("corporate-gmc"), insured_name: "POLICYSCAN AGRO FOODS PRIVATE LIMITED", contact_phone: "7338841291", contact_email: "agro@policyscan.test" }, "agro.pdf");
  await upload(page, "agro.pdf");
  await expect(page.getByLabel("Client or company name")).toHaveValue("Policyscan Agro Foods Private Limited");
  const warning = page.getByRole("alert").filter({ hasText: "already in the CRM" });
  await expect(warning).toBeVisible();
  await expect(warning).toContainText("Policyscan Agro Foods Pvt Ltd");
  await expect(warning).toContainText("Handled by Neha E2E");
  await expect(warning.getByRole("checkbox")).not.toBeChecked();
  await page.locator("#lead_source").selectOption("Referral");
  await page.getByRole("button", { name: "Save lead" }).click();
  // Saving needs the duplicate to be acknowledged; nothing is created silently.
  const count = await queryFirst<{ n: number }>(db, "select count(*) n from leads where client_name like 'Policyscan Agro%'");
  expect(count?.n).toBe(1);
});

test("an expired retail policy from another broker becomes a Rollover with next year's date", async ({ page }) => {
  await signIn(page, "amit");
  await page.goto("/leads/new");
  await answerWith(page, { ...fixture("retail-health-expired"), insured_name: "MR. POLICYSCAN RAVI KUMAR", contact_phone: "7338841292", contact_email: "ravi@policyscan.test" }, "ravi.pdf");
  await upload(page, "ravi.pdf");
  await expect(page.getByLabel("Client or company name")).toHaveValue("Policyscan Ravi Kumar");
  await expect(page.locator("#business_type")).toHaveValue("Retail");
  await expect(page.locator("#type")).toHaveValue("Rollover");
  await expect(page.getByText(/so the renewal date is set to its next anniversary/)).toBeVisible();
  await expect(page.getByText(/placed by Sharma Insurance Agency/)).toBeVisible();
  const renewal = await page.locator("#renewal_date").inputValue();
  expect(renewal >= todayInBusinessTz()).toBe(true);
  expect(renewal.slice(5)).toBe("11-30");
  await expect(page.locator("#poc_name")).toHaveValue("Policyscan Ravi Kumar");
  await expect(page.locator("[data-flagged]")).toHaveCount(0);
});

test("a file that isn't a PDF or photo is refused in the browser", async ({ page }) => {
  await signIn(page, "amit");
  await page.goto("/leads/new");
  let called = false;
  await page.route("**/intake/policy", (route) => {
    called = true;
    return route.abort();
  });
  await page.getByLabel("Policy file").setInputFiles({ name: "notes.docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", buffer: Buffer.from("PK") });
  await expect(page.getByRole("alert").filter({ hasText: "Use a PDF" })).toContainText("Use a PDF or a JPEG, PNG or WebP photo of the policy.");
  expect(called).toBe(false);
});

test("a file over the 12 MB read limit is refused in the browser, with a way to add it by hand", async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page, "amit");
  await page.goto("/leads/new");
  let called = false;
  await page.route("**/intake/policy", (route) => {
    called = true;
    return route.abort();
  });
  // Random bytes behind a PDF header: nothing to compress, so it stays over the limit.
  const big = Buffer.concat([Buffer.from("%PDF-1.7\n"), Buffer.from(crypto.getRandomValues(new Uint8Array(65_536)).buffer)]);
  const file = Buffer.concat(Array.from({ length: 200 }, () => big));
  expect(file.length).toBeGreaterThan(12 * 1024 * 1024);
  await page.getByLabel("Policy file").setInputFiles({ name: "huge scan.pdf", mimeType: "application/pdf", buffer: file });
  const alert = page.getByRole("alert").filter({ hasText: "too large to read automatically" });
  await expect(alert).toBeVisible({ timeout: 60_000 });
  expect(called).toBe(false);
  await alert.getByRole("button", { name: "Add manually instead" }).click();
  await expect(page.getByRole("tab", { name: "Add manually" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByLabel("Client or company name")).toHaveValue("");
});

test("when a second policy can't be read, the form already being checked keeps what was typed, and nothing is saved", async ({ page }) => {
  await signIn(page, "amit");
  await page.goto("/leads/new");
  const before = await queryFirst<{ n: number }>(db, "select count(*) n from leads where client_name like 'Policyscan%'");
  await answerWith(page, { ...fixture("motor"), insured_name: "POLICYSCAN MEENA IYER", contact_phone: "7338841293" }, "first.pdf");
  await upload(page, "first.pdf");
  await expect(page.getByLabel("Client or company name")).toHaveValue("Policyscan Meena Iyer");
  await page.locator("#poc_email_id").fill("meena@policyscan.test");
  await page.locator("#notes").fill("Typed by the agent before the next upload");

  // The next file fails the way the server reports it (AI busy, unreadable, locked...).
  await page.unroute("**/intake/policy");
  await page.route("**/intake/policy", (route) =>
    route.fulfill({ json: { ok: false, error: "The AI couldn't read this file (it may be blank, too blurred or damaged). Try a clearer copy, or add the lead manually." } }),
  );
  await upload(page, "second.pdf");
  await expect(page.getByRole("alert").filter({ hasText: "couldn't read this file" })).toBeVisible();
  await expect(page.getByLabel("Client or company name")).toHaveValue("Policyscan Meena Iyer");
  await expect(page.locator("#poc_email_id")).toHaveValue("meena@policyscan.test");
  await expect(page.locator("#notes")).toHaveValue("Typed by the agent before the next upload");

  // The real route failing (no AI key on this Worker) saves nothing either.
  await page.unroute("**/intake/policy");
  await upload(page, "third.pdf");
  await expect(page.getByRole("alert").filter({ hasText: "AI is not configured" })).toBeVisible();
  await expect(page.locator("#notes")).toHaveValue("Typed by the agent before the next upload");
  const after = await queryFirst<{ n: number }>(db, "select count(*) n from leads where client_name like 'Policyscan%'");
  expect(after?.n).toBe(before?.n);
});
