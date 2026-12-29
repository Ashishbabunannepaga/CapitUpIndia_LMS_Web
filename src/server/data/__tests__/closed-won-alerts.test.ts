import { vi } from "vitest";
vi.mock("server-only", () => ({}));

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq, like } from "drizzle-orm";

import { notifications } from "../../db/schema";
import type { WhatsAppAlert } from "../../whatsapp/client";
import {
  CLOSED_WON_ALERT_PREFIX,
  CLOSED_WON_DETAILS_MAX,
  closedWonDetails,
  getClosedWonAlertRecipients,
  setClosedWonAlertRecipients,
} from "../closed-won-alerts";
import { createLead, setLeadStatus, updateLead } from "../leads";
import { confirmPolicy, uploadPolicy } from "../policies";
import {
  handleWhatsAppReply,
  sendWhatsAppAlerts,
  setWhatsApp,
} from "../whatsapp";
import { testWorld } from "./helpers";

const APP = "https://lms.example.test";

describe("Closed Won alerts to the accounts team", () => {
  let w: Awaited<ReturnType<typeof testWorld>>;
  // Neha plays Satish here: the person who gets the alerts.
  let sent: WhatsAppAlert[];
  const send = async (a: WhatsAppAlert) => {
    sent.push(a);
    return { ok: true as const, id: `wamid.cw.${sent.length}` };
  };
  const alertsFor = (leadId: number) =>
    w.ctx.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.lead_id, leadId),
          like(notifications.title, `${CLOSED_WON_ALERT_PREFIX}%`),
        ),
      );

  beforeAll(async () => {
    w = await testWorld();
    sent = [];
    await setWhatsApp(w.ctx, w.admin, w.neha.id, "98765 11111", true);
  });
  afterAll(() => w.dispose());

  it("only the tech team picks who gets them", async () => {
    await expect(
      setClosedWonAlertRecipients(w.ctx, w.amit, [w.neha.id]),
    ).rejects.toThrow();
    await expect(
      setClosedWonAlertRecipients(w.ctx, w.admin, ["no-such-person"]),
    ).rejects.toThrow();
    await setClosedWonAlertRecipients(w.ctx, w.admin, [w.neha.id, w.neha.id]);
    expect(await getClosedWonAlertRecipients(w.ctx)).toEqual([w.neha.id]);
  });

  it("sends one WhatsApp with the lead's details and link when an admin marks a lead Closed Won", async () => {
    const id = await createLead(w.ctx, w.amit, {
      client_name: "Zenith Polymers Pvt Ltd",
      business_type: "Corporate",
      policy_product: "Health",
      poc_name: "Rajesh",
      poc_designation: "Director",
      poc_contact_number: "9876543210",
      poc_email_id: "rajesh@zenith.test",
      notes: "Wants GMC for 120 staff.",
      status: "Quoted",
    });
    expect(await alertsFor(id)).toHaveLength(0);

    await setLeadStatus(w.ctx, w.admin, id, "Closed Won");
    const [bell] = await alertsFor(id);
    expect(bell).toMatchObject({ user_id: w.neha.id, task_id: null });
    expect(bell.title).toBe("Closed Won: Zenith Polymers Pvt Ltd (Health)");

    expect(await sendWhatsAppAlerts(w.ctx, send, new Date(), APP)).toBe(1);
    expect(await sendWhatsAppAlerts(w.ctx, send, new Date(), APP)).toBe(0);
    const msg = sent.at(-1)!;
    expect(msg.to).toBe("919876511111");
    expect(msg.buttons).toEqual([`seen:${bell.id}`, `later:${bell.id}`]);
    expect(msg.body).toContain("Client: Zenith Polymers Pvt Ltd");
    expect(msg.body).toContain("Agent: Amit Agent");
    expect(msg.body).toContain(
      "POC: Rajesh, Director, 9876543210, rajesh@zenith.test",
    );
    expect(msg.body).toContain("Notes: Wants GMC for 120 staff.");
    expect(msg.body).toMatch(new RegExp(`Open: ${APP}/leads/${id}$`));
    expect(msg.body).not.toMatch(/\n/);

    // Done on WhatsApp marks the bell read and replies with the link.
    expect(
      await handleWhatsAppReply(
        w.ctx,
        { from: "919876511111", payload: `seen:${bell.id}` },
        { appUrl: APP },
      ),
    ).toBe(`Noted. Lead: ${APP}/leads/${id}`);
  });

  it("sends nothing for edits to a lead that is already Closed Won, and once a day if it flips back and forth", async () => {
    const id = await createLead(w.ctx, w.amit, {
      client_name: "Flip Flop Traders",
      status: "Quoted",
    });
    await setLeadStatus(w.ctx, w.admin, id, "Closed Won");
    await updateLead(w.ctx, w.admin, id, { notes: "Edited after closing." });
    await setLeadStatus(w.ctx, w.admin, id, "Follow-up");
    await setLeadStatus(w.ctx, w.admin, id, "Closed Won");
    expect(await alertsFor(id)).toHaveLength(1);
  });

  it("also fires when an agent's uploaded policy is confirmed, and not for other status changes", async () => {
    const id = await createLead(w.ctx, w.amit, {
      client_name: "Policy Path Ltd",
      policy_product: "Motor",
      business_type: "Retail",
    });
    await setLeadStatus(w.ctx, w.amit, id, "Quoted");
    const { row } = await uploadPolicy(
      w.ctx,
      w.amit,
      id,
      {
        bytes: new TextEncoder().encode("%PDF-1.4 test policy"),
        name: "p.pdf",
      },
      {
        premium: "12,500",
      },
    );
    expect(await alertsFor(id)).toHaveLength(0); // Closed Awaiting Policy is not Closed Won yet
    const start = new Date();
    const end = new Date(start.getTime() + 364 * 24 * 60 * 60_000);
    await confirmPolicy(w.ctx, w.amit, row.id, {
      policy_start_date: start.toISOString().slice(0, 10),
      policy_end_date: end.toISOString().slice(0, 10),
      premium: "12,500",
      policy_number: "MOT-778",
    });
    expect(await alertsFor(id)).toHaveLength(1);
    const details = await closedWonDetails(w.ctx, id, APP);
    expect(details).toContain("Premium: ₹12,500");
    expect(details).toContain("Policy no: MOT-778");
  });

  it("doesn't alert someone about their own change", async () => {
    await setClosedWonAlertRecipients(w.ctx, w.admin, [w.admin.id]);
    const id = await createLead(w.ctx, w.amit, {
      client_name: "Self Close Ltd",
      status: "Quoted",
    });
    await setLeadStatus(w.ctx, w.admin, id, "Closed Won");
    expect(await alertsFor(id)).toHaveLength(0);
    await setClosedWonAlertRecipients(w.ctx, w.admin, [w.neha.id]);
  });

  it("keeps the details within WhatsApp's limit with the link intact", async () => {
    const id = await createLead(w.ctx, w.amit, {
      client_name: "Long Notes Ltd",
      notes: "x ".repeat(900),
      status: "Quoted",
    });
    const details = await closedWonDetails(w.ctx, id, APP);
    expect(details.length).toBeLessThanOrEqual(CLOSED_WON_DETAILS_MAX);
    expect(details.endsWith(`Open: ${APP}/leads/${id}`)).toBe(true);
  });
});
