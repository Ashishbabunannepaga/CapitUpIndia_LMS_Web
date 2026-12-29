import { expect, type Page, test } from "@playwright/test";

import { clientAddress, execute, openLocalDb, passTwoFactor, PASSWORD, queryFirst, USERS, type LocalDb, type UserKey } from "./fixtures";

// One company, several policies: a lead saved with a GMC card and a GPA card
// in one go, put in a new group of sister companies, then a sister company
// added to that group. Screenshots go to E2E_SHOTS when it is set.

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

async function shot(page: Page, name: string) {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, fullPage: true });
}

let db: LocalDb;

test.beforeAll(async () => {
  db = await openLocalDb();
  await execute(db, "delete from leads where client_name like 'Cards %'");
  await execute(db, "delete from company_groups where name like 'Cards %'");
});

test.afterAll(async () => {
  await db?.dispose();
});

test("a corporate lead saves with two policy cards in a new group", async ({ page }) => {
  await signIn(page, "amit");
  await page.goto("/leads/new?mode=manual");
  await expect(page.getByLabel("Address")).toHaveCount(0);
  await page.getByLabel("Client or company name").fill("Cards Navami Ventures");
  await page.locator("#lead_source").selectOption("Referral");
  await page.locator("#sub_product_name_input").selectOption("GMC");
  // Picking the cover files the card under its product.
  await expect(page.locator("#policy_product")).toHaveValue("Health");
  await page.locator("#type").selectOption("Renewal");
  await page.locator("#renewal_date").fill("2031-04-01");
  await page.locator("#insurer_name").fill("HDFC Ergo");
  await page.locator("#company_group_id").selectOption("new");
  await page.locator("#company_group_name").fill("Cards Navanavami Consulting");
  await page.locator("#poc_name").fill("Rajesh");

  await page.getByRole("button", { name: /Add another policy card/ }).click();
  const second = page.getByRole("region", { name: "Policy card 2" });
  // Repeated details are filled in from the first card.
  await expect(second.locator("#card0_renewal_date")).toHaveValue("2031-04-01");
  await expect(second.locator("#card0_insurer_name")).toHaveValue("HDFC Ergo");
  await second.locator("#card0_sub_product_name").selectOption("GPA");
  await expect(second.locator("#card0_policy_product")).toHaveValue("Health");
  await second.locator("#card0_renewal_date").fill("2031-06-15");
  await shot(page, "1-new-lead-two-cards");
  await page.getByRole("button", { name: "Save lead with 2 policy cards" }).click();
  await expect(page).toHaveURL(/\/leads\/\d+\?saved=created/);

  await expect(page.getByRole("heading", { name: "Policies for this company (2)" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Group: Cards Navanavami Consulting" })).toBeVisible();
  await shot(page, "2-lead-page-cards-group");

  const rows = await queryFirst<{ n: number; accounts: number; flagged: number }>(
    db,
    "select count(*) n, count(distinct account_id) accounts, sum(is_duplicate) flagged from leads where client_name = 'Cards Navami Ventures'",
  );
  expect([rows?.n, rows?.accounts, rows?.flagged]).toEqual([2, 1, 0]);
});

test("a sister company joins the group from the group's button", async ({ page }) => {
  await signIn(page, "amit");
  const lead = await queryFirst<{ id: number }>(db, "select min(id) id from leads where client_name = 'Cards Navami Ventures'");
  await page.goto(`/leads/${lead!.id}`);
  await page.getByRole("link", { name: "Add a sister company" }).click();
  await expect(page.locator("#company_group_id")).toHaveValue(/\d+/);
  await page.getByLabel("Client or company name").fill("Cards Nivaas Homes");
  await page.locator("#lead_source").selectOption("Referral");
  await page.getByRole("button", { name: "Save lead" }).click();
  await expect(page).toHaveURL(/\/leads\/\d+\?saved=created/);
  await expect(page.getByRole("link", { name: "Cards Navami Ventures" })).toBeVisible();
  await shot(page, "3-sister-company");

  await page.goto(`/leads/${lead!.id}/edit`);
  await expect(page.getByText("Other policy cards of this company")).toBeVisible();
  await shot(page, "4-edit-form");

  // Renaming the company is not blocked by its own other cards, and every card takes the new name.
  await page.getByLabel("Client or company name").fill("Cards Navami Ventures India");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page).toHaveURL(/\/leads\/\d+\?saved=/);
  const renamed = await queryFirst<{ n: number }>(db, "select count(*) n from leads where client_name = 'Cards Navami Ventures India'");
  expect(renamed?.n).toBe(2);
});
