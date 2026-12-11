import type { Metadata } from "next";
import Link from "next/link";
import { ChevronLeft, ChevronRight, Download } from "lucide-react";

import { PageHeader } from "@/components/app-shell/page-header";
import { LeaveButton, ReviewerPicker, TeamLabels } from "@/components/daily/admin-tools";
import { LabelChip, STATE_DOT, STATE_TONE } from "@/components/daily/label-chip";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { isTech, requireSession } from "@/lib/auth";
import { DAY_STATE_LABELS, MOOD_LABELS, rupees, WORK_STAGE_LABELS, type DayState } from "@/lib/daily-updates";
import { addDays, formatDate, formatTime, isIsoDate, todayInBusinessTz } from "@/lib/dates";
import { cn } from "@/lib/utils";
import { canReviewDaily, listLabels, reviewerSetup, teamDay, teamMonth } from "@/server/data/daily-updates";

export const metadata: Metadata = { title: "Daily updates" };

const param = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value) ?? "";
const monthLabel = (month: string) =>
  new Intl.DateTimeFormat("en-IN", { month: "long", year: "numeric", timeZone: "UTC" }).format(new Date(`${month}-01T00:00:00Z`));

// The reviewers' side of the daily update desk: who sent the day's update,
// what they wrote, the month at a glance, and the Excel register. The admin
// layout requires an admin; the data functions also require a picked
// reviewer (or the tech team).
export default async function DailyUpdatesPage({ searchParams }: PageProps<"/admin/daily-updates">) {
  const { ctx, actor } = await requireSession();
  if (!(await canReviewDaily(ctx, actor))) {
    return (
      <div className="mx-auto max-w-3xl">
        <PageHeader title="Daily updates" description="Only the admins picked to review daily updates can read the team's updates." />
      </div>
    );
  }
  const query = await searchParams;
  const today = todayInBusinessTz();
  const asked = param(query.date);
  const date = isIsoDate(asked) && asked <= today ? asked : today;
  const month = date.slice(0, 7);
  const tech = isTech(actor);
  const [day, grid, labels, setup] = await Promise.all([
    teamDay(ctx, actor, date),
    teamMonth(ctx, actor, month),
    listLabels(ctx, actor),
    tech ? reviewerSetup(ctx, actor) : Promise.resolve(null),
  ]);
  const counts = (state: DayState) => day.rows.filter((r) => r.state === state).length;
  const href = (d: string) => (d === today ? "/admin/daily-updates" : `/admin/daily-updates?date=${d}`);
  const exportFrom = `${month}-01`;
  const totalRupees = day.rows.reduce((sum, r) => sum + r.items.reduce((s, i) => s + (i.amount ?? 0), 0), 0);

  return (
    <div className="space-y-6">
      <PageHeader
        title="Daily updates"
        description="Each agent's update of the day. Missed and late come first, so you know whom to chase."
        actions={
          <div className="flex items-center gap-1">
            <Button asChild variant="outline" size="icon" aria-label="Previous day">
              <Link href={href(addDays(date, -1))}>
                <ChevronLeft />
              </Link>
            </Button>
            <span className="min-w-28 text-center text-sm font-medium">{date === today ? "Today" : formatDate(date)}</span>
            {date < today ? (
              <Button asChild variant="outline" size="icon" aria-label="Next day">
                <Link href={href(addDays(date, 1))}>
                  <ChevronRight />
                </Link>
              </Button>
            ) : (
              <Button variant="outline" size="icon" disabled aria-label="Next day">
                <ChevronRight />
              </Button>
            )}
          </div>
        }
      />

      {!day.working ? <p className="text-sm text-muted-foreground">{formatDate(date)} is a day off (Sunday or holiday). Nobody is expected to send one.</p> : null}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {(["submitted", "late", "pending", "missed", "leave"] as DayState[]).map((s) => (
          <div key={s} className={cn("rounded-lg border p-3", STATE_TONE[s])}>
            <p className="text-xs">{DAY_STATE_LABELS[s]}</p>
            <p className="text-2xl font-semibold tabular-nums">{counts(s)}</p>
          </div>
        ))}
        <div className="rounded-lg border p-3">
          <p className="text-xs text-muted-foreground">Amounts logged</p>
          <p className="text-2xl font-semibold tabular-nums">{totalRupees > 0 ? rupees(totalRupees) : "–"}</p>
        </div>
      </div>

      <section className="space-y-3">
        {day.rows.length === 0 ? <p className="text-sm text-muted-foreground">No agents yet.</p> : null}
        {day.rows.map((r) => (
          <Card key={r.user_id} className="gap-3 py-4">
            <CardHeader className="px-4">
              <div className="flex flex-wrap items-center gap-2">
                <CardTitle className="text-base">{r.full_name}</CardTitle>
                <span className={cn("rounded-full border px-2 py-0.5 text-xs", STATE_TONE[r.state])}>{DAY_STATE_LABELS[r.state]}</span>
                {r.update?.submitted_at ? <span className="text-xs text-muted-foreground">at {formatTime(r.update.submitted_at)}</span> : null}
                {r.update?.mood ? <span className="text-sm">{MOOD_LABELS[r.update.mood]}</span> : null}
                <span className="ml-auto">
                  {r.expected && (r.state === "missed" || r.state === "pending") ? <LeaveButton userId={r.user_id} date={date} on /> : null}
                  {r.state === "leave" ? <LeaveButton userId={r.user_id} date={date} on={false} /> : null}
                </span>
              </div>
              {r.update?.summary ? <CardDescription className="whitespace-pre-line">{r.update.summary}</CardDescription> : null}
            </CardHeader>
            {r.items.length ? (
              <CardContent className="px-4">
                <ul className="space-y-1.5">
                  {r.items.map((i) => (
                    <li key={i.id} className="flex flex-wrap items-center gap-2 text-sm">
                      <LabelChip name={i.label} color={labels.find((l) => l.id === i.label_id)?.color} />
                      {i.stage ? <span className="text-xs text-muted-foreground">{WORK_STAGE_LABELS[i.stage]}</span> : null}
                      {i.lead_id ? (
                        <Link href={`/leads/${i.lead_id}`} className="font-medium hover:underline">
                          {i.lead_name ?? i.client}
                        </Link>
                      ) : i.client ? (
                        <span className="font-medium">{i.client}</span>
                      ) : null}
                      {i.amount !== null ? <span className="text-muted-foreground">{rupees(i.amount)}</span> : null}
                      {i.note ? <span className="text-muted-foreground">· {i.note}</span> : null}
                    </li>
                  ))}
                </ul>
              </CardContent>
            ) : null}
          </Card>
        ))}
      </section>

      <Card>
        <CardHeader>
          <CardTitle>{monthLabel(month)} at a glance</CardTitle>
          <CardDescription>
            <span className="inline-flex flex-wrap gap-3">
              {(["submitted", "late", "leave", "missed", "off"] as DayState[]).map((s) => (
                <span key={s} className="inline-flex items-center gap-1">
                  <span className={cn("inline-block size-2.5 rounded-sm", STATE_DOT[s])} /> {DAY_STATE_LABELS[s]}
                </span>
              ))}
            </span>
          </CardDescription>
        </CardHeader>
        <CardContent className="overflow-x-auto">
          <table className="text-xs">
            <thead>
              <tr>
                <th className="sticky left-0 bg-card pr-3 text-left font-medium">Agent</th>
                {grid.days.map((d) => (
                  <th key={d} className="w-5 px-0.5 text-center font-normal text-muted-foreground">
                    <Link href={href(d)} className={cn("hover:underline", d === date && "font-semibold text-foreground")}>
                      {Number(d.slice(8))}
                    </Link>
                  </th>
                ))}
                <th className="pl-3 text-left font-medium whitespace-nowrap">Sent · Late · Missed</th>
              </tr>
            </thead>
            <tbody>
              {grid.rows.map((r) => (
                <tr key={r.user_id}>
                  <td className="sticky left-0 bg-card py-1 pr-3 whitespace-nowrap">{r.full_name}</td>
                  {r.states.map((s, i) => (
                    <td key={grid.days[i]} className="px-0.5 py-1 text-center">
                      {s ? <span title={`${formatDate(grid.days[i])}: ${DAY_STATE_LABELS[s]}`} className={cn("inline-block size-3.5 rounded-sm", STATE_DOT[s])} /> : null}
                    </td>
                  ))}
                  <td className="pl-3 whitespace-nowrap tabular-nums">
                    {r.sent} · {r.late} · {r.missed}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </CardContent>
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Download the register</CardTitle>
            <CardDescription>The same 12 columns as the old Excel Daily Register, one row per line, plus label and status. Up to 3 months.</CardDescription>
          </CardHeader>
          <CardContent>
            <form action="/admin/daily-updates/export" method="get" className="flex flex-wrap items-end gap-2">
              <label className="space-y-1 text-xs">
                From
                <Input type="date" name="from" defaultValue={exportFrom} max={today} required />
              </label>
              <label className="space-y-1 text-xs">
                To
                <Input type="date" name="to" defaultValue={date} max={today} required />
              </label>
              <Button type="submit" variant="outline">
                <Download /> Excel
              </Button>
            </form>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Team labels</CardTitle>
            <CardDescription>Everyone picks from these. Agents can add their own too; &ldquo;counts as&rdquo; keeps the stage report adding up.</CardDescription>
          </CardHeader>
          <CardContent>
            <TeamLabels labels={labels.filter((l) => l.team)} />
          </CardContent>
        </Card>

        {setup ? (
          <Card>
            <CardHeader>
              <CardTitle>Who reads the updates</CardTitle>
              <CardDescription>Tech team only. Agents never see each other&rsquo;s updates.</CardDescription>
            </CardHeader>
            <CardContent>
              <ReviewerPicker admins={setup.admins} chosen={setup.chosen} />
            </CardContent>
          </Card>
        ) : null}
      </div>
    </div>
  );
}
