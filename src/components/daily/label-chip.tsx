import { cn } from "@/lib/utils";
import type { DayState, LabelColor } from "@/lib/daily-updates";

/** Chip colours per label colour; light and dark. */
export const LABEL_CHIP: Record<LabelColor, string> = {
  teal: "border-teal-200 bg-teal-50 text-teal-900 dark:border-teal-800 dark:bg-teal-950/60 dark:text-teal-100",
  sky: "border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-800 dark:bg-sky-950/60 dark:text-sky-100",
  violet: "border-violet-200 bg-violet-50 text-violet-900 dark:border-violet-800 dark:bg-violet-950/60 dark:text-violet-100",
  amber: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-100",
  rose: "border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-100",
  emerald: "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-100",
  slate: "border-slate-200 bg-slate-50 text-slate-800 dark:border-slate-700 dark:bg-slate-900/60 dark:text-slate-100",
};

export function LabelChip({ name, color = "slate", className }: { name: string; color?: LabelColor; className?: string }) {
  return (
    <span className={cn("inline-flex max-w-full items-center truncate rounded-full border px-2.5 py-0.5 text-xs font-medium", LABEL_CHIP[color], className)}>
      {name}
    </span>
  );
}


/** Colours for a day's state, used by the agent's history and the reviewers' board. */
export const STATE_TONE: Record<DayState, string> = {
  submitted: "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-100",
  late: "border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800 dark:bg-amber-950/60 dark:text-amber-100",
  leave: "border-sky-200 bg-sky-50 text-sky-900 dark:border-sky-800 dark:bg-sky-950/60 dark:text-sky-100",
  pending: "border-slate-200 bg-slate-50 text-slate-700 dark:border-slate-700 dark:bg-slate-900/60 dark:text-slate-200",
  missed: "border-rose-200 bg-rose-50 text-rose-900 dark:border-rose-800 dark:bg-rose-950/60 dark:text-rose-100",
  off: "border-transparent bg-muted text-muted-foreground",
};

/** Solid dots for the month grid. */
export const STATE_DOT: Record<DayState, string> = {
  submitted: "bg-emerald-500",
  late: "bg-amber-400",
  leave: "bg-sky-400",
  pending: "bg-slate-300 dark:bg-slate-600",
  missed: "bg-rose-500",
  off: "bg-muted",
};
