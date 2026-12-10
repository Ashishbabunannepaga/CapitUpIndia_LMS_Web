import { expect, type Page, test } from "@playwright/test";

import { addDays, todayInBusinessTz } from "@/lib/dates";
import { createLead } from "@/server/data/leads";

import { actor, clientAddress, execute, openLocalDb, passTwoFactor, PASSWORD, queryFirst, retrying, USERS, type LocalDb, type UserKey } from "./fixtures";

// The admins' unassigned queue (2026-12-10): unassigned renewals on the
// calendar with an Assign picker, Leads filters remembered after opening a
// lead (until sign-out), assigning from the table row, and Split evenly.
// SHOTS_DIR=<folder> also saves screenshots of each screen.

test.describe.configure({ mode: "serial" });

const today = todayInBusinessTz();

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

async function ownerOf(name: string): Promise<string | null> {
  const row = await queryFirst<{ assigned_agent_id: string | null }>(db, "select assigned_agent_id from leads where client_name = ?", name);
  return row?.assigned_agent_id ?? null;
}

test.beforeAll(async () => {
  db = await openLocalDb();
  await execute(db, "delete from leads where client_name like 'Pool %'");
  const admin = await actor(db, "admin");
  const add = (client_name: string, days: number, extra: Record<string, unknown> = {}) =>
    retrying(() =>
      createLead(db.ctx, admin, {
        client_name,
        renewal_date: addDays(today, days),
        policy_product: "Health",
        assigned_agent_id: null,
        ...extra,
      }),
    );
  await add("Pool Today Textiles", 0);
  await add("Pool Alpha Foods", 3);
  await add("Pool Beta Steels", 6, { business_type: "Retail", policy_product: "Motor" });
  await add("Pool Gamma Pharma", 9);
  await add("Pool Delta Logistics", 12);
});

test.afterAll(async () => {
  await db?.dispose();
});

test("an admin sees unassigned renewals on the calendar and assigns one there", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, "admin");
  await page.goto("/calendar");
  const chip = page.getByRole("button", { name: /Unassigned/ });
  await expect(chip).toBeVisible();
  await chip.click();
  await expect(page).toHaveURL(/show=unassigned/);
  await expect(page.getByText("Renewal due: Pool Today Textiles (Health)")).toBeVisible();
  await shot(page, "1-calendar-unassigned");

  await page.getByLabel("Assign Pool Today Textiles to").selectOption({ label: USERS.amit.name });
  await expect.poll(() => ownerOf("Pool Today Textiles")).not.toBeNull();

  // Next month loads from the server and keeps the chip.
  await page.getByRole("link", { name: "Next month" }).click();
  await expect(page).toHaveURL(/month=\d{4}-\d{2}.*show=unassigned/);
});

test("Leads keeps its filters after opening a lead, and the row picker assigns", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, "admin");
  await page.getByRole("link", { name: /^Unassigned/ }).first().click();
  await expect(page).toHaveURL(/agent=unassigned/);
  await expect(page).toHaveURL(/sort=renewal_asc/);
  await expect(page.getByRole("link", { name: "Pool Alpha Foods" })).toBeVisible();
  await shot(page, "2-leads-unassigned-queue");

  await page.getByRole("link", { name: "Pool Alpha Foods" }).click();
  await expect(page).toHaveURL(/\/leads\/\d+$/);
  await page.getByRole("link", { name: "Leads", exact: true }).first().click();
  await expect(page).toHaveURL(/agent=unassigned/);

  // The sidebar's Leads link follows the same remembered filters.
  await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Leads", exact: true })).toHaveAttribute(
    "href",
    /agent=unassigned/,
  );

  await page.getByLabel("Agent for Pool Alpha Foods").selectOption({ label: USERS.neha.name });
  await expect.poll(() => ownerOf("Pool Alpha Foods")).not.toBeNull();
  await expect(page.getByRole("link", { name: "Pool Alpha Foods" })).toBeHidden();
  await expect(page).toHaveURL(/agent=unassigned/);
});

test("Split evenly shares the selected leads across the picked agents", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await signIn(page, "admin");
  await page.goto("/leads?agent=unassigned&sort=renewal_asc&q=Pool");
  for (const name of ["Pool Beta Steels", "Pool Gamma Pharma", "Pool Delta Logistics"]) {
    await page.getByLabel(`Select ${name}`).check();
  }
  await page.getByRole("button", { name: "Split evenly" }).click();
  await page.getByLabel(USERS.amit.name, { exact: true }).check();
  await page.getByLabel(USERS.neha.name, { exact: true }).check();
  await shot(page, "3-split-evenly");
  await page.getByRole("button", { name: "Share across 2 agents" }).click();
  const amit = (await actor(db, "amit")).id;
  const neha = (await actor(db, "neha")).id;
  // The shared leads leave the Unassigned list (and the bar with them) once the page refreshes.
  await expect
    .poll(async () => [await ownerOf("Pool Beta Steels"), await ownerOf("Pool Gamma Pharma"), await ownerOf("Pool Delta Logistics")])
    .toEqual([amit, neha, amit]);
  await expect(page.getByText("No leads match these filters.")).toBeVisible();
});

test("signing out forgets the remembered filters", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto("/leads?agent=unassigned");
  await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Leads", exact: true })).toHaveAttribute(
    "href",
    /agent=unassigned/,
  );
  await page.getByRole("button", { name: "Sign out" }).first().click();
  await expect(page).toHaveURL(/\/login/);
  await signIn(page, "admin");
  await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Leads", exact: true })).toHaveAttribute(
    "href",
    "/leads",
  );
});
