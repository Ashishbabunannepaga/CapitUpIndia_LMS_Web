"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowDown, ArrowUp, ChevronsUp, Loader2, MessageSquare, Pause, ThumbsUp, Undo2, X } from "lucide-react";

import { decideRequestAction, rankRequestAction } from "@/app/(app)/requests/actions";
import { DueChip, PriorityBadge, TaskStatusBadge } from "@/components/work-tasks/task-badges";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDateTime } from "@/lib/dates";
import {
  explainScore,
  REQUEST_CATEGORY_LABELS,
  REQUEST_DECISION_LABELS,
  REQUEST_DECISION_STYLES,
  REQUEST_IMPACT_LABELS,
  REQUEST_URGENCY_LABELS,
  type RequestDecision,
} from "@/lib/requests";
import { safeAction } from "@/lib/safe-action";
import { cn } from "@/lib/utils";
import type { QueueItem, RankMove } from "@/server/data/requests";

const chip = "inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] font-medium whitespace-nowrap";

export function DecisionBadge({ decision }: { decision: RequestDecision }) {
  return <span className={cn(chip, REQUEST_DECISION_STYLES[decision])}>{REQUEST_DECISION_LABELS[decision]}</span>;
}

/**
 * The ranked queue. The approver gets approve / hold / decline and the order
 * buttons; the owner opens each request's Task Grid thread to work it.
 */
export function RequestQueue({ items, decides, owner }: { items: QueueItem[]; decides: boolean; owner: boolean }) {
  if (!items.length) {
    return <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">No open requests. The team sends them from Requests desk → Send a request.</p>;
  }
  return (
    <ol className="space-y-3">
      {items.map((item) => (
        <QueueRow key={item.task_id} item={item} decides={decides} owner={owner} />
      ))}
    </ol>
  );
}

function QueueRow({ item, decides, owner }: { item: QueueItem; decides: boolean; owner: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState("");

  function run(fn: () => Promise<{ ok: boolean; error?: string }>) {
    setError(null);
    start(async () => {
      const r = await safeAction(fn);
      if (!r.ok) setError("error" in r && r.error ? r.error : "That didn't save. Try again.");
      else {
        setDeclining(false);
        setNote("");
        router.refresh();
      }
    });
  }
  const decide = (d: RequestDecision, n = "") => run(() => decideRequestAction(item.task_id, d, n));
  const rank = (m: RankMove) => run(() => rankRequestAction(item.task_id, m));

  return (
    <li className={cn("rounded-xl border bg-card p-4 shadow-card", item.decision === "on_hold" && "opacity-75")}>
      <div className="flex items-start gap-3">
        <div
          className={cn(
            "flex size-9 shrink-0 items-center justify-center rounded-full text-sm font-semibold tabular-nums",
            item.boss_rank != null ? "bg-gold-400/20 text-foreground" : "bg-muted text-muted-foreground",
          )}
          title={item.boss_rank != null ? `Number ${item.boss_rank} in the approver's order` : "Ordered by score"}
        >
          {item.position ?? "–"}
        </div>
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <DecisionBadge decision={item.decision} />
            <PriorityBadge priority={item.priority} short />
            <TaskStatusBadge status={item.status} />
            {item.due_at ? <DueChip dueAt={item.due_at} /> : null}
            {item.boss_rank != null ? <span className={cn(chip, "border-gold-400/50")}>Approver&rsquo;s #{item.boss_rank}</span> : null}
          </div>
          <p className="font-medium break-words">{item.title}</p>
          <p className="text-xs text-muted-foreground">
            {REQUEST_CATEGORY_LABELS[item.category]} · {REQUEST_URGENCY_LABELS[item.urgency]} · Affects {REQUEST_IMPACT_LABELS[item.impact].toLowerCase()} ·{" "}
            {item.requester_name || "Someone"} · {formatDateTime(item.created_at)}
          </p>
          <p className="text-xs text-muted-foreground" title={explainScore(item.score)}>
            Score {item.score.total} ({explainScore(item.score)})
          </p>
          {item.description ? (
            <details className="text-sm">
              <summary className="cursor-pointer text-muted-foreground">Details</summary>
              <p className="mt-1 whitespace-pre-wrap break-words">{item.description}</p>
            </details>
          ) : null}
          {item.decision_note ? <p className="text-xs text-muted-foreground">Note: {item.decision_note}</p> : null}

          <div className="flex flex-wrap items-center gap-2 pt-1">
            {owner ? (
              <Button asChild size="sm" variant="outline">
                <Link href={`/tasks/${item.task_id}`}>
                  <MessageSquare /> Open thread
                </Link>
              </Button>
            ) : null}
            {decides && item.decision !== "approved" ? (
              <Button size="sm" onClick={() => decide("approved")} disabled={pending}>
                <ThumbsUp /> Approve
              </Button>
            ) : null}
            {decides && item.decision !== "on_hold" ? (
              <Button size="sm" variant="outline" onClick={() => decide("on_hold")} disabled={pending}>
                <Pause /> Hold
              </Button>
            ) : null}
            {decides ? (
              <Button size="sm" variant="outline" onClick={() => setDeclining((v) => !v)} disabled={pending}>
                <X /> Decline
              </Button>
            ) : null}
            {decides && item.decision === "approved" ? (
              <span className="flex items-center gap-1" aria-label="Order">
                <Button size="icon" variant="ghost" title="Move to the top" aria-label="Move to the top" onClick={() => rank("top")} disabled={pending}>
                  <ChevronsUp />
                </Button>
                <Button size="icon" variant="ghost" title="Move up" aria-label="Move up" onClick={() => rank("up")} disabled={pending}>
                  <ArrowUp />
                </Button>
                <Button size="icon" variant="ghost" title="Move down" aria-label="Move down" onClick={() => rank("down")} disabled={pending || item.boss_rank == null}>
                  <ArrowDown />
                </Button>
                {item.boss_rank != null ? (
                  <Button size="icon" variant="ghost" title="Back to ordering by score" aria-label="Back to ordering by score" onClick={() => rank("clear")} disabled={pending}>
                    <Undo2 />
                  </Button>
                ) : null}
              </span>
            ) : null}
            {pending ? <Loader2 className="size-4 animate-spin text-muted-foreground" /> : null}
          </div>

          {declining ? (
            <form
              className="flex flex-col gap-2 sm:flex-row"
              onSubmit={(e) => {
                e.preventDefault();
                decide("declined", note);
              }}
            >
              <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} placeholder="Why? They'll see this." autoFocus />
              <Button type="submit" size="sm" variant="destructive" disabled={pending || !note.trim()}>
                Decline request
              </Button>
            </form>
          ) : null}
          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
        </div>
      </div>
    </li>
  );
}

/** A requester's own requests, with where each one stands. */
export function MyRequests({ items }: { items: QueueItem[] }) {
  if (!items.length) return null;
  return (
    <ul className="divide-y rounded-xl border bg-card">
      {items.map((item) => (
        <li key={item.task_id} className="space-y-1 p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <DecisionBadge decision={item.decision} />
            <TaskStatusBadge status={item.status} />
            {item.position ? <span className={cn(chip, "border-slate-200")}>Number {item.position} in the queue</span> : null}
          </div>
          <Link href={`/tasks/${item.task_id}`} className="block font-medium break-words hover:underline">
            {item.title}
          </Link>
          {item.decision_note ? <p className="text-xs text-muted-foreground">Note: {item.decision_note}</p> : null}
        </li>
      ))}
    </ul>
  );
}
