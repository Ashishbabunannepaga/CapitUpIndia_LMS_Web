import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";

import { expect, type Page, test } from "@playwright/test";
import { PDFDocument, PDFName } from "pdf-lib";

import { createLead } from "@/server/data/leads";

import { actor, clientAddress, execute, openLocalDb, passTwoFactor, PASSWORD, queryFirst, retrying, USERS, type LocalDb, type UserKey } from "./fixtures";

// Ash (2026-12-15): policy files of 20-50 MB, compressed before they are
// stored. In the built Worker: a 26 MB scanned policy is compressed in the
// browser, posted to /leads/<id>/policy/upload (past the 4.4 MB server action
// limit and the proxy's body buffer), stored in R2 and opened for review.

test.describe.configure({ mode: "serial" });

async function signIn(page: Page, user: UserKey) {
  await page.setExtraHTTPHeaders({ "cf-connecting-ip": clientAddress() });
  await page.goto("/login");
  await page.getByLabel("Work email").fill(USERS[user].email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await passTwoFactor(page);
  await expect(page).not.toHaveURL(/\/login/);
}

/** An A4 PDF holding one lossless 300 DPI "scan" that doesn't compress on its own (~26 MB). */
async function bigScannedPdf(width = 2480, height = 3508): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const pixels = deflateSync(randomBytes(width * height * 3), { level: 1 });
  const ref = doc.context.register(
    doc.context.stream(pixels, { Type: "XObject", Subtype: "Image", Width: width, Height: height, ColorSpace: "DeviceRGB", BitsPerComponent: 8, Filter: "FlateDecode" }),
  );
  const page = doc.addPage([595, 842]);
  const name = page.node.newXObject("Scan", ref);
  page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.stream(`q 595 0 0 842 0 0 cm ${name.asString()} Do Q`)));
  return Buffer.from(await doc.save());
}

let db: LocalDb;
let compressedLead: number;
let rawLead: number;

test.beforeAll(async () => {
  db = await openLocalDb();
  await execute(db, "delete from leads where client_name like 'Bigscan %'");
  const amit = await actor(db, "amit");
  compressedLead = await retrying(() => createLead(db.ctx, amit, { client_name: "Bigscan Compressed Pvt Ltd", business_type: "Corporate", status: "Quoted" }));
  rawLead = await retrying(() => createLead(db.ctx, amit, { client_name: "Bigscan Raw Pvt Ltd", business_type: "Corporate", status: "Quoted" }));
});

test.afterAll(async () => {
  await db?.dispose();
});

async function storedSize(leadId: number): Promise<number> {
  const row = await queryFirst<{ p: string }>(db, "select policy_doc_path p from lead_transactions where lead_id = ? order by id desc", leadId);
  expect(row?.p).toMatch(new RegExp(`^policies/${leadId}/[0-9a-f-]{36}\\.pdf$`));
  const object = await db.ctx.cards.get(row!.p);
  return object ? (await object.arrayBuffer()).byteLength : -1;
}

async function openUpload(page: Page, leadId: number) {
  await page.goto(`/leads/${leadId}`);
  await page.getByRole("combobox", { name: "Lead status" }).click();
  await page.getByRole("option", { name: "Closed Won" }).click();
  return page.getByRole("dialog", { name: "Close with the policy" });
}

test("a 26 MB scanned policy is compressed in the browser and uploaded", async ({ page }) => {
  test.setTimeout(120_000);
  const pdf = await bigScannedPdf();
  expect(pdf.length).toBeGreaterThan(20 * 1024 * 1024);
  await signIn(page, "amit");
  const dialog = await openUpload(page, compressedLead);
  await expect(dialog.getByText(/up to 50 MB/)).toBeVisible();
  await expect(dialog.getByLabel(/Compress before upload/)).toBeChecked();
  await dialog.getByLabel(/Policy document/).setInputFiles({ name: "scan.pdf", mimeType: "application/pdf", buffer: pdf });
  await dialog.getByRole("button", { name: "Upload and check" }).click();
  const review = page.getByRole("dialog", { name: "Check the policy" });
  await expect(review).toBeVisible({ timeout: 90_000 });
  await expect(review.getByTestId("compression-note")).toContainText(/Compressed 2\d\.\d MB → .* \(saved \d+%\)/);
  const size = await storedSize(compressedLead);
  expect(size).toBeGreaterThan(0);
  expect(size).toBeLessThan(pdf.length / 2);
  await page.screenshot({ path: "test-results/policy-upload/1-compressed-review.png" });
});

test("with compression off, a file over the old 4 MB limit still uploads as it is", async ({ page }) => {
  test.setTimeout(120_000);
  const pdf = await bigScannedPdf(1400, 1400); // ~5.6 MB
  expect(pdf.length).toBeGreaterThan(4.4 * 1024 * 1024);
  await signIn(page, "amit");
  const dialog = await openUpload(page, rawLead);
  await dialog.getByLabel(/Compress before upload/).uncheck();
  await dialog.getByLabel(/Policy document/).setInputFiles({ name: "raw.pdf", mimeType: "application/pdf", buffer: pdf });
  await dialog.getByRole("button", { name: "Upload and check" }).click();
  await expect(page.getByRole("dialog", { name: "Check the policy" })).toBeVisible({ timeout: 90_000 });
  expect(await storedSize(rawLead)).toBe(pdf.length);
});

test("the upload route refuses other sites and signed-out callers", async ({ request }) => {
  const other = await request.post(`/leads/${rawLead}/policy/upload`, {
    headers: { Origin: "https://evil.example", "Content-Type": "application/octet-stream" },
    data: Buffer.from("%PDF-1.4\n"),
  });
  expect(other.status()).toBe(403);
  const signedOut = await request.post(`/leads/${rawLead}/policy/upload`, {
    headers: { Origin: new URL(other.url()).origin, "Content-Type": "application/octet-stream" },
    data: Buffer.from("%PDF-1.4\n"),
  });
  expect(signedOut.status()).toBe(401);
});
