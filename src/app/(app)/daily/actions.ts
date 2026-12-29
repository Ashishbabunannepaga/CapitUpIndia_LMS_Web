"use server";

import { revalidatePath } from "next/cache";

import { friendlyError } from "@/lib/action-errors";
import { getSession } from "@/lib/auth";
import { parseInr } from "@/lib/money";
import * as daily from "@/server/data/daily-updates";
import { InvalidInputError } from "@/server/data/errors";

// The Daily update page's actions. Every rule (whose update, which day is
// still open, which labels and leads) is checked in src/server/data/daily-updates.ts.

export type DailyActionResult = { ok: true; late?: boolean } | { ok: false; error: string };

const SIGNED_OUT = { ok: false as const, error: "Your session has ended. Sign in again." };

function refresh() {
  revalidatePath("/daily");
  revalidatePath("/admin/daily-updates");
  revalidatePath("/my-day");
}

async function run(work: (s: NonNullable<Awaited<ReturnType<typeof getSession>>>) => Promise<unknown>): Promise<DailyActionResult> {
  const session = await getSession();
  if (!session) return SIGNED_OUT;
  try {
    const out = await work(session);
    refresh();
    return { ok: true, ...(out && typeof out === "object" && "late" in out ? { late: Boolean((out as { late: boolean }).late) } : {}) };
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
}

const text = (formData: FormData, key: string) => String(formData.get(key) ?? "").trim();
const id = (value: FormDataEntryValue | string | number | null | undefined) => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

function amountOf(formData: FormData): number | null {
  const raw = text(formData, "amount");
  if (!raw) return null;
  const value = parseInr(raw);
  if (value === null) throw new InvalidInputError("Check the amount: type it like 25000 or 25,000.");
  return value;
}

/** Adds a line from the form: a picked label (label_id) or a new one (label). */
export async function addDailyItemAction(formData: FormData): Promise<DailyActionResult> {
  return run(async ({ ctx, actor }) => {
    const amount = amountOf(formData);
    return daily.addItem(ctx, actor, {
      date: text(formData, "date"),
      label_id: id(formData.get("label_id")),
      label: text(formData, "label"),
      lead_id: id(formData.get("lead_id")),
      client: text(formData, "client"),
      amount,
      note: text(formData, "note"),
      source: "typed",
    });
  });
}

/** Adds a line the LMS suggested from the day's own work. */
export async function acceptSuggestionAction(date: string, s: daily.Suggestion): Promise<DailyActionResult> {
  return run(({ ctx, actor }) =>
    daily.addItem(ctx, actor, {
      date: String(date),
      label_id: id(s.label_id),
      label: String(s.label ?? ""),
      lead_id: id(s.lead_id),
      client: String(s.client ?? ""),
      amount: typeof s.amount === "number" ? s.amount : null,
      note: String(s.note ?? ""),
      source: "auto",
      auto_key: String(s.auto_key ?? ""),
    }),
  );
}

/** Adds every suggestion at once; stops at the first that fails. */
export async function acceptAllSuggestionsAction(date: string, list: daily.Suggestion[]): Promise<DailyActionResult> {
  return run(async ({ ctx, actor }) => {
    for (const s of (Array.isArray(list) ? list : []).slice(0, 60)) {
      await daily.addItem(ctx, actor, {
        date: String(date),
        label_id: id(s.label_id),
        label: String(s.label ?? ""),
        lead_id: id(s.lead_id),
        client: String(s.client ?? ""),
        amount: typeof s.amount === "number" ? s.amount : null,
        note: String(s.note ?? ""),
        source: "auto",
        auto_key: String(s.auto_key ?? ""),
      }).catch((error: unknown) => {
        // Already on the update (added from another tab): skip it.
        if (!(error instanceof Error && /already on your update/.test(error.message))) throw error;
      });
    }
  });
}

export async function updateDailyItemAction(itemId: number, formData: FormData): Promise<DailyActionResult> {
  return run(async ({ ctx, actor }) => {
    const amount = amountOf(formData);
    const labelId = id(formData.get("label_id"));
    return daily.updateItem(ctx, actor, Number(itemId), {
      ...(labelId ? { label_id: labelId } : {}),
      amount,
      note: text(formData, "note"),
      client: text(formData, "client"),
    });
  });
}

export async function removeDailyItemAction(itemId: number): Promise<DailyActionResult> {
  return run(({ ctx, actor }) => daily.removeItem(ctx, actor, Number(itemId)));
}

export async function submitDailyAction(date: string, summary: string, mood: string | null): Promise<DailyActionResult> {
  return run(({ ctx, actor }) => daily.submitDay(ctx, actor, { date: String(date), summary: String(summary ?? ""), mood: mood ? String(mood) : null }));
}

export async function setLeaveAction(date: string, on: boolean): Promise<DailyActionResult> {
  return run(({ ctx, actor }) => daily.markLeave(ctx, actor, { date: String(date), on: Boolean(on) }));
}

export async function createLabelAction(name: string, stage: string | null, color: string, team: boolean): Promise<DailyActionResult> {
  return run(({ ctx, actor }) => daily.createLabel(ctx, actor, { name: String(name ?? ""), stage: stage || null, color: String(color ?? ""), team: Boolean(team) }));
}

export async function hideLabelAction(labelId: number): Promise<DailyActionResult> {
  return run(({ ctx, actor }) => daily.hideLabel(ctx, actor, Number(labelId)));
}
