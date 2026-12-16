"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Dialog } from "radix-ui";
import { Pencil, Plus, Sparkles, X } from "lucide-react";

import { createWorkTaskAction, suggestFromLeadAction, updateWorkTaskAction } from "@/app/(app)/tasks/actions";
import { LeadPicker, type LeadRef } from "@/components/tasks/task-form";
import { Button } from "@/components/ui/button";
import { DictateButton } from "@/components/ui/dictate";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { addDays, businessDateOf, formatDate, formatDateTime, todayInBusinessTz } from "@/lib/dates";
import { safeAction } from "@/lib/safe-action";
import {
  describeRepeat,
  firstRepeatDue,
  isoWeekday,
  parseTags,
  WEEKDAY_LETTERS,
  WEEKDAY_NAMES,
  WEEKDAYS,
  WORKING_DAYS,
  TASK_PRIORITIES,
  TASK_PRIORITY_LABELS,
  TASK_REPEAT_LABELS,
  TASK_REPEATS,
  type DueSuggestion,
  type TaskPriority,
  type TaskRepeat,
} from "@/lib/work-tasks";
import { ProgressButton } from "@/components/motion/progress-button";

type Member = { id: string; full_name: string; role?: string };

export type TemplateOption = {
  id: number;
  name: string;
  title: string;
  description: string;
  priority: TaskPriority;
  tags: string;
  due_in_days: number | null;
  shared: boolean;
};

export type EditableWorkTask = {
  id: number;
  title: string;
  description: string;
  priority: TaskPriority;
  due_date: string;
  due_time: string;
  assignee_id: string;
  tags: string[];
  lead: LeadRef | null;
  repeat: TaskRepeat;
  repeat_days: number[];
  repeat_month_day: number | null;
  remind_date: string;
  remind_time: string;
  remind_message: string;
};

/**
 * New task (or edit). Pick who it is for: yourself makes a private to-do,
 * anyone else on the team an assigned task with a shared thread. Repeats work
 * like a phone alarm: day dots for every day, one weekday, or a day of the
 * month, each with a time. A separate reminder can go out before the due
 * time with its own message (bell and WhatsApp). A template fills the form;
 * linking a lead suggests a due date from its renewal and tags from its product.
 */
export function TaskEditor({
  members,
  admin = true,
  currentUserId,
  task,
  defaultAssignee,
  templates,
  trigger,
}: {
  /** Who the task can be for (from taskRecipients): the caller, then everyone active. Undefined: always the caller. */
  members?: Member[];
  /** Whether the caller is an admin (changes the wording: give vs raise). */
  admin?: boolean;
  currentUserId: string;
  task?: EditableWorkTask;
  defaultAssignee?: string;
  /** Templates to start a new task from. */
  templates?: TemplateOption[];
  trigger?: "button" | "icon";
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [due, setDue] = useState(task?.due_date ?? "");
  const [time, setTime] = useState(task?.due_time || "18:00");
  const [repeat, setRepeat] = useState<TaskRepeat>(task?.repeat ?? "none");
  const startDay = task?.due_date || todayInBusinessTz();
  const [days, setDays] = useState<number[]>(
    task?.repeat === "daily" && task.repeat_days.length
      ? task.repeat_days
      : task?.repeat === "weekly" && task.repeat_days.length
        ? task.repeat_days
        : [...WEEKDAYS],
  );
  const [weekday, setWeekday] = useState<number>(
    task?.repeat === "weekly" && task.repeat_days[0] ? task.repeat_days[0] : isoWeekday(startDay),
  );
  const [monthDay, setMonthDay] = useState<number>(task?.repeat_month_day ?? Number(startDay.slice(8, 10)));
  // While the repeat is as saved, an edit keeps the task's own due date.
  const [ruleTouched, setRuleTouched] = useState(false);
  const [remindOn, setRemindOn] = useState(Boolean(task?.remind_date));
  const [remindDate, setRemindDate] = useState(task?.remind_date ?? "");
  const [remindTime, setRemindTime] = useState(task?.remind_time || "10:00");
  // When the dialog opened, to warn about a reminder time that has passed.
  const [openedAt, setOpenedAt] = useState(0);
  const [tags, setTags] = useState((task?.tags ?? []).join(", "));
  const [suggestion, setSuggestion] = useState<{
    due: DueSuggestion | null;
    tags: string[];
  } | null>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const detailsRef = useRef<HTMLTextAreaElement>(null);
  const priorityRef = useRef<HTMLSelectElement>(null);
  const editing = Boolean(task);

  const rule = {
    repeat,
    days: repeat === "weekly" ? [weekday] : repeat === "daily" ? days : [],
    monthDay: repeat === "monthly" ? monthDay : null,
  };
  const repeatDue =
    repeat === "none"
      ? null
      : !ruleTouched && editing && task?.due_date && task.repeat === repeat
        ? task.due_date
        : (() => {
            const at = firstRepeatDue(rule, time || "18:00");
            return at ? businessDateOf(at) : "";
          })();
  const dueDate = repeat === "none" ? due : (repeatDue ?? "");
  const touch = () => setRuleTouched(true);
  const toggleDay = (d: number) => {
    touch();
    setDays((current) => (current.includes(d) ? current.filter((x) => x !== d) : [...current, d].sort((a, b) => a - b)));
  };

  function applyTemplate(id: string) {
    const t = templates?.find((x) => String(x.id) === id);
    if (!t) return;
    if (titleRef.current) titleRef.current.value = t.title;
    if (detailsRef.current) detailsRef.current.value = t.description;
    if (priorityRef.current) priorityRef.current.value = t.priority;
    setTags(t.tags);
    setDue(t.due_in_days == null ? "" : addDays(todayInBusinessTz(), t.due_in_days));
  }

  function onLead(lead: LeadRef | null) {
    setSuggestion(null);
    if (!lead) return;
    void suggestFromLeadAction(lead.id).then((r) => {
      if (r.ok && (r.due || r.tags.length)) setSuggestion({ due: r.due, tags: r.tags });
    });
  }

  function submit(formData: FormData) {
    setError(null);
    start(async () => {
      const result = await safeAction(() => (task ? updateWorkTaskAction(task.id, formData) : createWorkTaskAction(formData)));
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setOpen(false);
      if (!task && "id" in result && result.id) router.push(`/tasks/${result.id}`);
      else router.refresh();
    });
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setError(null);
          setOpenedAt(Date.now());
        }
      }}
    >
      <Dialog.Trigger asChild>
        {trigger === "icon" ? (
          <Button variant="outline" size="sm">
            <Pencil /> Edit
          </Button>
        ) : (
          <Button>
            <Plus /> New task
          </Button>
        )}
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="motion-overlay fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content className="motion-dialog fixed top-1/2 left-1/2 z-50 max-h-[calc(100svh-2rem)] w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 -translate-y-1/2 overflow-y-auto overscroll-contain rounded-2xl border bg-background p-5 shadow-lift sm:p-6">
          <div className="mb-4 flex items-start justify-between gap-2">
            <div>
              <Dialog.Title className="text-lg font-medium">{editing ? "Edit task" : "New task"}</Dialog.Title>
              <Dialog.Description className="text-sm text-muted-foreground">
                {!members
                  ? "Only you see your own tasks."
                  : "Give it to anyone on the team for a shared thread, or keep it as your own private to-do."}
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button type="button" aria-label="Close" className="rounded p-1 text-muted-foreground hover:text-foreground">
                <X className="size-5" />
              </button>
            </Dialog.Close>
          </div>

          <form action={submit} className="space-y-4">
            {!editing && templates?.length ? (
              <div className="space-y-1.5">
                <Label htmlFor="task-template">Start from a template</Label>
                <NativeSelect id="task-template" defaultValue="" onChange={(e) => applyTemplate(e.target.value)}>
                  <option value="">Blank task</option>
                  {templates.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                      {t.shared ? " (team)" : ""}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            ) : null}
            <div className="space-y-1.5">
              <Label htmlFor="task-title">Title</Label>
              <div className="flex gap-2">
                <Input
                  id="task-title"
                  ref={titleRef}
                  name="title"
                  required
                  maxLength={200}
                  defaultValue={task?.title}
                  placeholder="Collect KYC documents from Acme"
                />
                <DictateButton target={titleRef} />
              </div>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="task-details">Details</Label>
              <Textarea
                id="task-details"
                ref={detailsRef}
                name="description"
                rows={3}
                maxLength={5000}
                defaultValue={task?.description}
                placeholder="What done looks like, documents needed, who to call."
              />
              <DictateButton target={detailsRef} />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="task-priority">Priority</Label>
                <NativeSelect id="task-priority" ref={priorityRef} name="priority" defaultValue={task?.priority ?? "P2"}>
                  {TASK_PRIORITIES.map((p) => (
                    <option key={p} value={p}>
                      {TASK_PRIORITY_LABELS[p]}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              {members ? (
                <div className="space-y-1.5">
                  <Label htmlFor="task-assignee">For</Label>
                  <NativeSelect id="task-assignee" name="assignee" defaultValue={task?.assignee_id ?? defaultAssignee ?? currentUserId}>
                    {members.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.id === currentUserId ? `Me (private to-do)` : `${m.full_name}${m.role === "ADMIN" ? " (admin)" : ""}`}
                      </option>
                    ))}
                  </NativeSelect>
                  {!admin && !task ? (
                    <label className="flex items-center gap-2 pt-1 text-xs text-muted-foreground">
                      <input type="checkbox" name="approval" value="on" className="size-4 accent-primary" />
                      Ask for approval when it goes to an admin (they get Approve / Reject)
                    </label>
                  ) : null}
                </div>
              ) : (
                <input type="hidden" name="assignee" value="" />
              )}
              <div className="space-y-1.5 sm:col-span-2">
                <Label htmlFor="task-repeat">Repeats</Label>
                <NativeSelect
                  id="task-repeat"
                  name="repeat"
                  value={repeat}
                  onChange={(e) => {
                    touch();
                    setRepeat(e.target.value as TaskRepeat);
                  }}
                >
                  {TASK_REPEATS.map((r) => (
                    <option key={r} value={r}>
                      {TASK_REPEAT_LABELS[r]}
                    </option>
                  ))}
                </NativeSelect>
              </div>
              {repeat === "none" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="task-due">Due date</Label>
                  <Input id="task-due" type="date" name="due_date" value={due} onChange={(e) => setDue(e.target.value)} />
                </div>
              ) : (
                <input type="hidden" name="due_date" value={dueDate} />
              )}
              {repeat === "daily" ? (
                <fieldset className="space-y-1.5 sm:col-span-2">
                  <legend className="mb-1.5 text-sm font-medium">On these days</legend>
                  <DayDots selected={days} onToggle={toggleDay} />
                  <div className="flex gap-3 text-xs">
                    <button type="button" className="text-primary hover:underline" onClick={() => (touch(), setDays([...WEEKDAYS]))}>
                      Every day
                    </button>
                    <button type="button" className="text-primary hover:underline" onClick={() => (touch(), setDays([...WORKING_DAYS]))}>
                      Mon to Sat
                    </button>
                  </div>
                  <input type="hidden" name="repeat_days" value={days.join(",")} />
                </fieldset>
              ) : null}
              {repeat === "weekly" ? (
                <fieldset className="space-y-1.5 sm:col-span-2">
                  <legend className="mb-1.5 text-sm font-medium">Every week on</legend>
                  <DayDots selected={[weekday]} onToggle={(d) => (touch(), setWeekday(d))} single />
                  <input type="hidden" name="repeat_days" value={String(weekday)} />
                </fieldset>
              ) : null}
              {repeat === "monthly" ? (
                <div className="space-y-1.5">
                  <Label htmlFor="task-month-day">Day of the month</Label>
                  <NativeSelect
                    id="task-month-day"
                    name="repeat_month_day"
                    value={monthDay}
                    onChange={(e) => {
                      touch();
                      setMonthDay(Number(e.target.value));
                    }}
                  >
                    {Array.from({ length: 31 }, (_, i) => i + 1).map((d) => (
                      <option key={d} value={d}>
                        {d}
                        {d > 28 ? " (or the month's last day)" : ""}
                      </option>
                    ))}
                  </NativeSelect>
                </div>
              ) : null}
              <div className="space-y-1.5">
                <Label htmlFor="task-time">Time</Label>
                <Input
                  id="task-time"
                  type="time"
                  name="due_time"
                  value={time}
                  onChange={(e) => {
                    setTime(e.target.value);
                    touch();
                  }}
                />
              </div>
              {repeat !== "none" ? (
                <p className="text-xs text-muted-foreground sm:col-span-2">
                  {describeRepeat(rule)} at {time || "18:00"}. {dueDate ? `First due ${formatDate(dueDate)}. ` : "Pick at least one day. "}
                  When one is done, the next is created.
                </p>
              ) : null}
            </div>

            <fieldset className="space-y-2 rounded-xl border p-3">
              <label className="flex items-center gap-2 text-sm font-medium">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={remindOn}
                  onChange={(e) => {
                    setRemindOn(e.target.checked);
                    if (e.target.checked && !remindDate) setRemindDate(dueDate || todayInBusinessTz());
                    if (e.target.checked && !task?.remind_time && dueDate === todayInBusinessTz()) setRemindTime(nextHour());
                  }}
                />
                Schedule a reminder
              </label>
              {remindOn ? (
                <>
                  <div className="grid grid-cols-2 gap-3">
                    <div className="space-y-1.5">
                      <Label htmlFor="task-remind-date">Date</Label>
                      <Input
                        id="task-remind-date"
                        type="date"
                        value={remindDate}
                        onChange={(e) => setRemindDate(e.target.value)}
                        required
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="task-remind-time">Time</Label>
                      <Input
                        id="task-remind-time"
                        type="time"
                        value={remindTime}
                        onChange={(e) => setRemindTime(e.target.value)}
                        required
                      />
                    </div>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="task-remind-message">WhatsApp message</Label>
                    <Textarea
                      id="task-remind-message"
                      name="remind_message"
                      rows={2}
                      maxLength={500}
                      defaultValue={task?.remind_message}
                      placeholder="Call Rajesh for the GMC renewal documents before lunch."
                    />
                    <p className="text-xs text-muted-foreground">
                      Goes to the person&apos;s bell and WhatsApp at that time
                      {remindDate && remindTime ? ` (${formatDateTime(`${remindDate}T${remindTime}:00+05:30`)})` : ""}. Repeating tasks keep
                      the same gap before each due time.
                    </p>
                    {remindDate &&
                    remindTime &&
                    remindDate !== task?.remind_date &&
                    Date.parse(`${remindDate}T${remindTime}:00+05:30`) < openedAt ? (
                      <p className="text-xs text-destructive">That time has already passed. Pick a later one.</p>
                    ) : null}
                  </div>
                </>
              ) : (
                <input type="hidden" name="remind_message" value="" />
              )}
              <input type="hidden" name="remind_date" value={remindOn ? remindDate : ""} />
              <input type="hidden" name="remind_time" value={remindOn ? remindTime : ""} />
            </fieldset>

            <div className="space-y-1.5">
              <Label>Lead</Label>
              <LeadPicker defaultLead={task?.lead ?? null} onChange={onLead} />
              {suggestion ? (
                <div className="flex flex-wrap items-center gap-2 rounded-md border border-gold-200 bg-gold-50 px-3 py-2 text-xs text-gold-900">
                  <Sparkles className="size-3.5" />
                  {suggestion.due ? (
                    <button
                      type="button"
                      className="font-medium underline-offset-2 hover:underline"
                      onClick={() => setDue(suggestion.due!.date)}
                    >
                      Due {formatDate(suggestion.due.date)} ({suggestion.due.reason})
                    </button>
                  ) : null}
                  {suggestion.tags.length ? (
                    <button
                      type="button"
                      className="font-medium underline-offset-2 hover:underline"
                      onClick={() => setTags(parseTags([...parseTags(tags), ...suggestion.tags]).join(", "))}
                    >
                      Add tags: {suggestion.tags.join(", ")}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {/* Tags come only from the suggestion chip above (so nothing is added unasked). */}
              <input type="hidden" name="auto_tag" value="off" />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="task-tags">Tags</Label>
              <Input
                id="task-tags"
                name="tags"
                value={tags}
                onChange={(e) => setTags(e.target.value)}
                placeholder="kyc, renewal, docs pending"
                maxLength={400}
              />
              <p className="text-xs text-muted-foreground">Comma separated, up to 6.</p>
            </div>

            {error ? <p className="text-sm text-destructive">{error}</p> : null}
            <div className="flex justify-end gap-2">
              <Dialog.Close asChild>
                <Button type="button" variant="ghost">
                  Cancel
                </Button>
              </Dialog.Close>
              <ProgressButton type="submit" pending={pending}>
                {editing ? "Save" : "Create task"}
              </ProgressButton>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** The next whole hour in India, for a reminder set on a task due today. */
function nextHour(): string {
  const hour = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: "Asia/Kolkata" }).format(new Date()));
  return `${String(Math.min(hour + 1, 23)).padStart(2, "0")}:00`;
}

/** M T W T F S S dots, like a phone alarm. */
function DayDots({ selected, onToggle, single = false }: { selected: number[]; onToggle: (day: number) => void; single?: boolean }) {
  return (
    <div className="flex flex-wrap gap-1.5" role={single ? "radiogroup" : "group"}>
      {WEEKDAYS.map((d) => {
        const on = selected.includes(d);
        return (
          <button
            key={d}
            type="button"
            role={single ? "radio" : "checkbox"}
            aria-checked={on}
            aria-label={WEEKDAY_NAMES[d]}
            title={WEEKDAY_NAMES[d]}
            onClick={() => onToggle(d)}
            className={`flex size-9 items-center justify-center rounded-full border text-sm font-medium transition-colors ${
              on ? "border-primary bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:border-primary/60"
            }`}
          >
            {WEEKDAY_LETTERS[d]}
          </button>
        );
      })}
    </div>
  );
}
