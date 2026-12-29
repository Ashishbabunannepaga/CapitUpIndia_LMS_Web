import { expect, type Page, test } from "@playwright/test";

import { createLead, setLeadStatus } from "@/server/data/leads";

import { actor, clientAddress, execute, openLocalDb, passTwoFactor, PASSWORD, retrying, USERS, type LocalDb, type UserKey } from "./fixtures";

// Closed Won by month (2026-12-09): the My Day card for admins shows this
// month's count and opens the month's list on the Admin sidebar page.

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

let db: LocalDb;

test.beforeAll(async () => {
  db = await openLocalDb();
  await execute(db, "delete from leads where client_name like 'Monthly Won %'");
  const admin = await actor(db, "admin");
  const id = await retrying(() =>
    createLead(db.ctx, admin, { client_name: "Monthly Won Textiles", status: "Quoted", policy_product: "Health", poc_name: "Kiran" }),
  );
  await retrying(() => setLeadStatus(db.ctx, admin, id, "Closed Won"));
});

test.afterAll(async () => {
  await db?.dispose();
});

test("an admin opens this month's Closed Won list from the My Day card", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto("/my-day");
  const card = page.getByRole("link", { name: /Closed Won this month/ });
  await expect(card).toBeVisible();
  await card.click();
  await expect(page).toHaveURL(/\/admin\/closed-won/);
  await expect(page.getByRole("heading", { name: /Closed Won ·/ })).toBeVisible();
  await expect(page.getByRole("link", { name: "Monthly Won Textiles" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Excel" })).toHaveAttribute("href", /\/admin\/closed-won\/export\?month=\d{4}-\d{2}/);
  await expect(page.getByRole("link", { name: "Closed Won by month" }).first()).toBeVisible();
});

test("agents don't get the card or the page", async ({ page }) => {
  await signIn(page, "amit");
  await page.goto("/my-day");
  await expect(page.getByRole("link", { name: /Closed Won this month/ })).toHaveCount(0);
  await page.goto("/admin/closed-won");
  await expect(page).toHaveURL(/\/my-day/);
  const response = await page.request.get("/admin/closed-won/export");
  expect(response.status()).toBe(403);
});
