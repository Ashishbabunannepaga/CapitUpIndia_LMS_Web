"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Loader2, Send } from "lucide-react";

import { submitRequestAction } from "@/app/(app)/requests/actions";
import { Button } from "@/components/ui/button";
import { DictateButton } from "@/components/ui/dictate";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import {
  REQUEST_CATEGORIES,
  REQUEST_CATEGORY_LABELS,
  REQUEST_IMPACT_LABELS,
  REQUEST_IMPACTS,
  REQUEST_URGENCIES,
  REQUEST_URGENCY_LABELS,
} from "@/lib/requests";
import { safeAction } from "@/lib/safe-action";
import { cn } from "@/lib/utils";

type Sent = { position?: number; decision?: string };

/** The request form the QR code opens (also on the desk). Big targets: it's mostly used on phones. */
export function RequestForm({
  ownerName,
  approverName,
  source,
  selfRequest = false,
}: {
  ownerName: string;
  approverName: string | null;
  source: "qr" | "app";
  /** The owner adding to their own queue. */
  selfRequest?: boolean;
}) {
  const router = useRouter();
  const form = useRef<HTMLFormElement>(null);
  const details = useRef<HTMLTextAreaElement>(null);
  const title = useRef<HTMLInputElement>(null);
  const [urgency, setUrgency] = useState<string>("");
  const [impact, setImpact] = useState<string>("");
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState<Sent | null>(null);
  const [pending, start] = useTransition();

  function submit(formData: FormData) {
    setError(null);
    formData.set("urgency", urgency);
    formData.set("impact", impact);
    formData.set("source", source);
    start(async () => {
      const r = await safeAction(() => submitRequestAction(formData));
      if (!r.ok) {
        setError(r.error);
        return;
      }
      setSent({ position: "position" in r ? r.position : undefined, decision: "decision" in r ? r.decision : undefined });
      form.current?.reset();
      setUrgency("");
      setImpact("");
      router.refresh();
    });
  }

  if (sent) {
    return (
      <div className="space-y-4 rounded-2xl border bg-card p-6 text-center shadow-card" role="status">
        <CheckCircle2 className="mx-auto size-10 text-emerald-600" />
        <div className="space-y-1">
          <p className="text-lg font-medium">Sent to {ownerName}</p>
          <p className="text-sm text-muted-foreground">
            {sent.position ? `It's number ${sent.position} in the queue right now. ` : ""}
            {sent.decision === "pending" && approverName ? `${approverName} approves it next. You'll get a bell once it's decided.` : "You'll get a bell when it moves."}
          </p>
        </div>
        <Button variant="outline" onClick={() => setSent(null)}>
          Send another request
        </Button>
      </div>
    );
  }

  return (
    <form ref={form} action={submit} className="space-y-6">
      <div className="space-y-2">
        <Label htmlFor="req-title">What do you need?</Label>
        <Input
          ref={title}
          id="req-title"
          name="title"
          required
          maxLength={200}
          placeholder="For example: Can't download the renewal report"
          className="h-11 text-base"
        />
        <DictateButton target={title} />
      </div>

      <div className="space-y-2">
        <Label htmlFor="req-details">Details (optional)</Label>
        <Textarea
          ref={details}
          id="req-details"
          name="description"
          maxLength={5000}
          rows={4}
          placeholder="What happened, which screen, which client. Tap Dictate to speak instead of typing."
        />
        <DictateButton target={details} />
      </div>

      <div className="space-y-2">
        <Label htmlFor="req-category">What kind of request?</Label>
        <NativeSelect id="req-category" name="category" defaultValue="bug">
          {REQUEST_CATEGORIES.filter((c) => c !== "idea").map((c) => (
            <option key={c} value={c}>
              {REQUEST_CATEGORY_LABELS[c]}
            </option>
          ))}
        </NativeSelect>
      </div>

      <ChoiceGroup
        legend="How urgent is it?"
        name="urgency"
        value={urgency}
        onChange={setUrgency}
        options={REQUEST_URGENCIES.map((u) => ({ value: u, label: REQUEST_URGENCY_LABELS[u] }))}
      />
      <ChoiceGroup
        legend="Who does it affect?"
        name="impact"
        value={impact}
        onChange={setImpact}
        options={REQUEST_IMPACTS.map((i) => ({ value: i, label: REQUEST_IMPACT_LABELS[i] }))}
      />

      <div className="space-y-2">
        <Label htmlFor="req-needed-by">Needed by (optional)</Label>
        <Input id="req-needed-by" name="needed_by" type="date" className="h-11 w-full sm:w-56" />
      </div>

      <p className="text-xs text-muted-foreground">
        {ownerName}
        {approverName ? ` and ${approverName}` : ""} see this request. {approverName ? `${approverName} sets the order the work is done in.` : ""}
      </p>

      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      <Button type="submit" size="lg" className="h-12 w-full text-base" disabled={pending || !urgency || !impact}>
        {pending ? <Loader2 className="animate-spin" /> : <Send />}
        {selfRequest ? "Add to the queue" : `Send to ${ownerName}`}
      </Button>
    </form>
  );
}

/** Radio buttons drawn as large tappable tiles. */
function ChoiceGroup({
  legend,
  name,
  value,
  onChange,
  options,
}: {
  legend: string;
  name: string;
  value: string;
  onChange: (v: string) => void;
  options: { value: string; label: string }[];
}) {
  return (
    <fieldset className="space-y-2">
      <legend className="mb-2 text-sm font-medium">{legend}</legend>
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map((o) => (
          <label
            key={o.value}
            className={cn(
              "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 text-sm transition-colors has-focus-visible:ring-[3px] has-focus-visible:ring-ring/50",
              value === o.value ? "border-primary bg-primary/5 font-medium" : "hover:bg-muted",
            )}
          >
            <input
              type="radio"
              name={`${name}-choice`}
              value={o.value}
              checked={value === o.value}
              onChange={() => onChange(o.value)}
              className="size-4 accent-current"
            />
            {o.label}
          </label>
        ))}
      </div>
    </fieldset>
  );
}
