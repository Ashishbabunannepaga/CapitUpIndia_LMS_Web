import { expect, type Page, test } from "@playwright/test";

import { createLead } from "@/server/data/leads";

import { actor, clientAddress, execute, openLocalDb, passTwoFactor, PASSWORD, queryFirst, retrying, USERS, type LocalDb, type UserKey } from "./fixtures";

// The shared motion parts in a real browser: hold to confirm on Delete, the
// sliding tab pill, and the loading skeletons. Motion must never change what
// a click does, only how it looks.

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
let leadId: number;

test.beforeAll(async () => {
  db = await openLocalDb();
  await execute(db, "delete from leads where client_name like 'Motion %'");
  const amit = await actor(db, "amit");
  leadId = await retrying(() => createLead(db.ctx, amit, { client_name: "Motion Hold Co" }));
});

test.afterAll(async () => {
  await db?.dispose();
});

test("Delete needs a press and hold; a quick tap only shows the hint", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto(`/leads/${leadId}`);
  const remove = page.getByRole("button", { name: "Delete" });
  await expect(remove).toHaveAccessibleDescription("Hold to delete");

  // A plain click is a tap: nothing is deleted, the hint appears.
  await remove.click();
  await expect(page.getByRole("status").filter({ hasText: "Hold to delete" })).toBeVisible();
  await page.waitForTimeout(500);
  expect(await queryFirst(db, "select id from leads where id = ?", leadId)).not.toBeNull();

  // Let go halfway: still nothing.
  await remove.click({ delay: 400 });
  await page.waitForTimeout(300);
  expect(await queryFirst(db, "select id from leads where id = ?", leadId)).not.toBeNull();

  // Hold past a second: the lead goes to the bin and the page returns to Leads.
  await remove.click({ delay: 1300 });
  await expect(page).toHaveURL(/\/leads(\?|$)/);
  await expect.poll(() => queryFirst(db, "select id from leads where id = ?", leadId)).toBeNull();
});

test("the tab pill slides under the chosen tab", async ({ page }) => {
  await signIn(page, "amit");
  await page.goto("/leads/new");
  const tabs = page.getByRole("tablist", { name: "How to add the lead" });
  await expect(tabs).toHaveAttribute("data-glide", "");
  const pill = tabs.locator(".motion-pill");
  const manual = tabs.getByRole("tab", { name: "Add manually" });

  await manual.click();
  await expect(manual).toHaveAttribute("aria-selected", "true");
  // After the glide settles, the pill sits under "Add manually".
  await expect
    .poll(async () => {
      const [p, t] = await Promise.all([pill.boundingBox(), manual.boundingBox()]);
      return p && t ? Math.round(Math.abs(p.x - t.x) + Math.abs(p.width - t.width)) : 999;
    })
    .toBeLessThan(3);
});

test("list screens show their skeleton with the real heading while loading", async ({ page }) => {
  await signIn(page, "amit");
  // Hold the Leads request so the loading screen stays up long enough to see.
  await page.goto("/my-day");
  // Let the sidebar's prefetches settle first, so the held request is the click's.
  await page.waitForLoadState("networkidle");
  await page.route(/\/leads(\?.*)?$/, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await page.getByRole("link", { name: "Leads", exact: true }).first().click();
  await expect(page.locator('[aria-busy="true"] h1')).toHaveText("Leads");
  await expect(page.getByRole("heading", { name: "Leads" })).toBeVisible();
  await expect(page.locator('[aria-busy="true"]')).toHaveCount(0, { timeout: 15_000 });
});

test("reduced motion: the skeleton and progress bars stand still", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/login");
  // A probe element with the skeleton class: its animation must be switched off.
  const name = await page.evaluate(
    `(() => { const probe = document.createElement("div"); probe.className = "motion-skeleton"; document.body.appendChild(probe); return getComputedStyle(probe).animationName; })()`,
  );
  expect(name).toBe("none");
});
