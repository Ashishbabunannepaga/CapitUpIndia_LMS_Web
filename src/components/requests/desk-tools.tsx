"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Download, Lightbulb, Loader2, Printer, Send } from "lucide-react";
import { renderSVG } from "uqr";

import { saveDeskAction, sendIdeaAction } from "@/app/(app)/requests/actions";
import { Button } from "@/components/ui/button";
import { DictateButton } from "@/components/ui/dictate";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { REQUEST_URGENCIES, REQUEST_URGENCY_LABELS } from "@/lib/requests";
import { safeAction } from "@/lib/safe-action";

/** The QR code that opens the request form, to print or share. */
export function DeskQr({ url, ownerName }: { url: string; ownerName: string }) {
  // Generated locally from the app's own address; no user HTML.
  const svg = useMemo(() => renderSVG(url, { border: 2 }), [url]);
  const download = () => {
    const blob = new Blob([svg], { type: "image/svg+xml" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "requests-desk-qr.svg";
    a.click();
    URL.revokeObjectURL(a.href);
  };
  return (
    <div className="space-y-3 print:space-y-6 print:text-center">
      <p className="hidden text-2xl font-semibold print:block">Need something from {ownerName}? Scan to ask.</p>
      <div
        role="img"
        aria-label={`QR code that opens ${url}`}
        className="mx-auto w-48 rounded-lg bg-white p-2 print:w-80 [&_svg]:h-auto [&_svg]:w-full"
        dangerouslySetInnerHTML={{ __html: svg }}
      />
      <p className="text-center text-xs break-all text-muted-foreground">{url}</p>
      <div className="flex justify-center gap-2 print:hidden">
        <Button size="sm" variant="outline" onClick={() => window.print()}>
          <Printer /> Print
        </Button>
        <Button size="sm" variant="outline" onClick={download}>
          <Download /> Download
        </Button>
      </div>
    </div>
  );
}

/** The approver speaks (or types) an idea and sends it straight into the queue. */
export function IdeaBox({ ownerName }: { ownerName: string }) {
  const router = useRouter();
  const text = useRef<HTMLTextAreaElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [sent, setSent] = useState(false);
  const [pending, start] = useTransition();

  function submit(formData: FormData) {
    setError(null);
    setSent(false);
    start(async () => {
      const r = await safeAction(() => sendIdeaAction(formData));
      if (!r.ok) setError(r.error);
      else {
        setSent(true);
        if (text.current) text.current.value = "";
        router.refresh();
      }
    });
  }

  return (
    <form action={submit} className="space-y-3">
      <div className="space-y-2">
        <Label htmlFor="idea-text">
          <Lightbulb className="size-4" /> An idea or request for {ownerName}
        </Label>
        <Textarea ref={text} id="idea-text" name="idea" rows={4} maxLength={5000} placeholder="Tap Dictate and speak. Check the words, then send." />
        <DictateButton target={text} />
      </div>
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <NativeSelect name="urgency" defaultValue="whenever" className="sm:w-64" aria-label="How urgent">
          {REQUEST_URGENCIES.map((u) => (
            <option key={u} value={u}>
              {REQUEST_URGENCY_LABELS[u]}
            </option>
          ))}
        </NativeSelect>
        <Button type="submit" disabled={pending}>
          {pending ? <Loader2 className="animate-spin" /> : <Send />} Send to {ownerName}
        </Button>
      </div>
      {sent ? (
        <p className="flex items-center gap-1.5 text-sm text-emerald-700" role="status">
          <CheckCircle2 className="size-4" /> Sent. It&rsquo;s in the queue, already approved.
        </p>
      ) : null}
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

/** Admins pick who works the requests and who approves them. */
export function DeskSetup({
  people,
  ownerId,
  approverId,
}: {
  people: { id: string; full_name: string; role: string }[];
  ownerId: string | null;
  approverId: string | null;
}) {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [pending, start] = useTransition();

  function submit(formData: FormData) {
    setError(null);
    setSaved(false);
    start(async () => {
      const r = await safeAction(() => saveDeskAction(formData));
      if (!r.ok) setError(r.error);
      else {
        setSaved(true);
        router.refresh();
      }
    });
  }

  return (
    <form action={submit} className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
      <div className="space-y-2">
        <Label htmlFor="desk-owner">Works the requests</Label>
        <NativeSelect id="desk-owner" name="owner_id" defaultValue={ownerId ?? ""} required>
          <option value="" disabled>
            Pick someone
          </option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.full_name}
            </option>
          ))}
        </NativeSelect>
      </div>
      <div className="space-y-2">
        <Label htmlFor="desk-approver">Approves and sets the order</Label>
        <NativeSelect id="desk-approver" name="approver_id" defaultValue={approverId ?? ""}>
          <option value="">No approver (approved as they come in)</option>
          {people.map((p) => (
            <option key={p.id} value={p.id}>
              {p.full_name}
            </option>
          ))}
        </NativeSelect>
      </div>
      <Button type="submit" disabled={pending}>
        {pending ? <Loader2 className="animate-spin" /> : null} Save
      </Button>
      {saved ? <p className="text-sm text-emerald-700 sm:col-span-3">Saved.</p> : null}
      {error ? (
        <p className="text-sm text-destructive sm:col-span-3" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
