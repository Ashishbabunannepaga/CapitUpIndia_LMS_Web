"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CalendarOff, Check, ChevronDown, Flame, Loader2, Pencil, Plus, Send, Sparkles, Tag, Trash2, X } from "lucide-react";

import {
  acceptAllSuggestionsAction,
  acceptSuggestionAction,
  addDailyItemAction,
  createLabelAction,
  hideLabelAction,
  removeDailyItemAction,
  setLeaveAction,
  submitDailyAction,
  updateDailyItemAction,
  type DailyActionResult,
} from "@/app/(app)/daily/actions";
import { LeadPicker } from "@/components/tasks/task-form";
import { Button } from "@/components/ui/button";
import { DictateButton } from "@/components/ui/dictate";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import {
  DAY_STATE_LABELS,
  ITEM_NOTE_MAX,
  LABEL_COLORS,
  LABEL_NAME_MAX,
  MOOD_LABELS,
  MOODS,
  rupees,
  SUMMARY_MAX,
  WORK_STAGE_LABELS,
  WORK_STAGES,
  type LabelColor,
  type Mood,
} from "@/lib/daily-updates";
import { formatDate, formatTime } from "@/lib/dates";
import { safeAction } from "@/lib/safe-action";
import { cn } from "@/lib/utils";
import type { DailyItem, DailyLabel, Desk, DeskDay, Suggestion } from "@/server/data/daily-updates";

import { LABEL_CHIP, LabelChip, STATE_TONE } from "./label-chip";

type Act = (work: () => Promise<DailyActionResult>, after?: (r: DailyActionResult) => void) => void;

/** The Daily update page: today's lines (with the LMS's own suggestions), sending, leave, history and labels. */
export function DailyDesk({ desk, firstName }: { desk: Desk; firstName: string }) {
  const router = useRouter();
  const [tab, setTab] = useState<"today" | "yesterday">("today");
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const day = tab === "yesterday" && desk.yesterday ? desk.yesterday : desk.today;
  const colors = useMemo(() => new Map(desk.labels.map((l) => [l.id, l.color])), [desk.labels]);

  const act: Act = (work, after) => {
    setError(null);
    start(async () => {
      const r = await safeAction(work);
      if (!r.ok) {
        setError(r.error);
        return;
      }
      after?.(r);
      router.refresh();
    });
  };

  return (
    <div className="space-y-6">
      <Hero desk={desk} day={desk.today} firstName={firstName} />

      {desk.yesterday ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100">
          <span className="min-w-0 flex-1">
            Yesterday&rsquo;s update ({formatDate(desk.yesterday.date)}) isn&rsquo;t sent. You can still send it, marked late, until 10:00 AM.
          </span>
          <div className="flex gap-1" role="tablist" aria-label="Which day">
            {(["today", "yesterday"] as const).map((t) => (
              <Button key={t} size="sm" variant={tab === t ? "default" : "outline"} role="tab" aria-selected={tab === t} onClick={() => setTab(t)}>
                {t === "today" ? "Today" : "Yesterday"}
              </Button>
            ))}
          </div>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {flash ? (
        <p role="status" className="rounded-md border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-100">
          {flash}
        </p>
      ) : null}

      {day.update?.status === "leave" ? (
        <LeaveCard day={day} act={act} pending={pending} />
      ) : (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
          <div className="min-w-0 space-y-6">
            <Suggestions day={day} act={act} pending={pending} colors={colors} />
            <Lines day={day} labels={desk.labels} colors={colors} act={act} pending={pending} />
            <AddLine key={day.date} date={day.date} labels={desk.labels} act={act} pending={pending} />
          </div>
          <div className="min-w-0 space-y-6">
            <SendCard key={`${day.date}-${day.update?.status}`} day={day} act={act} pending={pending} onSent={setFlash} />
            {tab === "today" && day.state !== "submitted" && day.state !== "late" ? (
              <Button variant="ghost" size="sm" className="w-full" disabled={pending} onClick={() => act(() => setLeaveAction(day.date, true))}>
                <CalendarOff /> I&rsquo;m on leave today
              </Button>
            ) : null}
          </div>
        </div>
      )}

      <History history={desk.history} colors={colors} />
      <MyLabels labels={desk.labels} act={act} pending={pending} />
    </div>
  );
}

// --- Top of the page -----------------------------------------------------------

function useCountdown(deadline: string): string {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = setInterval(tick, 30_000);
    return () => clearInterval(timer);
  }, []);
  if (now === null) return "";
  const left = Date.parse(deadline) - now;
  if (left <= 0) return "Past midnight";
  const h = Math.floor(left / 3_600_000);
  const m = Math.floor((left % 3_600_000) / 60_000);
  return h > 0 ? `${h}h ${m}m left` : `${m}m left`;
}

function Ring({ value, done }: { value: number; done: boolean }) {
  const r = 26;
  const c = 2 * Math.PI * r;
  return (
    <svg viewBox="0 0 64 64" className="size-16 shrink-0 -rotate-90" aria-hidden="true">
      <circle cx="32" cy="32" r={r} fill="none" strokeWidth="6" className="stroke-muted" />
      <circle
        cx="32"
        cy="32"
        r={r}
        fill="none"
        strokeWidth="6"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - value)}
        className={cn("transition-[stroke-dashoffset] duration-700", done ? "stroke-emerald-500" : "stroke-primary")}
      />
    </svg>
  );
}

function Hero({ desk, day, firstName }: { desk: Desk; day: DeskDay; firstName: string }) {
  const countdown = useCountdown(desk.deadline);
  const sent = day.state === "submitted" || day.state === "late";
  const lines = day.items.length;
  const progress = sent ? 1 : day.state === "leave" ? 1 : Math.min(0.85, lines / 5);
  return (
    <section className="flex flex-col gap-4 rounded-xl border bg-card p-5 shadow-sm sm:flex-row sm:items-center">
      <div className="relative flex items-center gap-4">
        <Ring value={progress} done={sent} />
        <span className="absolute left-0 flex size-16 items-center justify-center text-sm font-semibold tabular-nums">
          {sent ? <Check className="size-6 text-emerald-600" /> : lines}
        </span>
        <div className="min-w-0">
          <p className="text-lg font-medium">
            {sent ? `Done for today, ${firstName}.` : day.state === "leave" ? `Enjoy your day off, ${firstName}.` : `Hi ${firstName}, how did today go?`}
          </p>
          <p className="text-sm text-muted-foreground">
            {formatDate(day.date)} ·{" "}
            {sent
              ? `Sent at ${formatTime(day.update!.submitted_at!)}${day.state === "late" ? " (late)" : ""}. You can still edit until midnight.`
              : day.state === "leave"
                ? "On leave"
                : !day.working
                  ? "Day off. Sending one is optional."
                  : `${lines} line${lines === 1 ? "" : "s"} so far · due by midnight${countdown ? ` · ${countdown}` : ""}`}
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2 sm:ml-auto">
        <div
          className={cn(
            "flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-sm font-medium",
            desk.streak > 0 ? "border-orange-200 bg-orange-50 text-orange-900 dark:border-orange-800 dark:bg-orange-950/50 dark:text-orange-100" : "text-muted-foreground",
          )}
          title="Days in a row with your update sent. Days off and leave don't break it."
        >
          <Flame className={cn("size-4", desk.streak > 0 && "text-orange-500")} />
          {desk.streak > 0 ? `${desk.streak}-day streak` : "Start a streak today"}
        </div>
      </div>
    </section>
  );
}

// --- Suggestions ---------------------------------------------------------------

function Suggestions({ day, act, pending, colors }: { day: DeskDay; act: Act; pending: boolean; colors: Map<number, LabelColor> }) {
  if (day.suggestions.length === 0) return null;
  return (
    <section className="space-y-3 rounded-xl border border-dashed border-primary/40 bg-primary/5 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <Sparkles className="size-4 text-primary" />
        <h2 className="flex-1 font-medium">From your LMS work that day</h2>
        <Button size="sm" variant="outline" disabled={pending} onClick={() => act(() => acceptAllSuggestionsAction(day.date, day.suggestions))}>
          <Check /> Add all {day.suggestions.length}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">Already filled in from what you did in the LMS. Tap + to keep a line, or ignore it.</p>
      <ul className="space-y-2">
        {day.suggestions.map((s) => (
          <SuggestionRow key={s.auto_key} s={s} date={day.date} act={act} pending={pending} color={s.label_id ? colors.get(s.label_id) : undefined} />
        ))}
      </ul>
    </section>
  );
}

function SuggestionRow({ s, date, act, pending, color }: { s: Suggestion; date: string; act: Act; pending: boolean; color?: LabelColor }) {
  return (
    <li className="flex items-start gap-3 rounded-lg border bg-background p-3">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <LabelChip name={s.label} color={color} />
          {s.client ? <span className="truncate text-sm font-medium">{s.client}</span> : null}
          {s.amount ? <span className="text-sm text-muted-foreground">{rupees(s.amount)}</span> : null}
        </div>
        {s.note ? <p className="line-clamp-2 text-sm text-muted-foreground">{s.note}</p> : null}
      </div>
      <Button size="icon" variant="outline" aria-label={`Add ${s.label}${s.client ? ` for ${s.client}` : ""}`} disabled={pending} onClick={() => act(() => acceptSuggestionAction(date, s))}>
        <Plus />
      </Button>
    </li>
  );
}

// --- The day's lines -------------------------------------------------------------

function Lines({ day, labels, colors, act, pending }: { day: DeskDay; labels: DailyLabel[]; colors: Map<number, LabelColor>; act: Act; pending: boolean }) {
  return (
    <section className="space-y-3">
      <h2 className="font-medium">Your update for {formatDate(day.date)}</h2>
      {day.items.length === 0 ? (
        <p className="rounded-lg border border-dashed p-4 text-sm text-muted-foreground">No lines yet. Add one below, tap a suggestion, or just speak it.</p>
      ) : (
        <ul className="space-y-2">
          {day.items.map((item) => (
            <LineRow key={item.id} item={item} labels={labels} color={item.label_id ? colors.get(item.label_id) : undefined} act={act} pending={pending} />
          ))}
        </ul>
      )}
    </section>
  );
}

function LineRow({ item, labels, color, act, pending }: { item: DailyItem; labels: DailyLabel[]; color?: LabelColor; act: Act; pending: boolean }) {
  const [editing, setEditing] = useState(false);
  const note = useRef<HTMLTextAreaElement>(null);
  if (editing) {
    return (
      <li className="rounded-lg border bg-card p-3">
        <form
          className="space-y-2"
          action={(fd) => act(() => updateDailyItemAction(item.id, fd), (r) => r.ok && setEditing(false))}
        >
          <div className="grid gap-2 sm:grid-cols-3">
            <NativeSelect name="label_id" defaultValue={item.label_id ?? ""} aria-label="Label">
              {item.label_id === null ? <option value="">{item.label}</option> : null}
              {labels.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.name}
                </option>
              ))}
            </NativeSelect>
            <Input name="client" defaultValue={item.lead_name ?? item.client} placeholder="Client" aria-label="Client" maxLength={200} disabled={item.lead_id !== null} />
            <Input name="amount" defaultValue={item.amount ?? ""} placeholder="Amount (Rs.)" aria-label="Amount in rupees" inputMode="decimal" />
          </div>
          <Textarea ref={note} name="note" defaultValue={item.note} rows={2} maxLength={ITEM_NOTE_MAX} aria-label="Note" />
          <div className="flex flex-wrap items-center gap-2">
            <DictateButton target={note} className="flex-1" />
            <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={pending}>
              Save
            </Button>
          </div>
        </form>
      </li>
    );
  }
  return (
    <li className="group flex items-start gap-3 rounded-lg border bg-card p-3">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <LabelChip name={item.label} color={color} />
          {item.lead_name || item.client ? (
            item.lead_id ? (
              <a href={`/leads/${item.lead_id}`} className="truncate text-sm font-medium hover:underline">
                {item.lead_name ?? item.client}
              </a>
            ) : (
              <span className="truncate text-sm font-medium">{item.client}</span>
            )
          ) : null}
          {item.amount !== null ? <span className="text-sm text-muted-foreground">{rupees(item.amount)}</span> : null}
          {item.source === "auto" ? <Sparkles className="size-3.5 text-primary" aria-label="From your LMS work" /> : null}
        </div>
        {item.note ? <p className="text-sm whitespace-pre-line text-muted-foreground">{item.note}</p> : null}
      </div>
      <div className="flex shrink-0 gap-1">
        <Button size="icon" variant="ghost" aria-label={`Edit ${item.label}`} onClick={() => setEditing(true)}>
          <Pencil />
        </Button>
        <Button size="icon" variant="ghost" aria-label={`Remove ${item.label}`} disabled={pending} onClick={() => act(() => removeDailyItemAction(item.id))}>
          <Trash2 />
        </Button>
      </div>
    </li>
  );
}

// --- Adding a line ---------------------------------------------------------------

function AddLine({ date, labels, act, pending }: { date: string; labels: DailyLabel[]; act: Act; pending: boolean }) {
  const form = useRef<HTMLFormElement>(null);
  const note = useRef<HTMLTextAreaElement>(null);
  const [labelId, setLabelId] = useState<number | null>(null);
  const [newLabel, setNewLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [round, setRound] = useState(0);
  const [lead, setLead] = useState<{ id: number; client_name: string } | null>(null);
  const chosen = labels.find((l) => l.id === labelId);

  return (
    <section className="space-y-3 rounded-xl border bg-card p-4">
      <h2 className="font-medium">Add a line</h2>
      <form
        ref={form}
        className="space-y-3"
        action={(fd) => {
          if (labelId) fd.set("label_id", String(labelId));
          else fd.set("label", newLabel);
          fd.set("date", date);
          act(
            () => addDailyItemAction(fd),
            (r) => {
              if (!r.ok) return;
              form.current?.reset();
              setLabelId(null);
              setNewLabel("");
              setCreating(false);
              setLead(null);
              setRound((n) => n + 1);
            },
          );
        }}
      >
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">What kind of work? Tap one, or make your own.</p>
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Label">
            {labels.map((l) => (
              <button
                key={l.id}
                type="button"
                role="radio"
                aria-checked={labelId === l.id}
                onClick={() => {
                  setLabelId(labelId === l.id ? null : l.id);
                  setCreating(false);
                }}
                className={cn(
                  "rounded-full border px-3 py-1 text-xs font-medium transition-all",
                  LABEL_CHIP[l.color],
                  labelId === l.id ? "ring-2 ring-primary ring-offset-1 ring-offset-background" : "opacity-80 hover:opacity-100",
                )}
              >
                {l.name}
              </button>
            ))}
            <button
              type="button"
              onClick={() => {
                setCreating(true);
                setLabelId(null);
              }}
              className={cn("inline-flex items-center gap-1 rounded-full border border-dashed px-3 py-1 text-xs font-medium", creating && "ring-2 ring-primary")}
            >
              <Tag className="size-3" /> New label
            </button>
          </div>
          {creating ? (
            <Input value={newLabel} onChange={(e) => setNewLabel(e.target.value)} placeholder="Your own label, e.g. Insurer visit" maxLength={LABEL_NAME_MAX} aria-label="New label" autoFocus />
          ) : null}
        </div>

        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_160px]">
          <LeadPicker key={round} onChange={setLead} />
          <Input name="amount" placeholder={chosen?.stage === "issued" ? "Premium (Rs.)" : "Amount (Rs.), optional"} inputMode="decimal" aria-label="Amount in rupees" />
        </div>
        {lead ? null : <Input name="client" placeholder="Or type a client name (optional)" maxLength={200} aria-label="Client name" />}
        <Textarea ref={note} name="note" rows={2} maxLength={ITEM_NOTE_MAX} placeholder="What happened? e.g. CKYC done, payment link tomorrow" aria-label="Note" />
        <div className="flex flex-wrap items-center gap-2">
          <DictateButton target={note} className="flex-1" />
          <Button type="submit" disabled={pending || (!labelId && !newLabel.trim())}>
            {pending ? <Loader2 className="animate-spin" /> : <Plus />} Add line
          </Button>
        </div>
      </form>
    </section>
  );
}

// --- Sending ---------------------------------------------------------------------

function SendCard({ day, act, pending, onSent }: { day: DeskDay; act: Act; pending: boolean; onSent: (text: string | null) => void }) {
  const summary = useRef<HTMLTextAreaElement>(null);
  const [mood, setMood] = useState<Mood | null>(day.update?.mood ?? null);
  const sent = day.update?.status === "submitted";
  return (
    <section className="space-y-3 rounded-xl border bg-card p-4 lg:sticky lg:top-20">
      <h2 className="font-medium">{sent ? "Sent" : "Send your update"}</h2>
      <Textarea
        ref={summary}
        defaultValue={day.update?.summary ?? ""}
        rows={3}
        maxLength={SUMMARY_MAX}
        placeholder={day.items.length ? "One line about the day (optional)" : "Nothing to report today? Say why here."}
        aria-label="Summary"
      />
      <DictateButton target={summary} />
      <div className="space-y-1.5">
        <p className="text-xs font-medium text-muted-foreground">How was the day? (optional)</p>
        <div className="flex gap-1.5">
          {MOODS.map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={mood === m}
              onClick={() => setMood(mood === m ? null : m)}
              className={cn("flex-1 rounded-md border px-2 py-1.5 text-xs", mood === m ? "border-primary bg-primary/10 font-medium" : "hover:bg-muted")}
            >
              {MOOD_LABELS[m]}
            </button>
          ))}
        </div>
      </div>
      <Button
        className="w-full"
        size="lg"
        disabled={pending}
        onClick={() =>
          act(
            () => submitDailyAction(day.date, summary.current?.value ?? "", mood),
            (r) => {
              if (!r.ok) return;
              onSent(sent ? "Changes saved." : r.late ? "Sent, marked late. Thanks for catching up." : "Sent. That's your day logged. 🔥");
            },
          )
        }
      >
        {pending ? <Loader2 className="animate-spin" /> : <Send />} {sent ? "Save changes" : `Send ${day.items.length} line${day.items.length === 1 ? "" : "s"}`}
      </Button>
      <p className="text-xs text-muted-foreground">Only you and your managers see your updates.</p>
    </section>
  );
}

function LeaveCard({ day, act, pending }: { day: DeskDay; act: Act; pending: boolean }) {
  return (
    <section className="flex flex-wrap items-center gap-3 rounded-xl border border-sky-200 bg-sky-50 p-5 text-sky-950 dark:border-sky-800 dark:bg-sky-950/40 dark:text-sky-100">
      <CalendarOff className="size-5" />
      <p className="min-w-0 flex-1">
        {day.update?.leave_by_other ? "Your manager marked you on leave for this day." : "You're on leave for this day."} No reminders, and your streak is safe.
      </p>
      <Button variant="outline" disabled={pending} onClick={() => act(() => setLeaveAction(day.date, false))}>
        I&rsquo;m working after all
      </Button>
    </section>
  );
}

// --- History and labels --------------------------------------------------------

function History({ history, colors }: { history: Desk["history"]; colors: Map<number, LabelColor> }) {
  if (history.length === 0) return null;
  return (
    <section className="space-y-3">
      <h2 className="font-medium">Your last 30 days</h2>
      <ul className="space-y-2">
        {history.map((h) => (
          <li key={h.date}>
            <details className="group rounded-lg border bg-card">
              <summary className="flex cursor-pointer list-none items-center gap-3 p-3">
                <span className="w-28 shrink-0 text-sm font-medium">{formatDate(h.date)}</span>
                <span className={cn("rounded-full border px-2 py-0.5 text-xs", STATE_TONE[h.state])}>{DAY_STATE_LABELS[h.state]}</span>
                <span className="min-w-0 flex-1 truncate text-sm text-muted-foreground">
                  {h.items.length ? `${h.items.length} line${h.items.length === 1 ? "" : "s"}` : ""}
                  {h.update.summary ? ` · ${h.update.summary}` : ""}
                </span>
                {h.update.mood ? <span className="text-sm">{MOOD_LABELS[h.update.mood].split(" ")[0]}</span> : null}
                <ChevronDown className="size-4 text-muted-foreground transition-transform group-open:rotate-180" />
              </summary>
              {h.items.length ? (
                <ul className="space-y-1.5 border-t p-3">
                  {h.items.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center gap-2 text-sm">
                      <LabelChip name={i.label} color={i.label_id ? colors.get(i.label_id) : undefined} />
                      <span className="font-medium">{i.lead_name ?? i.client}</span>
                      {i.amount !== null ? <span className="text-muted-foreground">{rupees(i.amount)}</span> : null}
                      {i.note ? <span className="text-muted-foreground">· {i.note}</span> : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </details>
          </li>
        ))}
      </ul>
    </section>
  );
}

function MyLabels({ labels, act, pending }: { labels: DailyLabel[]; act: Act; pending: boolean }) {
  const own = labels.filter((l) => !l.team);
  const [name, setName] = useState("");
  const [stage, setStage] = useState("");
  const [color, setColor] = useState<LabelColor>("teal");
  return (
    <details className="rounded-lg border bg-card">
      <summary className="cursor-pointer list-none p-3 font-medium">
        <Tag className="mr-2 inline size-4" />
        My labels ({own.length})
      </summary>
      <div className="space-y-3 border-t p-3">
        {own.length ? (
          <ul className="flex flex-wrap gap-2">
            {own.map((l) => (
              <li key={l.id} className="flex items-center gap-1">
                <LabelChip name={l.name} color={l.color} />
                {l.stage ? <span className="text-xs text-muted-foreground">({WORK_STAGE_LABELS[l.stage].slice(4)})</span> : null}
                <button type="button" aria-label={`Remove label ${l.name}`} disabled={pending} onClick={() => act(() => hideLabelAction(l.id))} className="rounded p-0.5 text-muted-foreground hover:text-foreground">
                  <X className="size-3.5" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">You haven&rsquo;t made any labels yet. Team labels are always there.</p>
        )}
        <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_200px_auto_auto]">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="New label" maxLength={LABEL_NAME_MAX} aria-label="New label name" />
          <NativeSelect value={stage} onChange={(e) => setStage(e.target.value)} aria-label="Counts as stage">
            <option value="">Counts as: no stage</option>
            {WORK_STAGES.map((s) => (
              <option key={s} value={s}>
                Counts as: {WORK_STAGE_LABELS[s].slice(4)}
              </option>
            ))}
          </NativeSelect>
          <div className="flex items-center gap-1" role="radiogroup" aria-label="Colour">
            {LABEL_COLORS.map((c) => (
              <button
                key={c}
                type="button"
                role="radio"
                aria-checked={color === c}
                aria-label={c}
                onClick={() => setColor(c)}
                className={cn("size-5 rounded-full border", LABEL_CHIP[c], color === c && "ring-2 ring-primary ring-offset-1")}
              />
            ))}
          </div>
          <Button
            type="button"
            variant="outline"
            disabled={pending || !name.trim()}
            onClick={() => act(() => createLabelAction(name, stage || null, color, false), (r) => r.ok && setName(""))}
          >
            <Plus /> Add
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">&ldquo;Counts as&rdquo; lets your own label add up in the managers&rsquo; stage report.</p>
      </div>
    </details>
  );
}
