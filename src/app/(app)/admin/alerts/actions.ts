"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { friendlyError } from "@/lib/action-errors";
import { getSession } from "@/lib/auth";
import { ADMIN_ALERTS, setAdminAlertRoute } from "@/server/data/admin-alerts";

const PAGE = "/admin/alerts";

export async function saveAlertRouteAction(formData: FormData): Promise<void> {
  const session = await getSession();
  if (!session) redirect("/login");
  const key = String(formData.get("key") ?? "");
  const bell = formData.get("bell") === "on";
  const whatsapp = formData.get("whatsapp") === "on";
  let error: string | null = null;
  try {
    await setAdminAlertRoute(session.ctx, session.actor, key, { to: formData.getAll("to").map(String), bell, whatsapp });
  } catch (e) {
    error = friendlyError(e);
  }
  revalidatePath(PAGE);
  const label = key in ADMIN_ALERTS ? ADMIN_ALERTS[key as keyof typeof ADMIN_ALERTS].label : "Alert";
  const ok = bell || whatsapp ? `${label}: saved.` : `${label}: turned off.`;
  redirect(error ? `${PAGE}?error=${encodeURIComponent(error)}` : `${PAGE}?ok=${encodeURIComponent(ok)}#${key}`);
}
