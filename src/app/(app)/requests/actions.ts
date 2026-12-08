"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";

import { friendlyError } from "@/lib/action-errors";
import { getSession } from "@/lib/auth";
import { REQUEST_CATEGORIES, REQUEST_IMPACTS, REQUEST_URGENCIES } from "@/lib/requests";
import { dueDateToIso } from "@/lib/work-tasks";
import * as requests from "@/server/data/requests";

export type RequestActionResult = { ok: true; id?: number; position?: number; decision?: string } | { ok: false; error: string };

const SIGNED_OUT = { ok: false as const, error: "Your session has ended. Sign in again." };

const requestSchema = z.object({
  title: z.string().trim().min(1, "Say what you need in a line.").max(200, "Keep the first line under 200 characters."),
  description: z.string().trim().max(5000, "Keep the details under 5,000 characters."),
  category: z.enum(REQUEST_CATEGORIES).catch("other"),
  urgency: z.enum(REQUEST_URGENCIES, { message: "Pick how urgent it is." }),
  impact: z.enum(REQUEST_IMPACTS, { message: "Pick who it affects." }),
  needed_by: z
    .string()
    .trim()
    .refine((v) => v === "" || /^\d{4}-\d{2}-\d{2}$/.test(v), "Pick a valid date."),
  source: z.enum(["qr", "app"]).catch("app"),
});

function done(): void {
  revalidatePath("/requests");
  revalidatePath("/ask");
  revalidatePath("/tasks", "layout");
  revalidatePath("/my-day");
}

/** The QR form and the desk's own "add a request". */
export async function submitRequestAction(formData: FormData): Promise<RequestActionResult> {
  const session = await getSession();
  if (!session) return SIGNED_OUT;
  const parsed = requestSchema.safeParse({
    title: formData.get("title") ?? "",
    description: formData.get("description") ?? "",
    category: formData.get("category") ?? "other",
    urgency: formData.get("urgency") ?? "",
    impact: formData.get("impact") ?? "",
    needed_by: formData.get("needed_by") ?? "",
    source: formData.get("source") ?? "app",
  });
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the request." };
  const f = parsed.data;
  try {
    const r = await requests.submitRequest(session.ctx, session.actor, {
      title: f.title,
      description: f.description,
      category: f.category,
      urgency: f.urgency,
      impact: f.impact,
      due_at: f.needed_by ? dueDateToIso(f.needed_by) : null,
      source: f.source,
    });
    done();
    return { ok: true, id: r.id, position: r.position, decision: r.decision };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}

const ideaSchema = z.object({
  idea: z.string().trim().min(1, "Say or type the idea first.").max(5000, "Keep the idea under 5,000 characters."),
  urgency: z.enum(REQUEST_URGENCIES).catch("whenever"),
});

/** The approver's dictated idea: the first line becomes the title, the whole text the details. */
export async function sendIdeaAction(formData: FormData): Promise<RequestActionResult> {
  const session = await getSession();
  if (!session) return SIGNED_OUT;
  const parsed = ideaSchema.safeParse({ idea: formData.get("idea") ?? "", urgency: formData.get("urgency") ?? "whenever" });
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the idea." };
  const { idea, urgency } = parsed.data;
  const firstLine = idea.split(/\n|(?<=[.!?])\s/)[0]?.trim() ?? idea;
  const title = firstLine.length > 120 ? `${firstLine.slice(0, 117).trimEnd()}...` : firstLine;
  try {
    const r = await requests.submitRequest(session.ctx, session.actor, {
      title: `Idea: ${title}`,
      description: idea,
      urgency,
      impact: "company",
      source: "idea",
    });
    done();
    return { ok: true, id: r.id, position: r.position };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}

export async function decideRequestAction(taskId: number, decision: string, note = ""): Promise<RequestActionResult> {
  const session = await getSession();
  if (!session) return SIGNED_OUT;
  try {
    await requests.decideRequest(session.ctx, session.actor, Number(taskId), String(decision), String(note ?? ""));
    done();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}

export async function rankRequestAction(taskId: number, move: requests.RankMove): Promise<RequestActionResult> {
  const session = await getSession();
  if (!session) return SIGNED_OUT;
  try {
    await requests.rankRequest(session.ctx, session.actor, Number(taskId), move);
    done();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}

export async function saveDeskAction(formData: FormData): Promise<RequestActionResult> {
  const session = await getSession();
  if (!session) return SIGNED_OUT;
  try {
    await requests.saveDesk(session.ctx, session.actor, {
      owner_id: String(formData.get("owner_id") ?? ""),
      approver_id: String(formData.get("approver_id") ?? "") || null,
    });
    done();
    return { ok: true };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}
