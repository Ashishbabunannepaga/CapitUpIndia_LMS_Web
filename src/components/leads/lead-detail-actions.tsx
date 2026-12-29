"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Loader2, Send, Trash2, UserPlus, X } from "lucide-react";

import {
  addLeadContact,
  addLeadNote,
  assignLead,
  setLeadOwners,
  deleteLead,
  markNotesRead,
  resolveDuplicate,
} from "@/app/(app)/leads/actions";
import { Button } from "@/components/ui/button";
import { DictateButton } from "@/components/ui/dictate";
import { Input } from "@/components/ui/input";
import { MobileInput } from "@/components/ui/mobile-input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { safeAction } from "@/lib/safe-action";
import { HoldToConfirmButton } from "@/components/motion/hold-to-confirm";

function Feedback({ result }: { result: { ok: boolean; text: string } | null }) {
  if (!result) return null;
  return (
    <p role="status" className={result.ok ? "text-xs text-success" : "text-xs text-destructive"}>
      {result.text}
    </p>
  );
}

export function AssignAgentSelect({
  leadId,
  agentId,
  agents,
  label = "Assigned agent",
}: {
  leadId: number;
  agentId: string | null;
  agents: { id: string; full_name: string }[];
  label?: string;
}) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-1">
      <NativeSelect
        size="sm"
        aria-label={label}
        defaultValue={agentId ?? ""}
        disabled={pending}
        onChange={(event) => {
          const value = event.target.value || null;
          setError(null);
          startTransition(async () => {
            const result = await safeAction(() => assignLead(leadId, value));
            if (!result.ok) setError(result.error);
          });
        }}
      >
        <option value="">Unassigned</option>
        {agents.map((agent) => (
          <option key={agent.id} value={agent.id}>
            {agent.full_name}
          </option>
        ))}
      </NativeSelect>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

/**
 * Every owner of a lead (equal co-owners), each removable, plus a picker to
 * add one. Admins only. Removing everyone leaves the lead unassigned.
 */
export function LeadOwnersEditor({
  leadId,
  ownerIds,
  team,
}: {
  leadId: number;
  ownerIds: string[];
  team: { id: string; full_name: string; is_active: boolean }[];
}) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const names = new Map(team.map((m) => [m.id, m.full_name]));
  const addable = team.filter((m) => m.is_active && !ownerIds.includes(m.id));

  const save = (next: string[]) => {
    setError(null);
    startTransition(async () => {
      const result = await safeAction(() => setLeadOwners(leadId, next));
      if (!result.ok) setError(result.error);
    });
  };

  return (
    <div className="space-y-1.5">
      {ownerIds.length === 0 ? (
        <p className="text-sm text-warning">Unassigned</p>
      ) : (
        <ul className="flex flex-wrap gap-1.5" aria-label="Owners">
          {ownerIds.map((id) => (
            <li key={id} className="inline-flex items-center gap-1 rounded-full border bg-muted/50 py-0.5 pr-1 pl-2.5 text-sm">
              {names.get(id) ?? "A former user"}
              <button
                type="button"
                disabled={pending}
                onClick={() => save(ownerIds.filter((o) => o !== id))}
                aria-label={`Remove ${names.get(id) ?? "this owner"}`}
                className="rounded-full p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {addable.length > 0 ? (
        <NativeSelect
          size="sm"
          aria-label="Add an owner"
          value=""
          disabled={pending}
          onChange={(event) => {
            if (event.target.value) save([...ownerIds, event.target.value]);
          }}
        >
          <option value="">{ownerIds.length ? "Add a co-owner…" : "Assign to…"}</option>
          {addable.map((m) => (
            <option key={m.id} value={m.id}>
              {m.full_name}
            </option>
          ))}
        </NativeSelect>
      ) : null}
      {pending ? <Loader2 className="size-4 animate-spin text-muted-foreground" /> : null}
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

export function AddNoteForm({ leadId }: { leadId: number }) {
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const noteRef = useRef<HTMLTextAreaElement>(null);

  return (
    <form
      ref={formRef}
      className="space-y-2"
      onSubmit={(event) => {
        // Not a form action: React would clear the fields even when saving fails.
        event.preventDefault();
        const formData = new FormData(event.currentTarget);
        const content = String(formData.get("content") ?? "");
        setResult(null);
        startTransition(async () => {
          const res = await safeAction(() => addLeadNote(leadId, content));
          if (res.ok) formRef.current?.reset();
          else setResult({ ok: false, text: res.error });
        });
      }}
    >
      <Label htmlFor="note-content" className="sr-only">
        Add a note
      </Label>
      <Textarea
        ref={noteRef}
        id="note-content"
        name="content"
        rows={3}
        maxLength={5000}
        required
        placeholder="Call notes, visit feedback or quote details. Tap Dictate to speak instead of typing."
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) formRef.current?.requestSubmit();
        }}
      />
      <div className="flex items-center justify-between gap-2">
        <DictateButton target={noteRef} />
        <Feedback result={result} />
        <Button type="submit" size="sm" disabled={pending} className="ml-auto">
          {pending ? <Loader2 className="animate-spin" /> : <Send />}
          Add note
        </Button>
      </div>
    </form>
  );
}

export function AddContactForm({ leadId }: { leadId: number }) {
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [open, setOpen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);

  if (!open) {
    return (
      <div className="space-y-2">
        <Button type="button" variant="outline" size="sm" onClick={() => setOpen(true)}>
          <UserPlus />
          Add contact
        </Button>
        <Feedback result={result} />
      </div>
    );
  }

  return (
    <form
      ref={formRef}
      className="space-y-3 rounded-lg border bg-muted/30 p-3"
      onSubmit={(event) => {
        // Not a form action: React would clear the fields even when saving fails.
        event.preventDefault();
        const formData = new FormData(event.currentTarget);
        setResult(null);
        startTransition(async () => {
          const res = await safeAction(() => addLeadContact(leadId, formData));
          if (res.ok) {
            formRef.current?.reset();
            setOpen(false);
            setResult({ ok: true, text: res.message ?? "Contact saved." });
          } else {
            setResult({ ok: false, text: res.error });
          }
        });
      }}
    >
      <p className="text-xs text-muted-foreground">
        Fills the primary POC if empty, then the secondary POC; otherwise the contact is added to the lead&apos;s notes.
        Existing contacts are never overwritten.
      </p>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="contact-name">Name</Label>
          <Input id="contact-name" name="name" maxLength={120} autoFocus />
        </div>
        <div className="space-y-1">
          <Label htmlFor="contact-designation">Designation</Label>
          <Input id="contact-designation" name="designation" maxLength={120} placeholder="poc" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="contact-phone">Phone</Label>
          <MobileInput id="contact-phone" name="phone" />
        </div>
        <div className="space-y-1">
          <Label htmlFor="contact-email">Email</Label>
          <Input id="contact-email" name="email" type="email" maxLength={200} />
        </div>
      </div>
      <div className="flex items-center justify-end gap-2">
        <Feedback result={result} />
        <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={pending}>
          {pending ? <Loader2 className="animate-spin" /> : null}
          Save contact
        </Button>
      </div>
    </form>
  );
}

export function ResolveDuplicateButton({ leadId }: { leadId: number }) {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-1">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            const result = await safeAction(() => resolveDuplicate(leadId));
            if (!result.ok) setError(result.error);
          })
        }
      >
        {pending ? <Loader2 className="animate-spin" /> : <CheckCircle2 />}
        Mark as resolved
      </Button>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </div>
  );
}

export function DeleteLeadButton({ leadId, clientName, redirectTo }: { leadId: number; clientName: string; redirectTo?: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  // Press and hold to delete: a slip of the mouse can't bin a lead.
  return (
    <HoldToConfirmButton
      size="sm"
      variant="ghost"
      className="text-destructive hover:bg-red-50 hover:text-destructive"
      disabled={pending}
      hint="Hold to delete"
      confirmText={`Delete ${clientName}? It moves to the bin with its notes and reminders, and an admin can restore it from Admin > Deleted & exports for 90 days.`}
      onConfirm={() => {
        startTransition(async () => {
          const result = await safeAction(() => deleteLead(leadId));
          if (!result.ok) window.alert(result.error);
          else if (redirectTo) router.push(redirectTo);
        });
      }}
    >
      {pending ? <Loader2 className="animate-spin" /> : <Trash2 />}
      Delete
    </HoldToConfirmButton>
  );
}

/** Marks this lead's notes as read once the page has been shown. */
export function MarkNotesReadOnView({ leadId, unread }: { leadId: number; unread: number }) {
  useEffect(() => {
    if (unread > 0) void markNotesRead(leadId);
  }, [leadId, unread]);
  return null;
}
