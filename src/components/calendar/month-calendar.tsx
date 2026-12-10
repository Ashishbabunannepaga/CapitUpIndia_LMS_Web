"use client";

import { useState } from "react";
import { LeadLink } from "@/components/leads/lead-link";
import { CalendarClock, CheckCircle2, ChevronLeft, ChevronRight, UserX } from "lucide-react";

import { AssignAgentSelect } from "@/components/leads/lead-detail-actions";

import { TaskList, type TaskEditing, type TaskItem } from "@/components/my-day/my-day-widgets";
import { Button } from "@/components/ui/button";
import { ClockTime } from "@/components/ui/clock";
import { calendarHref, gridDays, shiftMonth, type CalendarFilter } from "@/lib/calendar-view";
import { formatDate } from "@/lib/dates";
import {
  CALENDAR_CATEGORIES,
  CALENDAR_CATEGORY_LABELS,
  CALENDAR_CATEGORY_STYLES,
  CALENDAR_PILL_LABELS,
  CALENDAR_PILL_STYLES,
  CALENDAR_PILLS,
  calendarPills,
  pillMatchesFilter,
  type CalendarCategory,
  type CalendarPill,
  type EventKind,
} from "@/lib/domain";
import { cn } from "@/lib/utils";
import { TASK_STATUS_LABELS, type TaskPriority, type TaskStatus } from "@/lib/work-tasks";
import Link from "next/link";

export type CalendarEntry = {
  id: number;
  title: string;
  /** Business-time date, YYYY-MM-DD. */
  date: string;
  timestamp: string;
  leadId: number | null;
  leadName?: string | null;
  kind: EventKind;
  notes: string;
  assigneeId?: string | null;
  isRenewal: boolean;
  /** Its colours: corporate or retail renewal, active client, task. */
  categories: CalendarCategory[];
  /** The lead's product as the calendar names it ("GMC", "Fire", "Motor"...). */
  productLabel?: string | null;
  isCompleted: boolean;
  isSystem: boolean;
  agentName?: string | null;
  /** A Task Grid task (opens its thread); id is the task id. */
  gridTask?: { priority: TaskPriority; status: TaskStatus; personal: boolean };
};

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

const monthLabelFormat = new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });

function monthLabel(month: string): string {
  return monthLabelFormat.format(new Date(`${month}-01T00:00:00Z`));
}

const RENEWAL_PILLS: readonly CalendarPill[] = ["gmc_renewal", "retail_renewal", "retail_won"];

/** Short label for a day cell, e.g. "2 Fire" or "1 task"; the full name is in its tooltip. */
function cellLabel(category: CalendarPill, n: number, product?: string): string {
  switch (category) {
    case "gmc_renewal":
    case "retail_renewal":
    case "retail_won":
      // Renewals are named by the lead's own product, never a default.
      return product ?? "renewal";
    case "active_client":
      return "active";
    case "meeting":
      return n === 1 ? "meeting" : "meetings";
    case "task":
      return n === 1 ? "task" : "tasks";
    case "grid_task":
      return n === 1 ? "grid task" : "grid tasks";
  }
}

/** Month grid of renewals and tasks, with the selected day's list beside it. */
/** A renewal of a lead nobody owns yet (tasks and meetings always have someone). */
function isUnassigned(entry: CalendarEntry): boolean {
  return entry.isRenewal && !entry.assigneeId && !entry.gridTask;
}

/**
 * Month grid of renewals and tasks, with the selected day's list beside it.
 * The month comes from the URL (the page loads only that month); the chip
 * is kept in the URL too, without a reload, so both are remembered.
 */
export function MonthCalendar({
  entries,
  today,
  month,
  initialFilter = "all",
  showAgent,
  assignAgents,
  editing,
}: {
  entries: CalendarEntry[];
  today: string;
  /** YYYY-MM shown; entries cover its 6-week grid. */
  month: string;
  initialFilter?: CalendarFilter;
  showAgent: boolean;
  /** Admins: an "Unassigned" chip, and a picker to give an unassigned renewal's lead to an agent. */
  assignAgents?: { id: string; full_name: string }[];
  /** Lets people edit their tasks and meetings from the day list. */
  editing?: TaskEditing;
}) {
  const [selected, setSelected] = useState(today.startsWith(month) ? today : `${month}-01`);
  const [filter, setFilterState] = useState<CalendarFilter>(initialFilter);
  const setFilter = (next: CalendarFilter) => {
    setFilterState(next);
    window.history.replaceState(null, "", calendarHref({ month, show: next }, today));
  };

  const totals = new Map<CalendarFilter, number>();
  for (const entry of entries) {
    if (!entry.date.startsWith(month)) continue;
    for (const c of entry.categories) totals.set(c, (totals.get(c) ?? 0) + 1);
    if (isUnassigned(entry)) totals.set("unassigned", (totals.get("unassigned") ?? 0) + 1);
  }
  const shown =
    filter === "all"
      ? entries
      : filter === "unassigned"
        ? entries.filter(isUnassigned)
        : entries.filter((e) => e.categories.includes(filter));
  const chips: CalendarFilter[] = ["all", ...CALENDAR_CATEGORIES, ...(assignAgents ? (["unassigned"] as const) : [])];

  const byDay = new Map<string, CalendarEntry[]>();
  for (const entry of shown) {
    byDay.set(entry.date, [...(byDay.get(entry.date) ?? []), entry]);
  }
  const days = gridDays(month);
  const dayEntries = (byDay.get(selected) ?? []).sort((a, b) => a.timestamp.localeCompare(b.timestamp));

  const tasks: TaskItem[] = dayEntries
    .filter((e) => !e.isRenewal && !e.gridTask)
    .map((e) => ({
      id: e.id,
      title: e.title,
      leadId: e.leadId,
      leadName: e.leadName,
      timestamp: e.timestamp,
      whenLabel: "",
      kind: e.kind,
      notes: e.notes,
      assigneeId: e.assigneeId,
      assigneeName: showAgent ? e.agentName : null,
      isCompleted: e.isCompleted,
      isSystem: e.isSystem,
      overdue: e.date < today && !e.isCompleted,
    }));
  const renewals = dayEntries.filter((e) => e.isRenewal);
  const gridTasks = dayEntries.filter((e) => e.gridTask);

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      <section className="rounded-2xl border bg-card p-4 shadow-card">
        <header className="mb-3 flex items-center justify-between">
          <h2 className="font-semibold">{monthLabel(month)}</h2>
          <div className="flex items-center gap-1">
            <Button asChild variant="ghost" size="sm">
              <Link href={calendarHref({ month: shiftMonth(month, -1), show: filter }, today)} scroll={false} aria-label="Previous month">
                <ChevronLeft />
              </Link>
            </Button>
            <Button asChild variant="ghost" size="sm">
              <Link href={calendarHref({ month: today.slice(0, 7), show: filter }, today)} scroll={false}>
                Today
              </Link>
            </Button>
            <Button asChild variant="ghost" size="sm">
              <Link href={calendarHref({ month: shiftMonth(month, 1), show: filter }, today)} scroll={false} aria-label="Next month">
                <ChevronRight />
              </Link>
            </Button>
          </div>
        </header>

        <div className="mb-3 flex flex-wrap gap-1.5" role="group" aria-label="Calendar filter">
          {chips.map((option) => {
            const active = filter === option;
            const count = option === "all" ? undefined : (totals.get(option) ?? 0);
            return (
              <button
                key={option}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(option)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors",
                  active
                    ? option === "all"
                      ? "border-primary bg-primary text-primary-foreground"
                      : option === "unassigned"
                        ? "border-amber-300 bg-amber-500 text-white"
                        : CALENDAR_CATEGORY_STYLES[option].chip
                    : "bg-card text-foreground hover:bg-accent",
                )}
              >
                {option === "all" ? null : option === "unassigned" ? (
                  <UserX className={cn("size-3.5", active ? "text-white" : "text-amber-600")} aria-hidden="true" />
                ) : (
                  <span
                    className={cn("size-2 rounded-full", active ? "bg-white" : CALENDAR_CATEGORY_STYLES[option].dot)}
                    aria-hidden="true"
                  />
                )}
                {option === "all" ? "All" : option === "unassigned" ? "Unassigned" : CALENDAR_CATEGORY_LABELS[option]}
                {count !== undefined ? <span className="tabular-nums opacity-75">{count}</span> : null}
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-7 gap-px text-center text-xs font-medium text-muted-foreground">
          {WEEKDAYS.map((day) => (
            <div key={day} className="py-1">
              {day}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-px overflow-hidden rounded-lg border bg-border">
          {days.map((day) => {
            const items = byDay.get(day) ?? [];
            // One tile per colour, and per product for renewals ("2 Fire", "1 GMC").
            const counts = CALENDAR_PILLS.flatMap((c): { key: string; c: CalendarPill; n: number; product?: string }[] => {
              if (filter !== "unassigned" && !pillMatchesFilter(c, filter)) return [];
              const matching = items.filter((i) => calendarPills(i.categories).includes(c));
              if (matching.length === 0) return [];
              if (!RENEWAL_PILLS.includes(c)) return [{ key: c, c, n: matching.length }];
              const byProduct = new Map<string, number>();
              for (const i of matching) {
                const product = i.productLabel ?? "Renewal";
                byProduct.set(product, (byProduct.get(product) ?? 0) + 1);
              }
              return [...byProduct].map(([product, n]) => ({ key: `${c}:${product}`, c, n, product }));
            });
            const inMonth = day.startsWith(month);
            return (
              <button
                key={day}
                type="button"
                onClick={() => setSelected(day)}
                aria-pressed={selected === day}
                className={cn(
                  "min-h-20 bg-card p-1.5 text-left transition-colors hover:bg-accent",
                  !inMonth && "bg-muted/40 text-muted-foreground",
                  selected === day && "ring-2 ring-primary ring-inset",
                )}
              >
                <span
                  className={cn(
                    "inline-flex size-6 items-center justify-center rounded-full text-xs",
                    day === today && "bg-primary font-semibold text-primary-foreground",
                  )}
                >
                  {Number(day.slice(8))}
                </span>
                <span className="mt-1 flex flex-col gap-0.5">
                  {counts.map(({ key, c, n, product }) => (
                    <span
                      key={key}
                      title={product ? `${product} · ${CALENDAR_PILL_LABELS[c]}` : CALENDAR_PILL_LABELS[c]}
                      className={cn(
                        "flex items-center gap-1 truncate rounded px-1 text-[11px] font-medium",
                        CALENDAR_PILL_STYLES[c].pill,
                      )}
                    >
                      <span className={cn("size-1.5 shrink-0 rounded-full", CALENDAR_PILL_STYLES[c].dot)} aria-hidden="true" />
                      <span className="truncate tabular-nums">
                        {n}
                        <span className="hidden sm:inline"> {cellLabel(c, n, product)}</span>
                      </span>
                    </span>
                  ))}
                </span>
              </button>
            );
          })}
        </div>
        <ul className="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-label="Colour key">
          {CALENDAR_PILLS.map((c) => (
            <li key={c} className="flex items-center gap-1.5">
              <span className={cn("size-2.5 rounded-full", CALENDAR_PILL_STYLES[c].dot)} aria-hidden="true" />
              {CALENDAR_PILL_LABELS[c]}
            </li>
          ))}
        </ul>
      </section>

      <section className="rounded-2xl border bg-card shadow-card">
        <header className="border-b px-5 py-3">
          <h2 className="text-sm font-semibold">{formatDate(selected)}</h2>
        </header>
        <div className="space-y-4 px-5 py-4">
          <div>
            <h3 className="text-xs font-medium text-muted-foreground">Renewals</h3>
            {renewals.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">No renewals due.</p>
            ) : (
              <ul className="divide-y">
                {renewals.map((entry) => (
                  <li key={entry.id} className="flex items-start gap-2 py-2 text-sm">
                    {entry.isCompleted ? (
                      <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                    ) : (
                      <CalendarClock className="mt-0.5 size-4 shrink-0 text-warning" />
                    )}
                    <span className="mt-1.5 flex shrink-0 gap-0.5" aria-hidden="true">
                      {calendarPills(entry.categories).map((c) => (
                        <span key={c} className={cn("size-2 rounded-full", CALENDAR_PILL_STYLES[c].dot)} />
                      ))}
                    </span>
                    <div className="min-w-0">
                      {entry.leadId ? (
                        <LeadLink href={`/leads/${entry.leadId}`} className="font-medium hover:text-primary hover:underline">
                          {entry.title}
                        </LeadLink>
                      ) : (
                        <span className="font-medium">{entry.title}</span>
                      )}
                      <p className="text-xs text-muted-foreground">
                        {[entry.productLabel, ...calendarPills(entry.categories).map((c) => CALENDAR_PILL_LABELS[c])]
                          .filter(Boolean)
                          .join(" · ")}{" "}
                        · <ClockTime timestamp={entry.timestamp} />
                        {showAgent && entry.agentName ? ` · ${entry.agentName}` : ""}
                      </p>
                      {showAgent && isUnassigned(entry) ? (
                        <div className="mt-1 flex flex-wrap items-center gap-2">
                          <span className="inline-flex items-center gap-1 text-xs font-medium text-amber-700">
                            <UserX className="size-3.5" aria-hidden="true" />
                            Unassigned
                          </span>
                          {assignAgents && entry.leadId && !entry.isCompleted ? (
                            <div className="w-40">
                              <AssignAgentSelect
                                leadId={entry.leadId}
                                agentId={null}
                                agents={assignAgents}
                                label={`Assign ${entry.leadName ?? "this lead"} to`}
                              />
                            </div>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div>
            <h3 className="text-xs font-medium text-muted-foreground">Meetings and tasks</h3>
            <TaskList tasks={tasks} emptyText="Nothing planned." editing={editing} />
          </div>
          <div>
            <h3 className="text-xs font-medium text-muted-foreground">Task Grid</h3>
            {gridTasks.length === 0 ? (
              <p className="py-2 text-sm text-muted-foreground">No Task Grid tasks due.</p>
            ) : (
              <ul className="divide-y">
                {gridTasks.map((entry) => {
                  const t = entry.gridTask!;
                  const done = t.status === "done";
                  const late = !done && Date.parse(entry.timestamp) < Date.parse(`${today}T00:00:00+05:30`);
                  return (
                    <li key={`grid-${entry.id}`} className="flex items-start gap-2 py-2 text-sm">
                      <span className={cn("mt-1.5 size-2 shrink-0 rounded-full", CALENDAR_PILL_STYLES.grid_task.dot)} aria-hidden="true" />
                      <div className="min-w-0">
                        <Link href={`/tasks/${entry.id}`} className={cn("font-medium hover:text-primary hover:underline", done && "text-muted-foreground line-through")}>
                          {entry.title}
                        </Link>
                        <p className={cn("text-xs text-muted-foreground", late && "text-destructive")}>
                          {t.priority} · {TASK_STATUS_LABELS[t.status]} · <ClockTime timestamp={entry.timestamp} />
                          {late ? " · overdue" : ""}
                          {entry.leadName ? ` · ${entry.leadName}` : ""}
                          {t.personal ? " · private" : entry.agentName ? ` · ${entry.agentName}` : ""}
                        </p>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
