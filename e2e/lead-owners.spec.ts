import { expect, type Page, test } from "@playwright/test";

import { addDays, todayInBusinessTz } from "@/lib/dates";
import { createLead } from "@/server/data/leads";

import { actor, clientAddress, execute, openLocalDb, passTwoFactor, PASSWORD, queryFirst, retrying, USERS, type LocalDb, type UserKey } from "./fixtures";

// Equal co-owners (2026-12-10): an admin adds a second owner on the lead
// page; the co-owner then sees and works the lead. SHOTS_DIR saves screenshots.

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
  if (process.env.SHOTS_DIR) await page.screenshot({ path: `${process.env.SHOTS_DIR}/${name}.png`, fullPage: true });
}

let db: LocalDb;
let leadId = 0;

test.beforeAll(async () => {
  db = await openLocalDb();
  await execute(db, "delete from leads where client_name like 'Co-owned %'");
  const admin = await actor(db, "admin");
  const amit = await actor(db, "amit");
  leadId = await retrying(() =>
    createLead(db.ctx, admin, {
      client_name: "Co-owned Polymers Pvt Ltd",
      renewal_date: addDays(todayInBusinessTz(), 12),
      policy_product: "Health",
      poc_name: "Rajesh",
      assigned_agent_id: amit.id,
    }),
  );
});

test.afterAll(async () => {
  await db?.dispose();
});

test("an admin adds a co-owner on the lead page, and the co-owner works the lead", async ({ page, browser }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, "admin");
  await page.goto(`/leads/${leadId}`);
  await page.getByLabel("Add an owner").selectOption({ label: USERS.neha.name });
  const owners = page.getByRole("list", { name: "Owners" });
  await expect(owners).toContainText(USERS.amit.name);
  await expect(owners).toContainText(USERS.neha.name);
  const neha = (await actor(db, "neha")).id;
  await expect
    .poll(() => queryFirst<{ n: number }>(db, "select count(*) as n from lead_owners where lead_id = ? and user_id = ?", leadId, neha).then((r) => r?.n))
    .toBe(1);
  await shot(page, "1-lead-owners");

  const agentPage = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await signIn(agentPage, "neha");
  await agentPage.goto("/leads");
  await expect(agentPage.getByRole("link", { name: "Co-owned Polymers Pvt Ltd" })).toBeVisible();
  await agentPage.getByRole("link", { name: "Co-owned Polymers Pvt Ltd" }).click();
  await expect(agentPage.getByText(`${USERS.amit.name}, ${USERS.neha.name}`).first()).toBeVisible();
  await shot(agentPage, "2-co-owner-view");
  await agentPage.close();

  // Removing Amit leaves Neha as the only owner.
  await page.getByRole("button", { name: `Remove ${USERS.amit.name}` }).click();
  await expect
    .poll(() => queryFirst<{ a: string | null }>(db, "select assigned_agent_id as a from leads where id = ?", leadId).then((r) => r?.a))
    .toBe(neha);
});
