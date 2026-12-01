import { expect, type Page, test } from "@playwright/test";

import { createWorkTask } from "@/server/data/work-tasks";

import { actor, clientAddress, passTwoFactor, execute, openLocalDb, PASSWORD, queryFirst, retrying, USERS, type LocalDb, type UserKey } from "./fixtures";

// Task Grid: an admin's task is pinned in the agent's My Day header; the
// agent asks a question from there, and the admin sees it in the thread.

test.describe.configure({ mode: "serial" });

let db: LocalDb;
let taskId: number;

test.beforeAll(async () => {
  db = await openLocalDb();
  await execute(db, "delete from work_tasks where title like 'E2E grid %'");
  await execute(db, "delete from work_task_templates where name like 'E2E grid %'");
  const admin = await actor(db, "admin");
  const amit = await actor(db, "amit");
  const task = await retrying(() =>
    createWorkTask(db.ctx, admin, {
      title: "E2E grid collect KYC",
      priority: "P1",
      assignee_id: amit.id,
      due_at: new Date(Date.now() + 2 * 86_400_000).toISOString(),
      tags: "kyc",
    }),
  );
  taskId = task.id;
});

test.afterAll(async () => {
  await execute(db, "delete from work_tasks where title like 'E2E grid %'");
  await execute(db, "delete from work_task_templates where name like 'E2E grid %'");
  await db?.dispose();
});

async function shot(page: Page, name: string) {
  if (process.env.E2E_SHOTS) await page.screenshot({ path: `${process.env.E2E_SHOTS}/${name}.png`, fullPage: true });
}

async function signIn(page: Page, user: UserKey) {
  await page.setExtraHTTPHeaders({ "cf-connecting-ip": clientAddress() });
  await page.goto("/login");
  await page.getByLabel("Work email").fill(USERS[user].email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await passTwoFactor(page);
  await expect(page).not.toHaveURL(/\/login/);
}

test("the agent sees the admin's urgent task pinned on My Day and asks a question", async ({ page }) => {
  await signIn(page, "amit");
  await page.goto("/my-day");
  // P1 from an admin: the pin opens by itself.
  await expect(page.getByRole("button", { name: /1 task from admin/ })).toBeVisible();
  await expect(page.getByText("Pinned tasks")).toBeVisible();
  await page.getByRole("button", { name: /E2E grid collect KYC/ }).click();
  await expect(page.getByText(`by ${USERS.admin.name}`)).toBeVisible();
  await page.getByLabel("Message").fill("Which documents do they still owe?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Which documents do they still owe?")).toBeVisible();
  const row = await queryFirst<{ n: number }>(db, "select count(*) as n from work_task_messages where task_id = ? and kind = 'message'", taskId);
  expect(row?.n).toBe(1);
});

test("the admin reads the question in the thread and the agent's grid shows the task", async ({ page }) => {
  await signIn(page, "admin");
  await page.goto(`/tasks/${taskId}`);
  await expect(page.getByRole("heading", { name: "E2E grid collect KYC" })).toBeVisible();
  await expect(page.getByText("Which documents do they still owe?")).toBeVisible();
  await expect(page.getByText(/is waiting on your reply/)).toBeVisible();
  await page.getByLabel("Message").fill("PAN and address proof.");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("PAN and address proof.")).toBeVisible();

  await page.goto("/tasks?view=given");
  await expect(page.getByRole("link", { name: /E2E grid collect KYC/ })).toBeVisible();
});

test("an agent raises a task to the admin, who sees it pinned on My Day", async ({ page, browser }) => {
  await signIn(page, "amit");
  await page.goto("/tasks");
  await page.getByRole("button", { name: "New task" }).click();
  await page.getByLabel("Title").fill("E2E grid insurer wants signed proposal");
  await page.getByLabel("For", { exact: true }).selectOption({ label: `${USERS.admin.name} (admin)` });
  await page.getByRole("button", { name: "Create task" }).click();
  await expect(page.getByRole("heading", { name: "E2E grid insurer wants signed proposal" })).toBeVisible();
  await expect(page.getByText("Raised", { exact: true })).toBeVisible();

  const admin = await browser.newPage();
  await signIn(admin, "admin");
  await admin.goto("/my-day");
  await expect(admin.getByRole("button", { name: /raised to you/ })).toBeVisible();
  await admin.close();
});

test("an agent gives another agent a repeating task with a scheduled reminder", async ({ page }) => {
  await signIn(page, "amit");
  await page.goto("/tasks");
  await page.getByRole("button", { name: "New task" }).click();
  await page.getByLabel("Title").fill("E2E grid send the MIS");
  // Peer to peer: any teammate can be picked.
  await page.getByLabel("For", { exact: true }).selectOption({ label: USERS.neha.name });
  await page.getByLabel("Repeats").selectOption("daily");
  // Phone-alarm day dots: start from Mon to Sat, then drop Saturday and Wednesday.
  await page.getByRole("button", { name: "Mon to Sat" }).click();
  await page.getByRole("checkbox", { name: "Saturday" }).click();
  await page.getByRole("checkbox", { name: "Wednesday" }).click();
  await page.getByLabel("Time", { exact: true }).fill("23:30");
  await expect(page.getByText(/Every Mon, Tue, Thu, Fri at 23:30\. First due/)).toBeVisible();
  await page.getByLabel("Schedule a reminder").check();
  await page.locator("#task-remind-time").fill("23:00");
  await page.getByLabel("WhatsApp message").fill("Pull the numbers before lunch");
  await shot(page, "task-repeat-reminder");
  await page.getByRole("button", { name: "Create task" }).click();
  await expect(page.getByRole("heading", { name: "E2E grid send the MIS" })).toBeVisible();
  await expect(page.getByText("Every Mon, Tue, Thu, Fri")).toBeVisible();
  await expect(page.getByText("“Pull the numbers before lunch”")).toBeVisible();
  // The assignment line is history, behind its link.
  await expect(page.getByText(/assigned this to/)).toHaveCount(0);
  await page.getByRole("button", { name: /History \(1\)/ }).click();
  await expect(page.getByText(/assigned this to Neha E2E/)).toBeVisible();
  await shot(page, "task-history-open");
  const row = await queryFirst<{ repeat_days: string; remind_message: string }>(
    db,
    "select repeat_days, remind_message from work_tasks where title = 'E2E grid send the MIS'",
  );
  expect(row).toEqual({ repeat_days: "1,2,4,5", remind_message: "Pull the numbers before lunch" });
});

test("an agent saves a template and starts a task from it", async ({ page }) => {
  await signIn(page, "amit");
  await page.goto("/tasks/templates");
  await page.getByRole("button", { name: "New template" }).click();
  await page.getByLabel("Template name").fill("E2E grid follow-up");
  await page.getByLabel("Task title").fill("E2E grid call the client back");
  await page.getByLabel("Due in (days)").fill("2");
  await page.getByRole("button", { name: "Save template" }).click();
  await expect(page.getByText("E2E grid follow-up")).toBeVisible();

  await page.goto("/tasks");
  await page.getByRole("button", { name: "New task" }).click();
  await page.getByLabel("Start from a template").selectOption({ label: "E2E grid follow-up" });
  await expect(page.getByLabel("Title")).toHaveValue("E2E grid call the client back");
  await expect(page.getByLabel("Due date")).not.toHaveValue("");
  await page.getByRole("button", { name: "Create task" }).click();
  await expect(page.getByRole("heading", { name: "E2E grid call the client back" })).toBeVisible();
});
