"use client";

import { useEffect, useRef, useState, useSyncExternalStore, useTransition } from "react";
import { useRouter } from "next/navigation";
import { BellRing, CircleStop, Loader2, Radio, Send, Sparkles, Trash2, X } from "lucide-react";

import {
  deleteWorkTaskAction,
  markTaskReadAction,
  nudgeWorkTaskAction,
  postTaskMessageAction,
  postVoiceNoteAction,
  setWorkTaskStatusAction,
  summarizeTaskAction,
} from "@/app/(app)/tasks/actions";
import { VoiceMark } from "@/components/work-tasks/task-badges";
import { Button } from "@/components/ui/button";
import { DictateButton } from "@/components/ui/dictate";
import { Textarea } from "@/components/ui/textarea";
import { formatNoteTimestamp } from "@/lib/dates";
import { safeAction } from "@/lib/safe-action";
import { cn } from "@/lib/utils";
import { TASK_STATUS_LABELS, TASK_STATUSES, type TaskStatus } from "@/lib/work-tasks";

export type ThreadMessage = {
  id: number;
  task_id: number;
  author_id: string | null;
  author_name: string;
  kind: "message" | "system";
  via: "text" | "voice";
  body: string;
  audio_key?: string | null;
  audio_ms?: number | null;
  created_at: string;
};

function clock(ms: number) {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function initials(name: string) {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase())
    .join("");
}

/**
 * The conversation: messages as bubbles, oldest first, so it reads like a
 * chat. The activity log (assigned, status moves, reminders, edits) is
 * hidden behind a "History" link and shows as quiet lines when opened.
 */
export function MessageList({
  messages,
  currentUserId,
  compact = false,
}: {
  messages: ThreadMessage[];
  currentUserId: string;
  compact?: boolean;
}) {
  const [history, setHistory] = useState(false);
  const systemCount = messages.filter((m) => m.kind === "system").length;
  const shown = history ? messages : messages.filter((m) => m.kind !== "system");
  const toggle =
    systemCount > 0 ? (
      <button
        type="button"
        onClick={() => setHistory((v) => !v)}
        aria-expanded={history}
        className="text-xs font-medium text-muted-foreground underline-offset-2 hover:text-primary hover:underline"
      >
        {history ? "Hide history" : `History (${systemCount})`}
      </button>
    ) : null;
  if (!shown.length)
    return (
      <div className="space-y-2 py-4 text-center">
        <p className="text-sm text-muted-foreground">No messages yet. Ask a question or post an update.</p>
        {toggle}
      </div>
    );
  return (
    <div className="space-y-3">
      {toggle ? <div className="flex justify-end">{toggle}</div> : null}
      <ol className={cn("space-y-3", compact && "space-y-2")}>
        {shown.map((m) =>
          m.kind === "system" ? (
            <li key={m.id} className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              <span className="max-w-[80%] text-center">
                {m.body} · {formatNoteTimestamp(m.created_at)}
              </span>
              <span className="h-px flex-1 bg-border" />
            </li>
          ) : (
            <li key={m.id} className={cn("flex gap-2.5", m.author_id === currentUserId && "flex-row-reverse")}>
              {!compact ? (
                <span
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-brand-100 text-xs font-medium text-brand-800"
                  aria-hidden
                >
                  {initials(m.author_name)}
                </span>
              ) : null}
              <div
                className={cn(
                  "max-w-[85%] rounded-2xl px-3.5 py-2 text-sm",
                  m.author_id === currentUserId ? "rounded-tr-sm bg-primary text-primary-foreground" : "rounded-tl-sm bg-muted",
                )}
              >
                <p
                  className={cn(
                    "mb-0.5 flex items-center gap-2 text-[11px]",
                    m.author_id === currentUserId ? "text-primary-foreground/75" : "text-muted-foreground",
                  )}
                >
                  <span className="font-medium">{m.author_id === currentUserId ? "You" : m.author_name}</span>
                  <span>{formatNoteTimestamp(m.created_at)}</span>
                  {m.via === "voice" ? <VoiceMark recorded={Boolean(m.audio_key)} /> : null}
                </p>
                {m.audio_key ? (
                  <audio
                    controls
                    preload="none"
                    src={`/tasks/${m.task_id}/voice?m=${m.id}`}
                    className="my-1 h-9 w-64 max-w-full"
                    aria-label={`Voice note from ${m.author_name}${m.audio_ms ? `, ${clock(m.audio_ms)}` : ""}`}
                  />
                ) : null}
                {m.audio_key && /^Voice note \(\d+:\d{2}\)$/.test(m.body) ? null : (
                  <p className={cn("break-words whitespace-pre-wrap", m.audio_key && "text-[13px] opacity-90")}>{m.body}</p>
                )}
              </div>
            </li>
          ),
        )}
      </ol>
    </div>
  );
}

/** Reply box with dictation; a dictated reply is marked as voice in the thread. */
export function Composer({
  taskId,
  placeholder = "Reply, ask a question or post an update…",
  autoFocus = false,
}: {
  taskId: number;
  placeholder?: string;
  autoFocus?: boolean;
}) {
  const router = useRouter();
  const ref = useRef<HTMLTextAreaElement>(null);
  const [voice, setVoice] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function send() {
    const body = ref.current?.value.trim() ?? "";
    if (!body) return;
    setError(null);
    start(async () => {
      const result = await safeAction(() => postTaskMessageAction(taskId, body, voice ? "voice" : "text"));
      if (!result.ok) {
        setError(result.error);
        return;
      }
      if (ref.current) ref.current.value = "";
      setVoice(false);
      router.refresh();
    });
  }

  return (
    <div className="space-y-2">
      <Textarea
        ref={ref}
        rows={2}
        maxLength={4000}
        placeholder={placeholder}
        autoFocus={autoFocus}
        aria-label="Message"
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <div onClickCapture={() => setVoice(true)}>
            <DictateButton target={ref} />
          </div>
          <VoiceRecorder taskId={taskId} />
        </div>
        <div className="flex items-center gap-2">
          {error ? <span className="text-xs text-destructive">{error}</span> : null}
          <Button size="sm" onClick={send} disabled={pending}>
            {pending ? <Loader2 className="animate-spin" /> : <Send />}
            Send
          </Button>
        </div>
      </div>
    </div>
  );
}

/** Marks the thread read once it is on screen (not when a link merely prefetches the page). */
export function MarkRead({ taskId, latest }: { taskId: number; latest: number }) {
  useEffect(() => {
    void markTaskReadAction(taskId);
  }, [taskId, latest]);
  return null;
}

export function StatusButtons({
  taskId,
  status,
  canClose = true,
  closer = null,
}: {
  taskId: number;
  status: TaskStatus;
  /** False when only the admin who gave the task may close (or reopen) it. */
  canClose?: boolean;
  closer?: string | null;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [blockNote, setBlockNote] = useState<string | null>(null);

  function move(next: TaskStatus, note?: string) {
    setError(null);
    start(async () => {
      const result = await safeAction(() => setWorkTaskStatusAction(taskId, next, note));
      if (!result.ok) setError(result.error);
      else {
        setBlockNote(null);
        router.refresh();
      }
    });
  }

  const who = closer || "the admin who gave it";
  if (!canClose && status === "done") {
    return <p className="text-sm text-muted-foreground">Closed. Only {who} can reopen it.</p>;
  }
  const choices = canClose ? TASK_STATUSES : TASK_STATUSES.filter((s) => s !== "done");

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label="Status">
        {choices.map((s) => (
          <Button
            key={s}
            size="sm"
            variant={s === status ? "default" : "outline"}
            disabled={pending || s === status}
            onClick={() => (s === "blocked" ? setBlockNote("") : move(s))}
          >
            {TASK_STATUS_LABELS[s]}
          </Button>
        ))}
      </div>
      {blockNote !== null ? (
        <div className="space-y-2 rounded-md border border-red-200 bg-red-50/50 p-2">
          <Textarea
            rows={2}
            value={blockNote}
            onChange={(e) => setBlockNote(e.target.value)}
            placeholder="What is it blocked on? (goes into the thread)"
            maxLength={4000}
          />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setBlockNote(null)}>
              Cancel
            </Button>
            <Button size="sm" variant="destructive" disabled={pending} onClick={() => move("blocked", blockNote)}>
              Mark blocked
            </Button>
          </div>
        </div>
      ) : null}
      {!canClose ? (
        <p className="text-xs text-muted-foreground">
          Only {who} can close this task. Say in the chat when it&apos;s finished.
        </p>
      ) : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

/** "Need update": asks the assignee for an update in the bell and on WhatsApp; their reply comes back into this chat. */
export function NudgeButton({ taskId, name }: { taskId: number; name: string }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [open, setOpen] = useState(false);
  const [ask, setAsk] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const first = name.split(" ")[0];
  const send = () =>
    start(async () => {
      const r = await safeAction(() => nudgeWorkTaskAction(taskId, ask));
      setNote(r.ok ? `Asked ${first} for an update. Their reply comes back here.` : r.error);
      if (r.ok) {
        setOpen(false);
        setAsk("");
        router.refresh();
      }
    });
  if (!open)
    return (
      <div className="space-y-1">
        <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
          <BellRing /> Need update
        </Button>
        {note ? <p className="text-xs text-muted-foreground">{note}</p> : null}
      </div>
    );
  return (
    <div className="w-full space-y-2 rounded-md border p-2">
      <label htmlFor={`need-update-${taskId}`} className="text-xs font-medium">
        Ask {first} for an update (goes to their WhatsApp too)
      </label>
      <Textarea
        id={`need-update-${taskId}`}
        rows={2}
        maxLength={500}
        value={ask}
        placeholder="Optional: what do you need to know?"
        onChange={(e) => setAsk(e.target.value)}
      />
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={pending} onClick={() => setOpen(false)}>
          Cancel
        </Button>
        <Button size="sm" disabled={pending} onClick={send}>
          {pending ? <Loader2 className="animate-spin" /> : <Send />} Send
        </Button>
      </div>
      {note ? <p className="text-xs text-destructive">{note}</p> : null}
    </div>
  );
}

export function DeleteTaskButton({ taskId }: { taskId: number }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [confirm, setConfirm] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!confirm)
    return (
      <Button size="sm" variant="ghost" className="text-destructive" onClick={() => setConfirm(true)}>
        <Trash2 /> Delete
      </Button>
    );
  return (
    <span className="flex items-center gap-2 text-xs">
      Delete with its thread?
      <Button
        size="sm"
        variant="destructive"
        disabled={pending}
        onClick={() =>
          start(async () => {
            const r = await safeAction(() => deleteWorkTaskAction(taskId));
            if (!r.ok) setError(r.error);
            else router.push("/tasks");
          })
        }
      >
        Delete
      </Button>
      <Button size="sm" variant="ghost" onClick={() => setConfirm(false)}>
        Keep
      </Button>
      {error ? <span className="text-destructive">{error}</span> : null}
    </span>
  );
}

export function SummaryButton({ taskId }: { taskId: number }) {
  const [pending, start] = useTransition();
  const [result, setResult] = useState<{ text: string; note?: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <Button
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={() =>
          start(async () => {
            setError(null);
            const r = await safeAction(() => summarizeTaskAction(taskId));
            if (!r.ok) setError(r.error);
            else
              setResult({
                text: r.text,
                note: r.source === "rules" ? "Summary by rules (AI not used)." : undefined,
              });
          })
        }
      >
        {pending ? <Loader2 className="animate-spin" /> : <Sparkles />}
        Catch me up
      </Button>
      {result ? (
        <div className="rounded-md border border-gold-200 bg-gold-50 p-3 text-sm whitespace-pre-wrap text-gold-900">
          {result.text}
          {result.note ? <p className="mt-1 text-[11px] text-muted-foreground">{result.note}</p> : null}
        </div>
      ) : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

const noSubscribe = () => () => {};
const canRecord = () => typeof window.MediaRecorder !== "undefined" && !!navigator.mediaDevices?.getUserMedia;

const RECORDER_TYPES = ["audio/webm;codecs=opus", "audio/ogg;codecs=opus", "audio/mp4", "audio/webm"];
const MAX_RECORDING_MS = 180_000;

/**
 * Records a voice note in the browser and posts it to the thread. The server
 * keeps the audio and adds an OpenAI transcript as the message text.
 */
export function VoiceRecorder({ taskId }: { taskId: number }) {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "recording" | "sending">("idle");
  const [elapsed, setElapsed] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const started = useRef(0);
  const cancelled = useRef(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(
    () => () => {
      if (timer.current) clearInterval(timer.current);
      recorder.current?.stream.getTracks().forEach((t) => t.stop());
    },
    [],
  );

  // False on the server and in the first browser render, so both agree (no hydration mismatch).
  const supported = useSyncExternalStore(noSubscribe, canRecord, () => false);

  async function begin() {
    setMessage(null);
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      setMessage("The microphone is blocked. Allow it for this site in the browser's settings.");
      return;
    }
    const mimeType = RECORDER_TYPES.find((t) => MediaRecorder.isTypeSupported(t));
    const rec = new MediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: 32_000,
    });
    chunks.current = [];
    cancelled.current = false;
    rec.ondataavailable = (e) => {
      if (e.data.size) chunks.current.push(e.data);
    };
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      if (timer.current) clearInterval(timer.current);
      const duration = Date.now() - started.current;
      if (cancelled.current || !chunks.current.length) {
        setState("idle");
        return;
      }
      void send(
        new Blob(chunks.current, {
          type: rec.mimeType || mimeType || "audio/webm",
        }),
        duration,
      );
    };
    recorder.current = rec;
    // eslint-disable-next-line react-hooks/purity -- runs in a click handler, not during render
    started.current = Date.now();
    setElapsed(0);
    rec.start(1000);
    setState("recording");
    timer.current = setInterval(() => {
      const ms = Date.now() - started.current;
      setElapsed(ms);
      if (ms >= MAX_RECORDING_MS && rec.state !== "inactive") rec.stop();
    }, 250);
  }

  function stop(cancel = false) {
    cancelled.current = cancel;
    if (recorder.current && recorder.current.state !== "inactive") recorder.current.stop();
  }

  async function send(blob: Blob, durationMs: number) {
    setState("sending");
    const form = new FormData();
    form.append("audio", new File([blob], "voice", { type: blob.type }));
    form.append("duration_ms", String(Math.round(durationMs)));
    const result = await safeAction(() => postVoiceNoteAction(taskId, form));
    setState("idle");
    if (!result.ok) {
      setMessage(result.error);
      return;
    }
    if ("notice" in result && result.notice) setMessage(`Sent without a transcript: ${result.notice}`);
    router.refresh();
  }

  if (!supported) return null;
  return (
    <div className="flex items-center gap-1.5">
      {state === "recording" ? (
        <>
          <Button type="button" size="sm" variant="destructive" onClick={() => stop()} aria-label="Stop and send voice note">
            <CircleStop /> <span className="tabular-nums">{clock(elapsed)}</span> Send
          </Button>
          <Button type="button" size="icon" variant="ghost" className="size-8" onClick={() => stop(true)} aria-label="Cancel recording">
            <X />
          </Button>
        </>
      ) : (
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void begin()}
          disabled={state === "sending"}
          title="Record a voice note (up to 3 minutes)"
        >
          {state === "sending" ? <Loader2 className="animate-spin" /> : <Radio />}
          {state === "sending" ? "Sending…" : "Voice note"}
        </Button>
      )}
      {message ? <span className="max-w-56 text-xs text-muted-foreground">{message}</span> : null}
    </div>
  );
}
