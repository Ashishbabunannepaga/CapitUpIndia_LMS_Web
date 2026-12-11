"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CalendarOff, Loader2, Plus, X } from "lucide-react";

import { createTeamLabelAction, hideTeamLabelAction, markLeaveForAction, setReviewersAction, type AdminDailyResult } from "@/app/(app)/admin/daily-updates/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { LABEL_COLORS, LABEL_NAME_MAX, WORK_STAGE_LABELS, WORK_STAGES, type LabelColor } from "@/lib/daily-updates";
import { safeAction } from "@/lib/safe-action";
import { cn } from "@/lib/utils";
import type { DailyLabel } from "@/server/data/daily-updates";

import { LABEL_CHIP, LabelChip } from "./label-chip";

function useAct() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const act = (work: () => Promise<AdminDailyResult>, after?: () => void) => {
    setError(null);
    start(async () => {
      const r = await safeAction(work);
      if (!r.ok) setError(r.error);
      else {
        after?.();
        router.refresh();
      }
    });
  };
  return { act, error, pending };
}

/** "Mark on leave" (or undo) for one person on one day. */
export function LeaveButton({ userId, date, on }: { userId: string; date: string; on: boolean }) {
  const { act, error, pending } = useAct();
  return (
    <span className="inline-flex items-center gap-2">
      <Button size="sm" variant="ghost" disabled={pending} onClick={() => act(() => markLeaveForAction(userId, date, on))}>
        {pending ? <Loader2 className="animate-spin" /> : <CalendarOff />} {on ? "Mark on leave" : "Undo leave"}
      </Button>
      {error ? <span className="text-xs text-destructive">{error}</span> : null}
    </span>
  );
}

/** Tech team: who reads everyone's updates. */
export function ReviewerPicker({ admins, chosen }: { admins: { id: string; full_name: string }[]; chosen: string[] }) {
  const [picked, setPicked] = useState<string[]>(chosen);
  const { act, error, pending } = useAct();
  return (
    <div className="space-y-3">
      <ul className="space-y-1.5">
        {admins.map((a) => (
          <li key={a.id}>
            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                className="size-4"
                checked={picked.includes(a.id)}
                onChange={(e) => setPicked(e.target.checked ? [...picked, a.id] : picked.filter((id) => id !== a.id))}
              />
              {a.full_name}
            </label>
          </li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">
        {picked.length === 0 ? "Nobody picked: every admin reads the updates." : "Only the people ticked (and the tech team) read the updates."}
      </p>
      <Button size="sm" disabled={pending} onClick={() => act(() => setReviewersAction(picked))}>
        Save reviewers
      </Button>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

/** Admins: the team labels everyone picks from. */
export function TeamLabels({ labels }: { labels: DailyLabel[] }) {
  const [name, setName] = useState("");
  const [stage, setStage] = useState("");
  const [color, setColor] = useState<LabelColor>("teal");
  const { act, error, pending } = useAct();
  return (
    <div className="space-y-3">
      <ul className="flex flex-wrap gap-2">
        {labels.map((l) => (
          <li key={l.id} className="flex items-center gap-1">
            <LabelChip name={l.name} color={l.color} />
            <button type="button" aria-label={`Remove team label ${l.name}`} disabled={pending} onClick={() => act(() => hideTeamLabelAction(l.id))} className="rounded p-0.5 text-muted-foreground hover:text-foreground">
              <X className="size-3.5" />
            </button>
          </li>
        ))}
      </ul>
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_200px]">
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="New team label" maxLength={LABEL_NAME_MAX} aria-label="New team label" />
        <NativeSelect value={stage} onChange={(e) => setStage(e.target.value)} aria-label="Counts as stage">
          <option value="">Counts as: no stage</option>
          {WORK_STAGES.map((s) => (
            <option key={s} value={s}>
              Counts as: {WORK_STAGE_LABELS[s].slice(4)}
            </option>
          ))}
        </NativeSelect>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1" role="radiogroup" aria-label="Colour">
          {LABEL_COLORS.map((c) => (
            <button key={c} type="button" role="radio" aria-checked={color === c} aria-label={c} onClick={() => setColor(c)} className={cn("size-5 rounded-full border", LABEL_CHIP[c], color === c && "ring-2 ring-primary ring-offset-1")} />
          ))}
        </div>
        <Button size="sm" variant="outline" disabled={pending || !name.trim()} onClick={() => act(() => createTeamLabelAction(name, stage || null, color), () => setName(""))}>
          <Plus /> Add team label
        </Button>
      </div>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}
