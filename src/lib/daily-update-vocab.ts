// Daily update desk vocabulary, with no imports, so the database schema
// (src/server/db/schema.ts) can use it for its CHECKs. Screens import it
// through src/lib/daily-updates.ts.

export const UPDATE_STATUSES = ["draft", "submitted", "leave"] as const;
export type UpdateStatus = (typeof UPDATE_STATUSES)[number];

export const ITEM_SOURCES = ["auto", "typed"] as const;
export type ItemSource = (typeof ITEM_SOURCES)[number];

/** The work-cycle stages of the old Excel register, used to add up labels for reports. */
export const WORK_STAGES = ["quote", "docs", "underwriting", "payment", "issued", "hold", "lost"] as const;
export type WorkStage = (typeof WORK_STAGES)[number];

export const WORK_STAGE_LABELS: Record<WorkStage, string> = {
  quote: "1 - Quote / Lead Shared",
  docs: "2 - Docs & CKYC Collected",
  underwriting: "3 - Proposal Punched / Underwriting",
  payment: "4 - Payment Link Sent",
  issued: "5 - Policy Issued",
  hold: "6 - Query / On Hold",
  lost: "7 - Lost / Cancelled",
};

export const MOODS = ["tired", "okay", "great"] as const;
export type Mood = (typeof MOODS)[number];
export const MOOD_LABELS: Record<Mood, string> = { tired: "😮‍💨 Tired", okay: "🙂 Okay", great: "🔥 Great" };

/** Label colours (Tailwind palette names), so each label reads as a chip. */
export const LABEL_COLORS = ["teal", "sky", "violet", "amber", "rose", "emerald", "slate"] as const;
export type LabelColor = (typeof LABEL_COLORS)[number];

export const LABEL_NAME_MAX = 40;
export const ITEM_NOTE_MAX = 1000;
export const ITEM_CLIENT_MAX = 200;
export const SUMMARY_MAX = 1000;
/** Items per day, so one update stays readable. */
export const ITEMS_PER_DAY_MAX = 60;
/** Rupee amounts above this are almost certainly a typo. */
export const AMOUNT_MAX = 1_000_000_000;
