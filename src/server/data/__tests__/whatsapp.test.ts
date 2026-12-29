import { vi } from "vitest";
vi.mock("server-only", () => ({}));

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";

import { notifications, workTaskMessages, workTasks } from "../../db/schema";
import type { WhatsAppAlert } from "../../whatsapp/client";
import { validSignature } from "../../whatsapp/client";
import {
  claimWhatsAppInbound,
  clientAutoReply,
  getWhatsAppLeadDraft,
  handleWhatsAppReply,
  looksLikeClientDetails,
  normalizeWhatsAppPhone,
  sendWhatsAppAlerts,
  setWhatsApp,
  setWhatsAppClientReply,
  WHATSAPP_HELP,
  type WhatsAppHelpers,
} from "../whatsapp";
import { createLead } from "../leads";
import { createWorkTask, markTaskRead, NEED_UPDATE_PREFIX, nudgeWorkTask, postTaskMessage } from "../work-tasks";
import { testWorld } from "./helpers";

describe("normalizeWhatsAppPhone", () => {
  it("takes 10-digit Indian mobiles (with or without +91 / 0) and stores them with 91", () => {
    expect(normalizeWhatsAppPhone("98765 43210")).toBe("919876543210");
    expect(normalizeWhatsAppPhone("+91 98765-43210")).toBe("919876543210");
    expect(normalizeWhatsAppPhone("098765 43210")).toBe("919876543210");
    expect(() => normalizeWhatsAppPhone("12345")).toThrow();
    expect(() => normalizeWhatsAppPhone("98765 432101")).toThrow(); // 11 digits
    expect(() => normalizeWhatsAppPhone("+1 415 555 0100")).toThrow();
  });
});

describe("validSignature", () => {
  it("accepts Meta's HMAC and rejects anything else", async () => {
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("s3cret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("{}")));
    const hex = [...mac].map((b) => b.toString(16).padStart(2, "0")).join("");
    expect(await validSignature("s3cret", "{}", `sha256=${hex}`)).toBe(true);
    expect(await validSignature("s3cret", "{ }", `sha256=${hex}`)).toBe(false);
    expect(await validSignature("s3cret", "{}", null)).toBe(false);
  });
});

describe("WhatsApp task alerts", () => {
  let w: Awaited<ReturnType<typeof testWorld>>;
  beforeAll(async () => {
    w = await testWorld();
  });
  afterAll(() => w.dispose());

  it("only admins set numbers", async () => {
    await expect(setWhatsApp(w.ctx, w.amit, w.amit.id, "9876543210", true)).rejects.toThrow();
  });

  it("sends task alerts once to people with it on, and Done / Snooze replies act as them", async () => {
    await setWhatsApp(w.ctx, w.admin, w.amit.id, "98765 43210", true);
    const task = await createWorkTask(w.ctx, w.admin, { title: "Zenith quote", assignee_id: w.amit.id });
    await createWorkTask(w.ctx, w.admin, { title: "Neha has no WhatsApp", assignee_id: w.neha.id });

    const sent: WhatsAppAlert[] = [];
    const send = async (a: WhatsAppAlert) => {
      sent.push(a);
      return { ok: true as const, id: `wamid.${sent.length}` };
    };
    expect(await sendWhatsAppAlerts(w.ctx, send)).toBe(1);
    expect(await sendWhatsAppAlerts(w.ctx, send)).toBe(0);
    expect(sent[0]).toMatchObject({ to: "919876543210", taskId: task.id });
    expect(sent[0].title).toMatch(/^New task from/);

    // Strangers get nothing back; a snooze then done from Amit's phone act on the task.
    expect(await handleWhatsAppReply(w.ctx, { from: "919999999999", payload: `done:${task.id}` })).toBeNull();
    expect(await handleWhatsAppReply(w.ctx, { from: "919876543210", payload: `snooze:${task.id}` })).toMatch(/Snoozed/);
    let row = await w.ctx.db.query.workTasks.findFirst({ where: eq(workTasks.id, task.id) });
    expect(row?.snoozed_until).toBeTruthy();
    const [n] = await w.ctx.db.select().from(notifications).where(eq(notifications.whatsapp_msg_id, "wamid.1"));
    // An admin's task is closed only by that admin, so Done from the agent is refused with the reason.
    expect(await handleWhatsAppReply(w.ctx, { from: "919876543210", text: "done", contextId: n.whatsapp_msg_id! })).toMatch(
      /^Only Asha Admin can close this task/,
    );
    row = await w.ctx.db.query.workTasks.findFirst({ where: eq(workTasks.id, task.id) });
    expect(row?.status).toBe("todo");
  });

  it("sends only task assignments, renewal steps, new lead owners, Closed Won, daily updates and policy pending; every other bell item stays off WhatsApp", async () => {
    // Ash, 2026-12-12: the team got task updates on WhatsApp on a Saturday.
    await setWhatsApp(w.ctx, w.admin, w.neha.id, "98765 43299", true);
    const task = await createWorkTask(w.ctx, w.admin, { title: "Allow-list task", assignee_id: w.neha.id });
    const lead = await createLead(w.ctx, w.admin, { client_name: "Allow List Ltd", assigned_agent_id: w.neha.id });
    const send = async () => ({ ok: true as const, id: "wamid.clear" });
    await sendWhatsAppAlerts(w.ctx, send); // the setup's own alerts, out of the way

    const now = new Date().toISOString();
    const item = (title: string, ids: { task?: boolean; lead?: boolean } = {}) => ({
      user_id: w.neha.id,
      kind: "other" as const,
      title,
      body: "details",
      task_id: ids.task ? task.id : null,
      lead_id: ids.lead ? lead : null,
      created_at: now,
    });
    const kept = [
      item("New task from Admin: Call Zenith", { task: true }),
      item("Task handed to you by Admin: Call Zenith", { task: true }),
      item("Admin raised a task: Call Zenith", { task: true }),
      item("Renewal step: Allow List Ltd (Health) T-10", { lead: true }),
      item("Lead owner: Allow List Ltd", { lead: true }),
      item("Lead owner: 12 leads"),
      item("Closed Won: Allow List Ltd (Health)", { lead: true }),
      // Back on WhatsApp, inside the working calendar (working-calendar.test.ts).
      item("Daily update due: send today's update by midnight"),
      item("Daily updates missed: Amit Agent (12 Dec 2026)"),
      item("Policy pending: Allow List Ltd", { lead: true }),
    ];
    const off = [
      item("Due soon: Call Zenith", { task: true }),
      item("Due now: Call Zenith", { task: true }),
      item("Overdue by 2h: Call Zenith", { task: true }),
      item("Still not done: Call Zenith", { task: true }),
      item("Repeating task: Call Zenith", { task: true }),
      item("Reminder: Call Zenith", { task: true }),
      item(`${NEED_UPDATE_PREFIX} Call Zenith`, { task: true }),
      item("Approval needed from you: Call Zenith", { task: true }),
      item("Approved by Admin: Call Zenith", { task: true }),
      item("Admin finished: Call Zenith", { task: true }),
      { ...item("Admin replied on: Call Zenith", { task: true }), created_at: new Date(Date.now() - 5 * 60_000).toISOString() },
      { ...item("Admin sent a voice note on: Call Zenith", { task: true }), created_at: new Date(Date.now() - 5 * 60_000).toISOString() },
      item("Stale lead: Allow List Ltd", { lead: true }),
      // A renewal-step title on a task (the old Task Grid playbook steps) is a task update, not a renewal alert.
      item("Renewal step: old Task Grid step", { task: true }),
    ];
    // D1 caps variables per statement, so a few rows at a time.
    const rows = [...kept, ...off];
    for (let i = 0; i < rows.length; i += 5) await w.ctx.db.insert(notifications).values(rows.slice(i, i + 5));

    const sent: WhatsAppAlert[] = [];
    const collect = async (a: WhatsAppAlert) => {
      sent.push(a);
      return { ok: true as const, id: `wamid.allow.${sent.length}` };
    };
    expect(await sendWhatsAppAlerts(w.ctx, collect, new Date(), "https://lms.example")).toBe(kept.length);
    expect(sent.map((a) => a.title).sort()).toEqual(kept.map((k) => k.title).sort());
    expect(sent.every((a) => a.to === "919876543299")).toBe(true);
    // Nothing waits to go out later either.
    expect(await sendWhatsAppAlerts(w.ctx, collect, new Date(Date.now() + 2 * 60 * 60_000))).toBe(0);
  });

  it("can't act on someone else's task", async () => {
    const other = await createWorkTask(w.ctx, w.admin, { title: "For Neha", assignee_id: w.neha.id });
    const answer = await handleWhatsAppReply(w.ctx, { from: "919876543210", payload: `done:${other.id}` });
    expect(answer).not.toMatch(/^Done/);
    const row = await w.ctx.db.query.workTasks.findFirst({ where: eq(workTasks.id, other.id) });
    expect(row?.status).toBe("todo");
  });
});

describe("WhatsApp messages from the team", () => {
  let w: Awaited<ReturnType<typeof testWorld>>;
  const AMIT = "919876543210";
  const ASHA = "919800000001";
  beforeAll(async () => {
    w = await testWorld();
    await setWhatsApp(w.ctx, w.admin, w.amit.id, "98765 43210", true);
    await setWhatsApp(w.ctx, w.admin, w.admin.id, "98000 00001", true);
  });
  afterAll(() => w.dispose());

  /** Sends Amit an alert for a new task and returns the task and the alert's wamid. */
  async function alerted(title: string) {
    const task = await createWorkTask(w.ctx, w.admin, { title, assignee_id: w.amit.id });
    let id = "";
    await sendWhatsAppAlerts(w.ctx, async (a) => {
      id = `wamid.${a.taskId}.${Math.random()}`;
      return { ok: true as const, id };
    });
    return { task, wamid: id };
  }

  it("answers the test message's buttons and help", async () => {
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, payload: "done:0" })).toMatch(/test message/);
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, text: "Hi" })).toBe(WHATSAPP_HELP);
  });

  it("puts a reply to an alert into that task's chat, as the person", async () => {
    const { task, wamid } = await alerted("Collect KYC from Zenith");
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, text: "Asked them, PAN coming tomorrow", contextId: wamid })).toMatch(/Added to the chat/);
    const [m] = await w.ctx.db
      .select()
      .from(workTaskMessages)
      .where(and(eq(workTaskMessages.task_id, task.id), eq(workTaskMessages.author_id, w.amit.id)));
    expect(m).toMatchObject({ author_id: w.amit.id, body: "Asked them, PAN coming tomorrow", via: "text" });
    // Someone else's alert id does nothing for Asha's number.
    expect(await handleWhatsAppReply(w.ctx, { from: ASHA, text: "hello there", contextId: wamid }, {})).toBe(WHATSAPP_HELP);
  });

  it("keeps a voice-note reply with its transcript, and spoken commands work", async () => {
    const { task, wamid } = await alerted("Call Zenith about the claim");
    const ogg = new Uint8Array(4000);
    ogg.set([0x4f, 0x67, 0x67, 0x53]);
    const helpers: WhatsAppHelpers = { fetchMedia: async () => ogg, transcribe: async () => "Spoke to them, claim form sent" };
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, audioId: "123", contextId: wamid }, helpers)).toMatch(/Added to the chat/);
    const [m] = await w.ctx.db
      .select()
      .from(workTaskMessages)
      .where(and(eq(workTaskMessages.task_id, task.id), eq(workTaskMessages.author_id, w.amit.id)));
    expect(m.via).toBe("voice");
    expect(m.audio_key).toMatch(new RegExp(`^task-voice/${task.id}/.+\\.ogg$`));
    expect(m.body).toBe("Spoke to them, claim form sent");

    const done = { ...helpers, transcribe: async () => "Done." };
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, audioId: "124", contextId: wamid }, done)).toMatch(/^Only Asha Admin can close/);
    const row = await w.ctx.db.query.workTasks.findFirst({ where: eq(workTasks.id, task.id) });
    expect(row?.status).not.toBe("done");
  });

  it("creates tasks from a message under the app's rules", async () => {
    let asked = "";
    const helpers: WhatsAppHelpers = {
      drafts: async (_person, request) => {
        asked = request;
        return [
          { title: "Send the GMC quote", description: "", assignee_id: w.amit.id, priority: "P1", due_date: "", tags: ["gmc"] },
          { title: "Chase Neha's renewal", description: "", assignee_id: w.neha.id, priority: "P2", due_date: "", tags: [] },
        ];
      },
    };
    const answer = await handleWhatsAppReply(w.ctx, { from: ASHA, text: "Amit: send the GMC quote today" }, helpers);
    expect(asked).toBe("Amit: send the GMC quote today");
    expect(answer).toMatch(/Created 2 tasks/);
    expect(answer).toMatch(/for Amit Agent/);

    // Peer to peer: an agent can give work to another agent too.
    const fromAmit = await handleWhatsAppReply(w.ctx, { from: AMIT, text: "todo: send the GMC quote" }, helpers);
    expect(fromAmit).toMatch(/Created 2 tasks/);
    expect(fromAmit).not.toMatch(/Not created/);
  });

  it("answers questions with the person's own facts, and says when AI is off", async () => {
    let facts = "";
    const answer = await handleWhatsAppReply(w.ctx, { from: AMIT, text: "what is overdue?" }, {
      ask: async (_p, _q, f) => {
        facts = f;
        return "Nothing is overdue.";
      },
    });
    expect(answer).toBe("Nothing is overdue.");
    expect(facts).toMatch(/Person: Amit Agent/);
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, text: "what is overdue?" }, { ask: async () => Promise.reject(new Error("AI is busy")) })).toBe("AI is busy");
  });

  it("handles each delivery once", async () => {
    expect(await claimWhatsAppInbound(w.ctx, "wamid.same")).toBe(true);
    expect(await claimWhatsAppInbound(w.ctx, "wamid.same")).toBe(false);
  });

  it("sends the admins' client auto-reply at most once a day per number", async () => {
    await expect(setWhatsAppClientReply(w.ctx, w.amit, "Hi")).rejects.toThrow();
    expect(await clientAutoReply(w.ctx, "919111111111")).toBeNull();
    await setWhatsAppClientReply(w.ctx, w.admin, "Thanks, we will call you back.");
    const at = new Date("2026-11-26T05:00:00Z");
    expect(await clientAutoReply(w.ctx, "919111111111", at)).toBe("Thanks, we will call you back.");
    expect(await clientAutoReply(w.ctx, "919111111111", at)).toBeNull();
    expect(await clientAutoReply(w.ctx, "919111111111", new Date("2026-11-27T05:00:00Z"))).toBe("Thanks, we will call you back.");
  });

  it("turns a forwarded message, a photo or a PDF into a lead draft only its maker can open", async () => {
    const seen: string[] = [];
    const helpers: WhatsAppHelpers = {
      appUrl: "https://lms.example/",
      fetchMedia: async () => new Uint8Array([1, 2, 3]),
      readLead: async (_person, source) => {
        seen.push(source.kind === "text" ? `text:${source.text}` : source.kind);
        return { lead: { client_name: "Zenith Foods", poc_name: "Ravi", poc_contact_number: "9876500000", policy_product: "GMC" }, dropped: [] };
      },
    };
    const at = new Date("2026-11-26T06:00:00Z");
    const forwarded = await handleWhatsAppReply(w.ctx, { from: AMIT, text: "Need GMC quote for 80 staff. Ravi 9876500000", forwarded: true }, helpers, at);
    expect(forwarded).toMatch(/Lead draft ready: Zenith Foods/);
    const id = /\/leads\/new\?wa=([0-9a-f-]{36})/.exec(forwarded ?? "")?.[1];
    expect(id).toBeTruthy();
    expect(forwarded).toContain("https://lms.example/leads/new?wa=");

    // "lead:" works without forwarding; photos and PDFs go through the same reader.
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, text: "lead: Zenith Foods, Ravi 9876500000" }, helpers, at)).toMatch(/Lead draft ready/);
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, media: { id: "55", kind: "image" } }, helpers, at)).toMatch(/Lead draft ready/);
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, media: { id: "56", kind: "pdf" } }, helpers, at)).toMatch(/Lead draft ready/);
    expect(seen).toEqual(["text:Need GMC quote for 80 staff. Ravi 9876500000", "text:Zenith Foods, Ravi 9876500000", "image", "pdf"]);

    const draft = await getWhatsAppLeadDraft(w.ctx, w.amit, id!, at);
    expect(draft?.lead).toMatchObject({ client_name: "Zenith Foods" });
    // Not for anyone else, admins included, and gone after a week.
    expect(await getWhatsAppLeadDraft(w.ctx, w.admin, id!, at)).toBeNull();
    expect(await getWhatsAppLeadDraft(w.ctx, w.amit, id!, new Date("2026-12-04T06:00:00Z"))).toBeNull();
    expect(await getWhatsAppLeadDraft(w.ctx, w.amit, "not-an-id", at)).toBeNull();
  });

  it("spots pasted client details but leaves questions and short notes alone", () => {
    const pasted = "Hi, this is Anil Mehta from Kaveri Logistics. We need GPA and WC cover. Please call me on 99887 76655. Thanks";
    expect(looksLikeClientDetails(pasted)).toBe(true);
    expect(looksLikeClientDetails("Mail anil@kaverilogistics.example about the Kaveri Logistics GPA quote we discussed on the call today")).toBe(true);
    expect(looksLikeClientDetails("Can you tell me which renewals are due this week for 99887 76655 and the other clients?")).toBe(false);
    expect(looksLikeClientDetails("call 99887 76655")).toBe(false);
    expect(looksLikeClientDetails("What is overdue for me this week, and which of my leads have not been touched in a while")).toBe(false);
  });

  it("says so when no client is found or reading is off", async () => {
    const empty: WhatsAppHelpers = { readLead: async () => ({ lead: { client_name: "" }, dropped: [] }) };
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, text: "ok see you", forwarded: true }, empty)).toMatch(/couldn't find a client/);
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, media: { id: "57", kind: "image" } }, {})).toMatch(/isn't switched on/);
    const failing: WhatsAppHelpers = { fetchMedia: async () => new Uint8Array([1]), readLead: async () => { throw new Error("AI is busy."); } };
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, media: { id: "58", kind: "pdf" } }, failing)).toBe("AI is busy.");
  });
});

describe("Need update over WhatsApp", () => {
  let w: Awaited<ReturnType<typeof testWorld>>;
  const AMIT = "919876543210";
  const sent: WhatsAppAlert[] = [];
  const send = async (a: WhatsAppAlert) => {
    sent.push(a);
    return { ok: true as const, id: `wamid.need.${sent.length}` };
  };
  const later = (ms: number) => new Date(Date.now() + ms);
  beforeAll(async () => {
    w = await testWorld();
    await setWhatsApp(w.ctx, w.admin, w.amit.id, "98765 43210", true);
    await setWhatsApp(w.ctx, w.admin, w.admin.id, "98000 00001", true);
  });
  afterAll(() => w.dispose());

  it("keeps the ask and the chat replies in the app: nothing goes to WhatsApp", async () => {
    const task = await createWorkTask(w.ctx, w.admin, { title: "Kaveri GMC renewal", assignee_id: w.amit.id });
    expect(await sendWhatsAppAlerts(w.ctx, send)).toBe(1); // the "New task from" alert
    sent.length = 0;

    await nudgeWorkTask(w.ctx, w.admin, task.id, new Date(), "Did they share the claims data?");
    const chat = await w.ctx.db.select().from(workTaskMessages).where(eq(workTaskMessages.task_id, task.id));
    expect(chat.slice(1).map((m) => [m.kind, m.body])).toEqual([
      ["system", `${w.admin.full_name} asked for an update.`],
      ["message", "Did they share the claims data?"],
    ]);
    // The ask is in Amit's bell, not on WhatsApp.
    const ask = await w.ctx.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.user_id, w.amit.id), eq(notifications.task_id, task.id), isNull(notifications.read_at)));
    expect(ask.map((n) => n.title)).toContain(`${NEED_UPDATE_PREFIX} Kaveri GMC renewal`);
    expect(await sendWhatsAppAlerts(w.ctx, send)).toBe(0);

    // Amit answers in the app; the admin sees it in the bell, not on WhatsApp.
    await postTaskMessage(w.ctx, w.amit, task.id, { body: "Yes, got it this morning. Quote by Friday." });
    expect(await sendWhatsAppAlerts(w.ctx, send, later(61_000))).toBe(0);
    expect(sent).toHaveLength(0);
    // A plain WhatsApp message from Amit isn't taken as the answer either.
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, text: "thanks" })).toBe(WHATSAPP_HELP);
  });

  it("doesn't send a chat message that was read in the app first, and skips the answer routing once answered in the app", async () => {
    const task = await createWorkTask(w.ctx, w.admin, { title: "Zenith endorsement", assignee_id: w.amit.id });
    await nudgeWorkTask(w.ctx, w.admin, task.id);
    await sendWhatsAppAlerts(w.ctx, send);
    sent.length = 0;
    await postTaskMessage(w.ctx, w.amit, task.id, { body: "Endorsement raised" });
    await markTaskRead(w.ctx, w.admin, task.id);
    expect(await sendWhatsAppAlerts(w.ctx, send, later(61_000))).toBe(0);
    // Amit already answered in the app, so a WhatsApp message isn't taken as the answer.
    expect(await handleWhatsAppReply(w.ctx, { from: AMIT, text: "hello again team" })).toBe(WHATSAPP_HELP);
  });

  it("only the giver's side can ask, at most every 30 minutes, with a short note", async () => {
    const task = await createWorkTask(w.ctx, w.admin, { title: "Policy copy", assignee_id: w.amit.id });
    await expect(nudgeWorkTask(w.ctx, w.amit, task.id)).rejects.toThrow(/can't ask/);
    await expect(nudgeWorkTask(w.ctx, w.admin, task.id, new Date(), "x".repeat(501))).rejects.toThrow(/500/);
    await nudgeWorkTask(w.ctx, w.admin, task.id);
    await expect(nudgeWorkTask(w.ctx, w.admin, task.id)).rejects.toThrow(/30 minutes/);
  });
});
