import { expect, type Page, test } from "@playwright/test";

import { clientAddress, passTwoFactor, PASSWORD, USERS } from "./fixtures";

// The sidebar menu and the page scroll on their own. Scrolling the menu to its
// end must not carry on into the page behind it (Ash, 2026-12-07: "side bar and
// main page both are getting scrolled at a time"), and the open phone menu must
// hold the page still.

async function signIn(page: Page) {
  await page.setExtraHTTPHeaders({ "cf-connecting-ip": clientAddress() });
  await page.goto("/login");
  await page.getByLabel("Work email").fill(USERS.amit.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await passTwoFactor(page);
  await expect(page).not.toHaveURL(/\/login/);
}

/** Makes the page long enough to scroll whatever the test data holds. */
async function makePageTall(page: Page) {
  await page.evaluate(() => {
    const spacer = document.createElement("div");
    spacer.style.height = "3000px";
    document.querySelector("main")!.appendChild(spacer);
    window.scrollTo(0, 0);
  });
}

test("scrolling the desktop menu leaves the page where it is", async ({ page }) => {
  // A short laptop window, so the menu has to scroll.
  await page.setViewportSize({ width: 1280, height: 520 });
  await signIn(page);
  await makePageTall(page);

  const menu = page.locator("aside [data-sidebar-scroll]");
  await expect(menu).toBeVisible();
  // An agent's menu can fit the window; make sure it has to scroll.
  await menu.evaluate((el) => {
    const spacer = document.createElement("div");
    spacer.style.height = "800px";
    el.appendChild(spacer);
  });
  const box = (await menu.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // Well past the end of the menu.
  for (let i = 0; i < 25; i++) {
    await page.mouse.wheel(0, 200);
    await page.waitForTimeout(20);
  }
  await page.waitForTimeout(300);

  const menuScrolled = await menu.evaluate((el) => el.scrollTop);
  expect(menuScrolled).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);

  // Scrolling over the page itself still scrolls the page, and leaves the menu alone.
  await page.mouse.move(800, 300);
  await page.mouse.wheel(0, 600);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  expect(await menu.evaluate((el) => el.scrollTop)).toBe(menuScrolled);
});

test("the open phone menu holds the page still", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 640 });
  await signIn(page);
  await makePageTall(page);

  await page.getByRole("button", { name: "Open navigation" }).click();
  const drawer = page.getByRole("dialog", { name: "Navigation" });
  await expect(drawer).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).toBe("hidden");

  await page.getByRole("button", { name: "Close navigation" }).click();
  await expect(drawer).toBeHidden();
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).overflow)).not.toBe("hidden");
});
