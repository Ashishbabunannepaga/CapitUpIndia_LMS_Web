"use server";

import { getCloudflareContext } from "@opennextjs/cloudflare";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { friendlyError } from "@/lib/action-errors";
import { getSession } from "@/lib/auth";
import { setClosedWonAlertRecipients } from "@/server/data/closed-won-alerts";
import { InvalidInputError } from "@/server/data/errors";
import { sendWhatsAppTest, setWhatsApp, setWhatsAppClientReply } from "@/server/data/whatsapp";
import { taskAlertSender, whatsAppConfig } from "@/server/whatsapp/client";

const PAGE = "/admin/whatsapp";

async function run(fn: (s: NonNullable<Awaited<ReturnType<typeof getSession>>>) => Promise<void>, ok?: string): Promise<void> {
  const session = await getSession();
  if (!session) redirect("/login");
  let error: string | null = null;
  try {
    await fn(session);
  } catch (e) {
    error = friendlyError(e);
  }
  revalidatePath(PAGE);
  redirect(error ? `${PAGE}?error=${encodeURIComponent(error)}` : ok ? `${PAGE}?ok=${encodeURIComponent(ok)}` : PAGE);
}

export async function saveWhatsAppAction(formData: FormData): Promise<void> {
  await run((s) =>
    setWhatsApp(s.ctx, s.actor, String(formData.get("user_id") ?? ""), String(formData.get("phone") ?? ""), formData.get("on") === "on"),
  );
}

export async function testWhatsAppAction(formData: FormData): Promise<void> {
  await run(async (s) => {
    const { env } = await getCloudflareContext({ async: true });
    const cfg = whatsAppConfig(env);
    if (!cfg) throw new InvalidInputError("WHATSAPP_TOKEN and WHATSAPP_PHONE_NUMBER_ID aren't set on the Worker yet.");
    await sendWhatsAppTest(s.ctx, s.actor, String(formData.get("user_id") ?? ""), taskAlertSender(cfg));
  }, "Test sent. Check that phone.");
}

export async function saveClientReplyAction(formData: FormData): Promise<void> {
  const text = String(formData.get("client_reply") ?? "");
  await run((s) => setWhatsAppClientReply(s.ctx, s.actor, text), text.trim() ? "Auto-reply saved." : "Auto-reply turned off.");
}

export async function saveClosedWonAlertsAction(formData: FormData): Promise<void> {
  const ids = formData.getAll("closed_won_to").map(String);
  await run((s) => setClosedWonAlertRecipients(s.ctx, s.actor, ids), ids.length ? "Closed Won alerts saved." : "Closed Won alerts turned off.");
}
