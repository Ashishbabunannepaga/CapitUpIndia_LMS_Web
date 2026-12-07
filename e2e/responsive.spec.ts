import { expect, type Page, test } from "@playwright/test";

import { createLead } from "@/server/data/leads";
import { createWorkTask } from "@/server/data/work-tasks";

import { actor, clientAddress, execute, openLocalDb, passTwoFactor, PASSWORD, retrying, USERS, type LocalDb } from "./fixtures";

// Ash (2026-12-07): every screen has to work at every screen size, phones,
// tablets, short laptop windows and big desktops. These guard the layout
// problems a sweep of every page at ten window sizes turned up.

test.describe.configure({ mode: "serial" });

const SIZES = [
  { name: "phone", width: 360, height: 740 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "short laptop", width: 1280, height: 600 },
  { name: "desktop", width: 1920, height: 1080 },
];

async function signIn(page: Page) {
  await page.setExtraHTTPHeaders({ "cf-connecting-ip": clientAddress() });
  await page.goto("/login");
  await page.getByLabel("Work email").fill(USERS.amit.email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await passTwoFactor(page);
  await expect(page).not.toHaveURL(/\/login/);
}

/** Anything wider than the window that the page would scroll sideways for. */
function sidewaysOverflow(page: Page) {
  return page.evaluate(() => {
    const width = window.innerWidth;
    const scrollsOrClips = (el: Element) => {
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (["auto", "scroll", "hidden", "clip"].includes(getComputedStyle(p).overflowX)) return true;
      }
      return false;
    };
    const wide = [...document.body.querySelectorAll("*")].filter((el) => {
      const box = el.getBoundingClientRect();
      return box.width > 0 && box.right > width + 1 && getComputedStyle(el).position !== "fixed" && !scrollsOrClips(el);
    });
    return { page: document.documentElement.scrollWidth - width, elements: wide.slice(0, 5).map((el) => el.outerHTML.slice(0, 120)) };
  });
}

let db: LocalDb;
let leadId: number;
let taskId: number;

test.beforeAll(async () => {
  db = await openLocalDb();
  await execute(db, "delete from leads where client_name like 'Responsive %'");
  const amit = await actor(db, "amit");
  leadId = await retrying(() =>
    createLead(db.ctx, amit, { client_name: "Responsive Engineering Private Limited", status: "Prospect", poc_name: "Rajesh Kumar" }),
  );
  const task = await retrying(() => createWorkTask(db.ctx, amit, { title: "Responsive check task", priority: "P3", assignee_id: amit.id }));
  taskId = task.id;
});

test.afterAll(async () => {
  await db?.dispose();
});

test("no page scrolls sideways at any screen size", async ({ page }) => {
  await signIn(page);
  for (const size of SIZES) {
    await page.setViewportSize(size);
    for (const path of ["/my-day", "/leads", "/leads?view=kanban", `/leads/${leadId}`, "/leads/new?mode=manual", "/calendar", "/tasks", `/tasks/${taskId}`]) {
      await page.goto(path);
      await page.waitForLoadState("networkidle").catch(() => {});
      const overflow = await sidewaysOverflow(page);
      expect(overflow, `${path} at ${size.name} (${size.width}x${size.height})`).toEqual({ page: 0, elements: [] });
    }
  }
});

test("the sidebar shows the person's full name next to its buttons", async ({ page }) => {
  await execute(db, "update profiles set full_name = 'Amit Kumar Sharma' where email = ?", USERS.amit.email);
  try {
    await page.setViewportSize({ width: 1280, height: 600 });
    await signIn(page);
    const name = page.locator("aside").getByText("Amit Kumar Sharma", { exact: true });
    await expect(name).toBeVisible();
    // Not cut short with an ellipsis.
    expect(await name.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  } finally {
    await execute(db, "update profiles set full_name = ? where email = ?", USERS.amit.name, USERS.amit.email);
  }
});

test("My Day's right column can be read to the end on a short laptop", async ({ page }) => {
  await page.setViewportSize({ width: 1366, height: 768 });
  await signIn(page);
  await page.goto("/my-day");
  const rail = page.getByRole("complementary", { name: "Overview" });
  await expect(rail).toBeVisible();
  // A sticky rail taller than the window hid its lower half until the end of the page.
  expect(await rail.evaluate((el) => getComputedStyle(el).position)).not.toBe("sticky");
});

test("on a phone the lead filters fold away so the leads come first", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await page.goto("/leads");
  const status = page.getByRole("combobox", { name: "Status", exact: true });
  await expect(status).toBeHidden();
  await expect(page.getByText("Renewals report")).toBeHidden();

  await page.getByRole("button", { name: /^Filters/ }).click();
  await expect(status).toBeVisible();
  await expect(page.getByText("Renewals report")).toBeVisible();
  await status.selectOption("Prospect");
  await expect(page).toHaveURL(/status=Prospect/);
  await expect(page.getByRole("button", { name: "Filters (1)" })).toBeVisible();

  // Wider screens show the filters without the button.
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(page.getByRole("button", { name: /^Filters/ })).toBeHidden();
  await expect(status).toBeVisible();
});

test("the add-lead button stays off a task's Send button and a lead's Save button", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await signIn(page);
  await page.goto(`/tasks/${taskId}`);
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add a lead" })).toHaveCount(0);
  await page.goto(`/leads/${leadId}/edit`);
  await expect(page.getByRole("button", { name: "Add a lead" })).toHaveCount(0);
  // Still there everywhere else.
  await page.goto(`/leads/${leadId}`);
  await expect(page.getByRole("button", { name: "Add a lead" })).toBeVisible();
});
