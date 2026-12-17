"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import { AlertTriangle, Camera, FileText, FileUp, ImageUp, Info, Loader2, Mic, MicOff, PenLine, ScanLine, ScanText, Sparkles, X } from "lucide-react";

import type { ExtractedLead } from "@/lib/ai/lead-cleanup";
import { extractLeadFromText, scanVisitingCard, type ExtractionResult } from "@/app/(app)/intake/actions";
import { LeadForm } from "@/components/leads/lead-form";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cardFormData, prepareCardImages } from "@/lib/card-image";
import { isPolicyFileType, readPolicyDocument, type IntakeStage } from "@/lib/policy-intake-client";
import { cn } from "@/lib/utils";
import { PillGlide } from "@/components/motion/pill-glide";

export type IntakeMode = "ai" | "manual";

type Props = {
  agents: { id: string; full_name: string }[];
  /** Groups of sister companies to pick from on the form. */
  groups?: { id: number; name: string; companies: number }[];
  /** Starts the form inside this group (/leads/new?group=ID, "Add a sister company"). */
  groupId?: number | null;
  currentUserId: string;
  isAdmin: boolean;
  aiConfigured: boolean;
  /** Which tab opens first: AI intake (default) or the plain form. */
  initialMode?: IntakeMode;
  /** A lead draft made on WhatsApp, opened ready to review. */
  fromWhatsApp?: { lead: ExtractedLead; dropped: string[] };
  /** In the quick-capture window, Cancel closes it instead of going to Leads. */
  onCancel?: () => void;
};

/** "AI intake" | "Add manually": one page for adding a lead either way. */
function ModeSwitch({ mode, onChange }: { mode: IntakeMode; onChange: (mode: IntakeMode) => void }) {
  const tabs: { mode: IntakeMode; label: string; icon: typeof Sparkles }[] = [
    { mode: "ai", label: "AI intake", icon: Sparkles },
    { mode: "manual", label: "Add manually", icon: PenLine },
  ];
  return (
    <div role="tablist" aria-label="How to add the lead" className="inline-flex items-center gap-1 rounded-lg border bg-card p-1">
      <PillGlide className="bg-accent" />
      {tabs.map((tab) => (
        <button
          key={tab.mode}
          type="button"
          role="tab"
          aria-selected={mode === tab.mode}
          onClick={() => onChange(tab.mode)}
          className={cn(
            "flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground",
            mode === tab.mode && "bg-accent text-accent-foreground",
          )}
        >
          <tab.icon className="size-4" />
          {tab.label}
        </button>
      ))}
    </div>
  );
}

type Extracted = Extract<ExtractionResult, { ok: true }> & {
  previewUrl?: string;
  from: "text" | "card" | "whatsapp" | "policy";
  /** Policy document only: the form's policy fields, what it didn't show, and decisions to check. */
  extra?: Record<string, string>;
  missing?: { field: string; label: string }[];
  notices?: string[];
  fileName?: string;
};

const NOT_IN_DOCUMENT = "Not found in the policy. Fill it in if you know it.";

// ---------------------------------------------------------------------------
// Speech input (Web Speech API, where the browser has it)
// ---------------------------------------------------------------------------

type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start(): void;
  stop(): void;
  onresult: ((event: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
};

function getRecognition(): (new () => Recognition) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function useDictation(onText: (text: string) => void) {
  const [listening, setListening] = useState(false);
  const [supported, setSupported] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const recognition = useRef<Recognition | null>(null);
  const onTextRef = useRef(onText);

  useEffect(() => {
    onTextRef.current = onText;
  });

  useEffect(() => {
    // Feature detection has to wait for the browser.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSupported(getRecognition() !== null);
    return () => recognition.current?.stop();
  }, []);

  function toggle() {
    if (listening) {
      recognition.current?.stop();
      return;
    }
    const Ctor = getRecognition();
    if (!Ctor) return;
    const r = new Ctor();
    r.lang = "en-IN";
    r.continuous = true;
    r.interimResults = false;
    r.onresult = (event) => {
      let text = "";
      for (let i = event.resultIndex; i < event.results.length; i++) {
        if (event.results[i].isFinal) text += event.results[i][0].transcript;
      }
      if (text.trim()) onTextRef.current(text.trim());
    };
    r.onerror = (event) => {
      setError(event.error === "not-allowed" ? "Allow microphone access to dictate." : "Dictation stopped.");
    };
    r.onend = () => setListening(false);
    recognition.current = r;
    setError(null);
    r.start();
    setListening(true);
  }

  return { supported, listening, toggle, error };
}

// ---------------------------------------------------------------------------
// Camera capture (photos are shrunk before upload by prepareCardImages)
// ---------------------------------------------------------------------------

function WebcamCapture({ onCapture, onClose }: { onCapture: (blob: Blob) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let stream: MediaStream | null = null;
    navigator.mediaDevices
      ?.getUserMedia({ video: { facingMode: "environment", width: { ideal: 1920 } } })
      .then((s) => {
        stream = s;
        if (video.current) video.current.srcObject = s;
      })
      .catch(() => setError("Camera not available. Allow camera access or upload a photo instead."));
    return () => stream?.getTracks().forEach((t) => t.stop());
  }, []);

  function capture() {
    const v = video.current;
    if (!v || !v.videoWidth) return;
    const canvas = document.createElement("canvas");
    canvas.width = v.videoWidth;
    canvas.height = v.videoHeight;
    canvas.getContext("2d")!.drawImage(v, 0, 0);
    canvas.toBlob((blob) => blob && onCapture(blob), "image/jpeg", 0.9);
  }

  return (
    <div className="space-y-2 rounded-lg border bg-black/90 p-2">
      {error ? (
        <p className="p-4 text-sm text-white">{error}</p>
      ) : (
        <video ref={video} autoPlay playsInline muted className="aspect-video w-full rounded bg-black object-contain" />
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" className="text-white hover:bg-white/10 hover:text-white" onClick={onClose}>
          Cancel
        </Button>
        {!error ? (
          <Button type="button" size="sm" onClick={capture}>
            <Camera />
            Capture
          </Button>
        ) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

export function IntakeWorkspace({
  agents,
  groups = [],
  groupId = null,
  currentUserId,
  isAdmin,
  aiConfigured,
  initialMode = "ai",
  fromWhatsApp,
  onCancel,
}: Props) {
  const groupPrefill = groupId ? { company_group_id: String(groupId) } : undefined;
  const [mode, setMode] = useState<IntakeMode>(initialMode);
  const [notes, setNotes] = useState("");
  const [result, setResult] = useState<Extracted | null>(
    fromWhatsApp ? { ok: true, lead: fromWhatsApp.lead, dropped: fromWhatsApp.dropped, source: "ai", from: "whatsapp" } : null,
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"text" | "card" | "policy" | null>(null);
  const [policyStage, setPolicyStage] = useState<IntakeStage>("compressing");
  const [policyDragging, setPolicyDragging] = useState(false);
  const [, startTransition] = useTransition();
  const [dragging, setDragging] = useState(false);
  const [webcam, setWebcam] = useState(false);
  const [version, setVersion] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  const policyInput = useRef<HTMLInputElement>(null);
  const formAnchor = useRef<HTMLDivElement>(null);

  const dictation = useDictation((text) => setNotes((current) => (current ? `${current} ${text}` : text)));

  useEffect(() => () => {
    if (result?.previewUrl) URL.revokeObjectURL(result.previewUrl);
  }, [result?.previewUrl]);

  function show(next: Extracted) {
    setResult(next);
    setVersion((v) => v + 1);
    requestAnimationFrame(() => formAnchor.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
  }

  function extractText() {
    setError(null);
    setBusy("text");
    startTransition(async () => {
      try {
        const res = await extractLeadFromText(notes);
        if (res.ok) show({ ...res, from: "text" });
        else setError(res.error);
      } catch {
        setError("Extraction failed. Try again.");
      } finally {
        setBusy(null);
      }
    });
  }

  function scan(file: Blob) {
    setError(null);
    setWebcam(false);
    if (!file.type.startsWith("image/")) {
      setError("Use a photo of the card (JPEG, PNG or WebP).");
      return;
    }
    setBusy("card");
    startTransition(async () => {
      try {
        const images = await prepareCardImages(file);
        const res = await scanVisitingCard(cardFormData(images));
        if (res.ok) show({ ...res, from: "card", previewUrl: URL.createObjectURL(images.preview) });
        else setError(res.error);
      } catch {
        setError("Could not read that image. Try a clearer JPEG or PNG photo.");
      } finally {
        setBusy(null);
      }
    });
  }

  function readPolicy(file: File) {
    setError(null);
    if (!isPolicyFileType(file)) {
      setError("Use a PDF or a JPEG, PNG or WebP photo of the policy.");
      return;
    }
    setBusy("policy");
    setPolicyStage("compressing");
    startTransition(async () => {
      try {
        const res = await readPolicyDocument(file, setPolicyStage);
        if (res.ok) {
          show({
            ok: true,
            lead: res.lead,
            dropped: res.dropped,
            source: "ai",
            from: "policy",
            extra: res.extra,
            missing: res.missing,
            notices: res.notices,
            fileName: res.fileName,
          });
        } else setError(res.error);
      } catch {
        setError("The policy could not be read. Try again, or add the lead manually.");
      } finally {
        setBusy(null);
      }
    });
  }

  const flags = result?.missing ? Object.fromEntries(result.missing.map((m) => [m.field, NOT_IN_DOCUMENT])) : undefined;

  const prefill = result
    ? {
        ...Object.fromEntries(Object.entries(result.lead).map(([k, v]) => [k, String(v)])),
        ...result.extra,
        // A scanned card is the lead's source; notes could be anything, so the agent picks.
        ...(result.from === "card" ? { lead_source: "OCR/Card" } : result.from === "whatsapp" ? { lead_source: "WhatsApp" } : {}),
      }
    : undefined;

  if (mode === "manual") {
    return (
      <div className="space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <ModeSwitch mode={mode} onChange={setMode} />
          <p className="text-sm text-muted-foreground">Fill in the details yourself. Existing companies are flagged as you type.</p>
        </div>
        <LeadForm mode="create" agents={agents} groups={groups} prefill={groupPrefill} currentUserId={currentUserId} isAdmin={isAdmin} onCancel={onCancel} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ModeSwitch mode={mode} onChange={setMode} />
        <p className="text-sm text-muted-foreground">
          Paste notes, dictate, scan a card or upload a policy. Prefer typing it in?{" "}
          <button type="button" className="font-medium text-primary hover:underline" onClick={() => setMode("manual")}>
            Add manually
          </button>
        </p>
      </div>
      {!aiConfigured ? (
        <p className="flex items-start gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <Info className="mt-0.5 size-4 shrink-0" />
          AI is not configured on this server yet, so notes use basic extraction and card and policy reading are unavailable.
        </p>
      ) : null}

      <div className="grid gap-6 md:grid-cols-2 xl:grid-cols-3">
        <section className="flex flex-col rounded-2xl border bg-card p-5 shadow-card">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h2 className="font-semibold">Notes or dictation</h2>
              <p className="text-sm text-muted-foreground">Paste a WhatsApp message, call notes or meeting summary.</p>
            </div>
            {dictation.supported ? (
              <Button
                type="button"
                variant={dictation.listening ? "destructive" : "outline"}
                size="sm"
                onClick={dictation.toggle}
                aria-pressed={dictation.listening}
              >
                {dictation.listening ? <MicOff /> : <Mic />}
                {dictation.listening ? "Stop" : "Dictate"}
              </Button>
            ) : null}
          </div>
          <Textarea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={8}
            maxLength={8000}
            className="min-h-44 flex-1"
            placeholder="e.g. Met Rajesh (Director) from Renee Systems today, 9845012345, rajesh@renee.in. Group health renewal due 15 Nov, 120 employees, currently with Star Health. Wants a quote by Friday."
          />
          {dictation.listening ? <p className="mt-2 text-xs text-urgent">Listening… speak naturally, then press Stop.</p> : null}
          {dictation.error ? <p className="mt-2 text-xs text-destructive">{dictation.error}</p> : null}
          <div className="mt-3 flex justify-end">
            <Button type="button" onClick={extractText} disabled={busy !== null || !notes.trim()}>
              {busy === "text" ? <Loader2 className="animate-spin" /> : <ScanText />}
              {busy === "text" ? "Extracting…" : "Extract lead"}
            </Button>
          </div>
        </section>

        <section className="flex flex-col rounded-2xl border bg-card p-5 shadow-card">
          <div className="mb-3">
            <h2 className="font-semibold">Visiting card</h2>
            <p className="text-sm text-muted-foreground">Drop a photo, upload one, or use your camera.</p>
          </div>
          {webcam ? (
            <WebcamCapture onCapture={scan} onClose={() => setWebcam(false)} />
          ) : (
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragging(false);
                const file = e.dataTransfer.files?.[0];
                if (file) scan(file);
              }}
              className={cn(
                "flex min-h-44 flex-1 flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed p-6 text-center transition-colors",
                dragging ? "border-primary bg-accent" : "border-border",
                !aiConfigured && "opacity-60",
              )}
            >
              {busy === "card" ? (
                <>
                  <Loader2 className="size-8 animate-spin text-primary" />
                  <p className="text-sm font-medium">Reading the card…</p>
                </>
              ) : (
                <>
                  <ScanLine className="size-8 text-muted-foreground" />
                  <p className="text-sm text-muted-foreground">Drag a card photo here</p>
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button type="button" variant="outline" size="sm" disabled={!aiConfigured || busy !== null} onClick={() => fileInput.current?.click()}>
                      <ImageUp />
                      Upload photo
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={!aiConfigured || busy !== null}
                      onClick={() => {
                        // Phones open the camera app from a file input; desktops use the webcam.
                        if (window.matchMedia("(pointer: coarse)").matches) cameraInput.current?.click();
                        else setWebcam(true);
                      }}
                    >
                      <Camera />
                      Take photo
                    </Button>
                  </div>
                </>
              )}
              <input
                ref={fileInput}
                type="file"
                accept="image/jpeg,image/png,image/webp"
                className="sr-only"
                tabIndex={-1}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) scan(file);
                  e.target.value = "";
                }}
              />
              <input
                ref={cameraInput}
                type="file"
                accept="image/*"
                capture="environment"
                className="sr-only"
                tabIndex={-1}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) scan(file);
                  e.target.value = "";
                }}
              />
            </div>
          )}
        </section>

        <section className="flex flex-col rounded-2xl border bg-card p-5 shadow-card md:col-span-2 xl:col-span-1" aria-labelledby="policy-intake-title">
          <div className="mb-3">
            <h2 id="policy-intake-title" className="font-semibold">
              Policy document
            </h2>
            <p className="text-sm text-muted-foreground">Upload an older policy (PDF or photo). AI fills the lead form from it.</p>
          </div>
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setPolicyDragging(true);
            }}
            onDragLeave={() => setPolicyDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setPolicyDragging(false);
              const file = e.dataTransfer.files?.[0];
              if (file && aiConfigured && busy === null) readPolicy(file);
            }}
            className={cn(
              "flex min-h-44 flex-1 flex-col items-center justify-center gap-3 rounded-lg border-2 border-dashed p-6 text-center transition-colors",
              policyDragging ? "border-primary bg-accent" : "border-border",
              !aiConfigured && "opacity-60",
            )}
          >
            {busy === "policy" ? (
              <>
                <Loader2 className="size-8 animate-spin text-primary" />
                <p className="text-sm font-medium" role="status">
                  {policyStage === "compressing" ? "Preparing the file…" : "Reading the policy… this can take up to half a minute."}
                </p>
              </>
            ) : (
              <>
                <FileText className="size-8 text-muted-foreground" />
                <p className="text-sm text-muted-foreground">Drag a policy schedule, certificate or renewal notice here</p>
                <Button type="button" variant="outline" size="sm" disabled={!aiConfigured || busy !== null} onClick={() => policyInput.current?.click()}>
                  <FileUp />
                  Upload policy
                </Button>
                <p className="text-xs text-muted-foreground">Multi-page and scanned PDFs work. Nothing is saved until you press Save lead.</p>
              </>
            )}
            <input
              ref={policyInput}
              type="file"
              accept="application/pdf,image/jpeg,image/png,image/webp,.pdf"
              aria-label="Policy file"
              className="sr-only"
              tabIndex={-1}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) readPolicy(file);
                e.target.value = "";
              }}
            />
          </div>
        </section>
      </div>

      {error ? (
        <div role="alert" className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          <span className="min-w-0 flex-1">{error}</span>
          {/* Whatever AI couldn't read, the lead can always be typed in. */}
          <button type="button" className="font-medium underline underline-offset-2" onClick={() => setMode("manual")}>
            Add manually instead
          </button>
        </div>
      ) : null}

      <div ref={formAnchor} className="scroll-mt-6">
        {result ? (
          <div className="space-y-4">
            <div className="flex flex-col gap-2 rounded-xl border border-primary/30 bg-accent/40 p-4 text-sm sm:flex-row sm:items-start sm:justify-between">
              <div className="space-y-1">
                <p className="font-semibold">
                  {result.source === "ai" ? "Review the extracted lead" : "Basic extraction"}
                  <span className="ml-2 font-normal text-muted-foreground">
                    {result.from === "card"
                      ? "from the visiting card"
                      : result.from === "whatsapp"
                        ? "from WhatsApp"
                        : result.from === "policy"
                          ? `from the policy${result.fileName ? ` "${result.fileName}"` : ""}`
                          : "from your notes"}
                    . Nothing is saved until you press Save lead.
                  </span>
                </p>
                {result.notice ? <p className="text-amber-800">{result.notice}</p> : null}
                {result.notices?.map((notice) => (
                  <p key={notice} className="text-amber-800">
                    {notice}
                  </p>
                ))}
                {result.missing && result.missing.length > 0 ? (
                  <p className="flex items-start gap-1.5 font-medium text-amber-800" data-testid="policy-missing">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                    Not in the policy, check and fill in: {result.missing.map((m) => m.label).join(", ")}.
                  </p>
                ) : null}
                {result.dropped.length > 0 ? (
                  <p className="text-muted-foreground">
                    Left out: {result.dropped.join("; ")}.
                  </p>
                ) : null}
              </div>
              <Button type="button" variant="ghost" size="sm" onClick={() => setResult(null)}>
                <X />
                Discard
              </Button>
            </div>
            <LeadForm
              key={version}
              mode="create"
              agents={agents}
              groups={groups}
              currentUserId={currentUserId}
              isAdmin={isAdmin}
              prefill={prefill ? { ...groupPrefill, ...prefill } : groupPrefill}
              flags={flags}
              onCancel={onCancel}
              card={result.cardPath && result.previewUrl ? { path: result.cardPath, previewUrl: result.previewUrl } : undefined}
            />
          </div>
        ) : (
          <p className="rounded-xl border border-dashed p-6 text-center text-sm text-muted-foreground">
            The extracted lead appears here for you to check and edit before saving. Existing companies are flagged
            before anything is created.
          </p>
        )}
      </div>
    </div>
  );
}
