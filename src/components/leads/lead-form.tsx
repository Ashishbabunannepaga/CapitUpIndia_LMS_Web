"use client";

import { useActionState, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ExternalLink, Layers, Loader2, Plus, Trash2, UserPlus } from "lucide-react";

import {
  checkDuplicates,
  createLead,
  mergeIntoExistingLead,
  updateLead,
  type LeadFormState,
  type SimilarLead,
} from "@/app/(app)/leads/actions";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { MobileInput } from "@/components/ui/mobile-input";
import { Label } from "@/components/ui/label";
import { NativeSelect } from "@/components/ui/native-select";
import { Textarea } from "@/components/ui/textarea";
import { ClockToggle, TimeField } from "@/components/ui/clock";
import { DictateButton } from "@/components/ui/dictate";
import type { Lead } from "@/lib/database.types";
import {
  BUSINESS_TYPES,
  CORPORATE_COVERS,
  MAX_NEW_CARDS,
  coverProduct,
  LEAD_SOURCES,
  LEAD_TYPES,
  LOST_REASONS,
  LOST_STATUS,
  POLICY_GATED_STATUS,
  POLICY_PRODUCTS,
  UNSPECIFIED_PRODUCT,
  isOneTimeProduct,
  needsRenewalDate,
  statusesFor,
} from "@/lib/domain";
import { safeAction } from "@/lib/safe-action";
import { cn } from "@/lib/utils";
import { ProgressButton } from "@/components/motion/progress-button";

type Agent = { id: string; full_name: string };
type GroupChoice = { id: number; name: string; kind?: "company" | "family"; companies: number };
/** Another policy card of the same company, shown on the edit form. */
type SiblingCard = { id: number; policy_product: string; sub_product_name: string; status: string; renewal_date: string | null; visible: boolean };

/** One more policy card typed on the form (sent as JSON in extra_cards). */
type CardDraft = {
  type: string;
  policy_product: string;
  sub_product_name: string;
  renewal_date: string;
  status: string;
  premium_inr: string;
  insurer_name: string;
  policy_number: string;
  relationship_manager: string;
};

const CARD_STATUSES = ["Prospect", "Quoted", "Follow-up", "Closed Awaiting Policy"] as const;

const BLANK_CARD: CardDraft = {
  type: "New",
  policy_product: "Not Specified",
  sub_product_name: "",
  renewal_date: "",
  status: "Prospect",
  premium_inr: "",
  insurer_name: "",
  policy_number: "",
  relationship_manager: "",
};

function parseDrafts(json: string | undefined): CardDraft[] {
  try {
    const raw = JSON.parse(json || "[]");
    return Array.isArray(raw) ? raw.slice(0, MAX_NEW_CARDS).map((c) => ({ ...BLANK_CARD, ...c })) : [];
  } catch {
    return [];
  }
}

type Props = {
  mode: "create" | "edit";
  lead?: Lead;
  /** Present for admins: who the lead can be assigned to. */
  agents?: Agent[];
  currentUserId: string;
  isAdmin: boolean;
  /** Values extracted by AI intake, used instead of blanks on a new lead. */
  prefill?: Partial<Record<string, string>>;
  /** A scanned visiting card to attach to the new lead. */
  card?: { path: string; previewUrl: string };
  /** Replaces the Cancel link (the quick-capture window closes instead). */
  onCancel?: () => void;
  /** Groups of sister companies to pick from. */
  groups?: GroupChoice[];
  /** Edit form: the company's other policy cards. */
  siblings?: SiblingCard[];
  /** Edit form: open with one new policy card ready to fill. */
  startWithNewCard?: boolean;
  /** Fields to point out on a prefilled form (e.g. "Not in the policy document"), by field name. */
  flags?: Partial<Record<string, string>>;
};

const EMPTY: Record<string, string> = {
  client_name: "",
  type: "New",
  business_type: "Corporate",
  policy_product: "Not Specified",
  sub_product_name: "",
  address: "",
  renewal_date: "",
  poc_name: "",
  poc_designation: "",
  poc_contact_number: "",
  poc_email_id: "",
  poc2_name: "",
  poc2_designation: "",
  poc2_contact_number: "",
  poc2_email_id: "",
  notes: "",
  relationship_manager: "",
  status: "Prospect",
  lead_source: "",
  lost_reason: "",
  lost_reason_detail: "",
  premium_inr: "",
  insurer_name: "",
  policy_number: "",
  assigned_agent_id: "",
  visiting_card_path: "",
  company_group_id: "",
  company_group_name: "",
};

function initialValues(lead?: Lead, prefill?: Partial<Record<string, string>>): Record<string, string> {
  if (!lead) {
    const values = { ...EMPTY };
    for (const [key, value] of Object.entries(prefill ?? {})) {
      if (key in values && typeof value === "string") values[key] = value;
    }
    return values;
  }
  const values: Record<string, string> = {};
  for (const key of Object.keys(EMPTY)) {
    const value = lead[key as keyof Lead];
    values[key] = value == null ? "" : String(value);
  }
  return values;
}

function Field({
  label,
  name,
  error,
  hint,
  flag,
  className,
  children,
}: {
  label: string;
  name: string;
  error?: string;
  hint?: string;
  /** Points the field out to the person checking a prefilled form. */
  flag?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={cn("space-y-1.5", flag && !error && "rounded-lg bg-amber-50/70 p-2 ring-1 ring-amber-300", className)} data-flagged={flag && !error ? "" : undefined}>
      <Label htmlFor={name}>{label}</Label>
      {children}
      {error ? (
        <p id={`${name}-error`} className="text-xs text-destructive">
          {error}
        </p>
      ) : flag ? (
        <p className="flex items-center gap-1 text-xs font-medium text-amber-800">
          <AlertTriangle className="size-3.5 shrink-0" />
          {flag}
        </p>
      ) : hint ? (
        <p className="text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </div>
  );
}

function Section({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-2xl border bg-card p-5 shadow-card">
      <div className="mb-4">
        <h2 className="font-semibold">{title}</h2>
        {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {children}
    </section>
  );
}

/**
 * The sub-product. For a corporate policy it is the cover (GMC, GPA, WC...),
 * picked from a list (or typed under "Other"); picking one files the card
 * under its product when no product is chosen yet. Retail keeps free text.
 */
function SubProductField({
  id,
  name,
  corporate,
  value,
  onChange,
  error,
}: {
  id: string;
  name?: string;
  corporate: boolean;
  value: string;
  onChange: (value: string, product: string | null) => void;
  error?: string;
}) {
  const known = CORPORATE_COVERS.some((c) => c.code === value);
  const [other, setOther] = useState(!known && value !== "");
  return (
    <Field label={corporate ? "Corporate cover" : "Sub-product"} name={id} error={error} hint={corporate ? "GMC, GPA, WC... Picks the product for you." : undefined}>
      {name ? <input type="hidden" name={name} value={value} /> : null}
      {corporate ? (
        <div className="space-y-2">
          <NativeSelect
            id={id}
            value={known ? value : other ? "__other" : ""}
            onChange={(event) => {
              const next = event.target.value;
              if (next === "__other") {
                setOther(true);
                onChange("", null);
              } else {
                setOther(false);
                onChange(next, coverProduct(next));
              }
            }}
          >
            <option value="">Not decided yet</option>
            {CORPORATE_COVERS.map((c) => (
              <option key={c.code} value={c.code}>
                {c.label}
              </option>
            ))}
            <option value="__other">Other (type it)</option>
          </NativeSelect>
          {other ? (
            <Input aria-label="Other cover" maxLength={200} value={value} onChange={(e) => onChange(e.target.value, null)} placeholder="e.g. Group Gratuity" />
          ) : null}
        </div>
      ) : (
        <Input id={id} maxLength={200} value={value} onChange={(e) => onChange(e.target.value, null)} placeholder="e.g. Family floater, Term plan" />
      )}
    </Field>
  );
}

/** One extra policy card on the form: the policy's own fields, the company's come from the first card. */
function PolicyCardEditor({
  index,
  card,
  corporate,
  onChange,
  onRemove,
}: {
  index: number;
  card: CardDraft;
  corporate: boolean;
  onChange: (card: CardDraft) => void;
  onRemove: () => void;
}) {
  const set = (patch: Partial<CardDraft>) => onChange({ ...card, ...patch });
  const id = (field: string) => `card${index}_${field}`;
  const oneTime = isOneTimeProduct(card.policy_product);
  const dateRequired = needsRenewalDate(card.type, card.policy_product);
  return (
    <section className="rounded-2xl border border-dashed border-brand-200 bg-card p-5 shadow-card" aria-label={`Policy card ${index + 2}`}>
      <div className="mb-4 flex items-start justify-between gap-2">
        <div>
          <h2 className="flex items-center gap-2 font-semibold">
            <Layers className="size-4 text-primary" />
            Policy card {index + 2}
            {card.sub_product_name ? <span className="font-normal text-muted-foreground">· {card.sub_product_name}</span> : null}
          </h2>
          <p className="text-sm text-muted-foreground">Same company and contacts as above. Fill what is different for this policy.</p>
        </div>
        <Button type="button" variant="ghost" size="sm" onClick={onRemove}>
          <Trash2 />
          Remove
        </Button>
      </div>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <SubProductField
          id={id("sub_product_name")}
          corporate={corporate}
          value={card.sub_product_name}
          onChange={(value, product) =>
            set({ sub_product_name: value, ...(product && card.policy_product === UNSPECIFIED_PRODUCT ? { policy_product: product } : {}) })
          }
        />
        <Field label="Policy product" name={id("policy_product")}>
          <NativeSelect id={id("policy_product")} value={card.policy_product} onChange={(e) => set({ policy_product: e.target.value })}>
            {POLICY_PRODUCTS.map((p) => (
              <option key={p}>{p}</option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="New, renewal or rollover" name={id("type")}>
          <NativeSelect id={id("type")} value={card.type} onChange={(e) => set({ type: e.target.value })}>
            {LEAD_TYPES.map((t) => (
              <option key={t}>{t}</option>
            ))}
          </NativeSelect>
        </Field>
        {oneTime ? null : (
          <Field label={dateRequired ? "Renewal date" : "Renewal date (optional)"} name={id("renewal_date")}>
            <Input id={id("renewal_date")} type="date" required={dateRequired} value={card.renewal_date} onChange={(e) => set({ renewal_date: e.target.value })} />
          </Field>
        )}
        <Field label="Status" name={id("status")}>
          <NativeSelect id={id("status")} value={card.status} onChange={(e) => set({ status: e.target.value })}>
            {CARD_STATUSES.map((s) => (
              <option key={s}>{s}</option>
            ))}
          </NativeSelect>
        </Field>
        <Field label="Premium (₹, optional)" name={id("premium_inr")}>
          <Input id={id("premium_inr")} inputMode="decimal" maxLength={20} value={card.premium_inr} onChange={(e) => set({ premium_inr: e.target.value })} />
        </Field>
        <Field label="Insurer (optional)" name={id("insurer_name")}>
          <Input id={id("insurer_name")} maxLength={200} value={card.insurer_name} onChange={(e) => set({ insurer_name: e.target.value })} />
        </Field>
        <Field label="Policy number (optional)" name={id("policy_number")}>
          <Input id={id("policy_number")} maxLength={100} value={card.policy_number} onChange={(e) => set({ policy_number: e.target.value })} />
        </Field>
        <Field label="RM (optional)" name={id("relationship_manager")}>
          <Input
            id={id("relationship_manager")}
            maxLength={200}
            value={card.relationship_manager}
            onChange={(e) => set({ relationship_manager: e.target.value })}
          />
        </Field>
      </div>
    </section>
  );
}

function DuplicatePanel({
  matches,
  confirmRequired,
  canOpen,
  busy,
}: {
  matches: SimilarLead[];
  confirmRequired: boolean;
  canOpen: (match: SimilarLead) => boolean;
  busy: boolean;
}) {
  const exact = matches.some((m) => m.is_exact);
  return (
    <div
      role="alert"
      className="space-y-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900 dark:border-red-900 dark:bg-red-950/40 dark:text-red-100"
    >
      <div className="flex items-start gap-2">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
        <div>
          <p className="font-semibold">
            {exact
              ? "This company is already in the CRM."
              : matches.every((m) => m.matched_on !== "name")
                ? "This contact is already on another lead."
                : "A similar company is already in the CRM."}
          </p>
          <p className="text-red-800/80 dark:text-red-100/80">
            Check before reaching out so two agents don&apos;t pursue the same account. If it&apos;s the same company,
            add your contacts to the existing lead instead.
          </p>
        </div>
      </div>
      <ul className="divide-y divide-red-200 rounded-lg border border-red-200 bg-white/70 dark:divide-red-900 dark:border-red-900 dark:bg-transparent">
        {matches.map((match) => (
          <li key={match.lead_id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
            <div className="min-w-0">
              <p className="font-medium">
                {match.client_name}
                <span className="ml-2 text-xs font-normal text-red-800/70 dark:text-red-100/70">
                  {match.matched_on === "phone"
                    ? "Same phone number"
                    : match.matched_on === "email"
                      ? "Same email"
                      : match.is_exact
                        ? "Same company"
                        : `${Math.round(match.similarity * 100)}% similar`}
                </span>
              </p>
              <p className="text-xs text-red-800/80 dark:text-red-100/80">Handled by {match.assigned_agent_name}</p>
            </div>
            {canOpen(match) ? (
              <div className="flex items-center gap-2">
                <Button asChild size="sm" variant="outline" className="bg-white dark:bg-transparent">
                  <Link prefetch={false} href={`/leads/${match.lead_id}`} target="_blank">
                    <ExternalLink />
                    Open
                  </Link>
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  name="merge_into"
                  value={match.lead_id}
                  formNoValidate
                  disabled={busy}
                >
                  <UserPlus />
                  Add my contacts to this lead
                </Button>
              </div>
            ) : (
              <span className="text-xs text-red-800/70 dark:text-red-100/70">Ask your admin before contacting them</span>
            )}
          </li>
        ))}
      </ul>
      {confirmRequired ? (
        <label className="flex items-start gap-2 font-medium">
          <input type="checkbox" name="confirm_duplicate" className="mt-0.5 size-4 accent-red-600" required />
          <span>
            It&apos;s a different company, or I&apos;ve agreed it with the team. Save it as a separate lead.
            {exact ? " It will be flagged as a duplicate for admin review." : ""}
          </span>
        </label>
      ) : null}
    </div>
  );
}

export function LeadForm({
  mode,
  lead,
  agents = [],
  currentUserId,
  isAdmin,
  prefill,
  card,
  onCancel,
  groups = [],
  siblings = [],
  startWithNewCard = false,
  flags = {},
}: Props) {
  // One action for the form: "Add my contacts to this lead" buttons carry
  // merge_into and go to the merge action; everything else saves.
  // A call that fails on the way (network, platform limit, new deploy) keeps
  // what was typed and shows a message instead of crashing the page.
  const [state, formAction, pending] = useActionState<LeadFormState, FormData>(async (prev, formData) => {
    const result = await safeAction(() => {
      if (formData.get("merge_into")) return mergeIntoExistingLead(prev, formData);
      return mode === "edit" && lead ? updateLead(lead.id, prev, formData) : createLead(prev, formData);
    });
    if (!("ok" in result)) return result;
    const typed: Record<string, string> = {};
    for (const [key, value] of formData) if (typeof value === "string") typed[key] = value;
    return { error: result.error, values: { ...initialValues(lead), ...prev.values, ...typed } };
  }, {});

  const values = state.values ?? initialValues(lead, card ? { ...prefill, visiting_card_path: card.path } : prefill);
  if (!state.values && lead) values.company_group_id = lead.company_group_id ? String(lead.company_group_id) : "";
  const errors = state.fieldErrors ?? {};
  const error = state.error;

  // Live fuzzy duplicate check while typing the company name. Results are
  // kept with the name they were fetched for, so stale ones are ignored.
  const [clientName, setClientName] = useState(values.client_name);
  const [live, setLive] = useState<{ name: string; matches: SimilarLead[] }>({ name: "", matches: [] });
  const [checking, setChecking] = useState(false);
  const originalName = lead?.client_name ?? "";
  const requestId = useRef(0);
  const trimmedName = clientName.trim();
  const shouldCheck = trimmedName.length >= 3 && trimmedName.toLowerCase() !== originalName.trim().toLowerCase();

  useEffect(() => {
    if (!shouldCheck) return;
    const id = ++requestId.current;
    const timer = setTimeout(async () => {
      setChecking(true);
      try {
        const matches = await checkDuplicates(trimmedName, lead?.id);
        if (id === requestId.current) setLive({ name: trimmedName, matches });
      } catch {
        // The save action repeats the check, so a failed lookup is not fatal.
      } finally {
        if (id === requestId.current) setChecking(false);
      }
    }, 400);
    return () => clearTimeout(timer);
  }, [trimmedName, shouldCheck, lead?.id]);

  const liveMatches = shouldCheck && live.name === trimmedName ? live.matches : [];
  const serverMatches = state.duplicates ?? [];
  const matches = serverMatches.length > 0 ? serverMatches : liveMatches;
  const canOpen = (match: SimilarLead) => isAdmin || match.assigned_agent_id === currentUserId;

  const formKey = JSON.stringify(values);
  // The renewal date is required for Renewal and Rollover, optional for New.
  // Reset to the form's values whenever the form is re-rendered from the server.
  const [typeChoice, setTypeChoice] = useState({ key: formKey, type: values.type });
  const leadType = typeChoice.key === formKey ? typeChoice.type : values.type;
  // Business type and product decide which statuses fit (Auto Renewed: retail
  // term life) and whether there is a renewal at all (Travel has none).
  const [kindChoice, setKindChoice] = useState({ key: formKey, business_type: values.business_type, policy_product: values.policy_product });
  const kind = kindChoice.key === formKey ? kindChoice : { business_type: values.business_type, policy_product: values.policy_product };
  const oneTime = isOneTimeProduct(kind.policy_product);
  const dateRequired = needsRenewalDate(leadType, kind.policy_product);
  // Closed Won comes from the policy check on the lead page (admins may still pick it).
  const statusOptions = statusesFor(kind, values.status as never).filter(
    (s) => s !== POLICY_GATED_STATUS || isAdmin || values.status === POLICY_GATED_STATUS,
  );
  // Lost reason shows for Closed Lost; premium, insurer and policy number once a product is picked.
  const [statusChoice, setStatusChoice] = useState({ key: formKey, status: values.status });
  const status = statusChoice.key === formKey ? statusChoice.status : values.status;
  const [reasonChoice, setReasonChoice] = useState({ key: formKey, reason: values.lost_reason });
  const lostReason = reasonChoice.key === formKey ? reasonChoice.reason : values.lost_reason;
  const isLost = status === LOST_STATUS;
  const hasProduct = kind.policy_product !== UNSPECIFIED_PRODUCT;
  const notesRef = useRef<HTMLTextAreaElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const corporate = kind.business_type === "Corporate";

  // The first card's sub-product (the corporate cover picks the product).
  const [subChoice, setSubChoice] = useState({ key: formKey, value: values.sub_product_name });
  const subProduct = subChoice.key === formKey ? subChoice.value : values.sub_product_name;

  // Extra policy cards typed on this form.
  const firstDrafts = (): CardDraft[] => {
    if (values.extra_cards) return parseDrafts(values.extra_cards);
    return startWithNewCard && lead ? [draftFrom(values)] : [];
  };
  const [draftState, setDraftState] = useState(() => ({ key: formKey, cards: firstDrafts() }));
  const drafts = draftState.key === formKey ? draftState.cards : firstDrafts();
  const setDrafts = (cards: CardDraft[]) => setDraftState({ key: formKey, cards });

  // Group of sister companies.
  const [groupState, setGroupState] = useState({ key: formKey, value: values.company_group_id ?? "" });
  const groupChoice = groupState.key === formKey ? groupState.value : (values.company_group_id ?? "");

  function draftFrom(source: Record<string, string>): CardDraft {
    // What is usually the same on a company's next policy is filled in; the agent changes what differs.
    return {
      ...BLANK_CARD,
      type: source.type || "New",
      renewal_date: source.renewal_date ?? "",
      status: (CARD_STATUSES as readonly string[]).includes(source.status) ? source.status : "Prospect",
      insurer_name: source.insurer_name ?? "",
      relationship_manager: source.relationship_manager ?? "",
    };
  }

  function addCard() {
    const current: Record<string, string> = {};
    if (formRef.current) {
      for (const [k, v] of new FormData(formRef.current)) if (typeof v === "string") current[k] = v;
    }
    setDrafts([...drafts, draftFrom(current)]);
  }

  return (
    <form
      key={formKey}
      ref={formRef}
      action={formAction}
      className="space-y-5"
    >
      <input type="hidden" name="extra_cards" value={JSON.stringify(drafts)} />
      {error ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          <span className="min-w-0 flex-1">{error}</span>
          {state.conflict && lead ? (
            // A full load, so the form starts again from the saved lead.
            <a href={`/leads/${lead.id}/edit`} className="font-medium underline underline-offset-2">
              Reload and try again
            </a>
          ) : null}
        </div>
      ) : null}
      {mode === "edit" && lead ? <input type="hidden" name="expected_updated_at" value={lead.updated_at} /> : null}

      <Section title="Company and policy">
        {values.visiting_card_path ? (
          <input type="hidden" name="visiting_card_path" value={values.visiting_card_path} />
        ) : null}
        {card && values.visiting_card_path === card.path ? (
          <div className="mb-4 flex items-center gap-3 rounded-lg border bg-muted/40 p-3 text-sm">
            {/* eslint-disable-next-line @next/next/no-img-element -- local object URL preview */}
            <img src={card.previewUrl} alt="Scanned visiting card" className="h-16 w-28 rounded border object-cover" />
            <p className="text-muted-foreground">This visiting card will be attached to the lead.</p>
          </div>
        ) : null}
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          <Field
            label="Client or company name"
            name="client_name"
            error={errors.client_name}
            hint={checking && shouldCheck ? "Checking for existing records…" : undefined}
            flag={flags.client_name}
            className="md:col-span-2 xl:col-span-3"
          >
            <div className="relative">
              <Input
                id="client_name"
                name="client_name"
                required
                maxLength={300}
                autoComplete="off"
                defaultValue={values.client_name}
                onChange={(event) => setClientName(event.target.value)}
                aria-invalid={Boolean(errors.client_name)}
                placeholder="e.g. Renee Systems Pvt Ltd"
              />
              {checking && shouldCheck ? (
                <Loader2 className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-muted-foreground" />
              ) : null}
            </div>
          </Field>

          {matches.length > 0 ? (
            <div className="md:col-span-2 xl:col-span-3">
              <DuplicatePanel
                matches={matches}
                confirmRequired
                canOpen={canOpen}
                busy={pending}
              />
            </div>
          ) : null}

          <Field label="New, renewal or rollover" name="type">
            <NativeSelect
              id="type"
              name="type"
              defaultValue={values.type}
              onChange={(event) => setTypeChoice({ key: formKey, type: event.target.value })}
            >
              {LEAD_TYPES.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="Corporate or retail" name="business_type">
            <NativeSelect
              id="business_type"
              name="business_type"
              defaultValue={values.business_type}
              onChange={(event) => setKindChoice({ ...kind, key: formKey, business_type: event.target.value })}
            >
              {BUSINESS_TYPES.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </NativeSelect>
          </Field>
          <Field
            label="Status"
            name="status"
            hint={kind.business_type === "Retail" && kind.policy_product === "Life" ? "Term life that renews itself each year: Auto Renewed." : undefined}
          >
            <NativeSelect
              id="status"
              name="status"
              defaultValue={values.status}
              onChange={(event) => setStatusChoice({ key: formKey, status: event.target.value })}
            >
              {statusOptions.map((s) => (
                <option key={s}>{s}</option>
              ))}
            </NativeSelect>
          </Field>
          <Field
            label={mode === "create" ? "Lead source" : "Lead source (optional)"}
            name="lead_source"
            error={errors.lead_source}
            hint={mode === "create" ? "Where this lead came from. Feeds conversion-by-source reports." : undefined}
          >
            <NativeSelect
              id="lead_source"
              name="lead_source"
              required={mode === "create"}
              defaultValue={values.lead_source}
              aria-invalid={Boolean(errors.lead_source)}
            >
              <option value="" disabled={mode === "create"}>
                {mode === "create" ? "Choose…" : "Not recorded"}
              </option>
              {LEAD_SOURCES.map((source) => (
                <option key={source}>{source}</option>
              ))}
            </NativeSelect>
          </Field>
          <div className={cn("grid gap-4 md:col-span-2 md:grid-cols-2 xl:col-span-3 xl:grid-cols-3", !isLost && "hidden")}>
            <Field label="Why was it lost?" name="lost_reason" error={errors.lost_reason}>
              <NativeSelect
                id="lost_reason"
                name="lost_reason"
                required={isLost}
                defaultValue={values.lost_reason}
                onChange={(event) => setReasonChoice({ key: formKey, reason: event.target.value })}
                aria-invalid={Boolean(errors.lost_reason)}
              >
                <option value="" disabled>
                  Choose…
                </option>
                {LOST_REASONS.map((reason) => (
                  <option key={reason}>{reason}</option>
                ))}
              </NativeSelect>
            </Field>
            <Field
              label={lostReason === "Other" ? "Details" : "Details (optional)"}
              name="lost_reason_detail"
              error={errors.lost_reason_detail}
              className="xl:col-span-2"
            >
              <Input
                id="lost_reason_detail"
                name="lost_reason_detail"
                maxLength={500}
                required={isLost && lostReason === "Other"}
                defaultValue={values.lost_reason_detail}
                placeholder="e.g. Went with ICICI Lombard at 8% less"
              />
            </Field>
          </div>
          <Field label="Policy product" name="policy_product" flag={flags.policy_product}>
            <NativeSelect
              id="policy_product"
              name="policy_product"
              value={kind.policy_product}
              onChange={(event) => setKindChoice({ ...kind, key: formKey, policy_product: event.target.value })}
            >
              {POLICY_PRODUCTS.map((p) => (
                <option key={p}>{p}</option>
              ))}
            </NativeSelect>
          </Field>
          {/* Hidden (not removed) without a product, so an edit never clears saved values. */}
          <div className={cn("grid gap-4 md:col-span-2 md:grid-cols-2 xl:col-span-3 xl:grid-cols-3", !hasProduct && "hidden")}>
            <Field label="Premium (₹, optional)" name="premium_inr" error={errors.premium_inr} flag={flags.premium_inr}>
              <Input
                id="premium_inr"
                name="premium_inr"
                inputMode="decimal"
                maxLength={20}
                defaultValue={values.premium_inr}
                placeholder="e.g. 125000"
                aria-invalid={Boolean(errors.premium_inr)}
              />
            </Field>
            <Field label="Insurer (optional)" name="insurer_name" error={errors.insurer_name} flag={flags.insurer_name}>
              <Input id="insurer_name" name="insurer_name" maxLength={200} defaultValue={values.insurer_name} placeholder="e.g. HDFC Ergo" />
            </Field>
            <Field label="Policy number (optional)" name="policy_number" error={errors.policy_number} flag={flags.policy_number}>
              <Input id="policy_number" name="policy_number" maxLength={100} defaultValue={values.policy_number} />
            </Field>
          </div>
          <SubProductField
            id="sub_product_name_input"
            name="sub_product_name"
            corporate={corporate}
            value={subProduct}
            error={errors.sub_product_name}
            onChange={(value, product) => {
              setSubChoice({ key: formKey, value });
              if (product && kind.policy_product === UNSPECIFIED_PRODUCT) setKindChoice({ ...kind, key: formKey, policy_product: product });
            }}
          />
          {/* The address comes from a scanned visiting card or policy only; it is kept, never typed here. */}
          {values.address ? (
            <div className="space-y-1.5 md:col-span-2">
              <input type="hidden" name="address" value={values.address} />
              <p className="text-sm font-medium">Address (from the card or policy)</p>
              <p className="rounded-md border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">{values.address}</p>
            </div>
          ) : null}
          {oneTime ? (
            <div className="space-y-1.5">
              <p className="text-sm font-medium">Renewal date</p>
              <p className="rounded-md border border-sky-200 bg-sky-50 px-3 py-2 text-sm text-sky-800">
                One-time policy: travel cover is bought per trip, so there is no renewal date or reminders.
              </p>
              <input type="hidden" name="renewal_date" value="" />
            </div>
          ) : (
            <Field
              label={dateRequired ? "Renewal date" : "Renewal date (optional)"}
              name="renewal_date"
              error={errors.renewal_date}
              flag={flags.renewal_date}
              hint={
                dateRequired
                  ? "Required for renewals and rollovers. Reminders run from T-30 days to the day before the policy expires."
                  : "Optional for a new lead. Add it when you know the policy's expiry to get reminders."
              }
            >
              <Input
                id="renewal_date"
                name="renewal_date"
                type="date"
                required={dateRequired}
                defaultValue={values.renewal_date}
                aria-invalid={Boolean(errors.renewal_date)}
              />
            </Field>
          )}
          <Field
            label="RM (relationship manager)"
            name="relationship_manager"
            error={errors.relationship_manager}
            hint="Whom to call for policy details on follow-ups."
          >
            <Input
              id="relationship_manager"
              name="relationship_manager"
              maxLength={200}
              defaultValue={values.relationship_manager}
              placeholder="e.g. Ravi Kumar, HDFC Ergo, 98480 12345"
            />
          </Field>
          {isAdmin ? (
            <Field label="Assigned agent" name="assigned_agent_id">
              <NativeSelect id="assigned_agent_id" name="assigned_agent_id" defaultValue={values.assigned_agent_id || "unassigned"}>
                <option value="unassigned">Unassigned</option>
                {agents.map((agent) => (
                  <option key={agent.id} value={agent.id}>
                    {agent.full_name}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          ) : null}
          <div className="grid gap-4 md:col-span-2 md:grid-cols-2 xl:col-span-3 xl:grid-cols-3">
            <Field
              label={corporate ? "Group of companies (optional)" : "Family (optional)"}
              name="company_group_id"
              error={errors.company_group_id}
              hint={
                corporate
                  ? "Sister companies under one parent, e.g. Nivaas and Essen under Navanavami Consulting."
                  : "Family members insured with us, under the head of the family, e.g. Reddygari family."
              }
            >
              <NativeSelect
                id="company_group_id"
                name="company_group_id"
                value={groupChoice}
                onChange={(event) => setGroupState({ key: formKey, value: event.target.value })}
              >
                <option value="">Not in a group</option>
                {groups.map((g) => (
                  <option key={g.id} value={String(g.id)}>
                    {g.name} ({g.companies} {g.kind === "family" ? (g.companies === 1 ? "member" : "members") : g.companies === 1 ? "company" : "companies"})
                  </option>
                ))}
                <option value="new">+ New group…</option>
              </NativeSelect>
            </Field>
            {groupChoice === "new" ? (
              <Field label="New group's name" name="company_group_name" error={errors.company_group_name}>
                <Input
                  id="company_group_name"
                  name="company_group_name"
                  maxLength={200}
                  required
                  defaultValue={values.company_group_name}
                  placeholder="e.g. Navanavami Consulting"
                />
              </Field>
            ) : null}
            {groupChoice ? (
              <label className="flex items-center gap-2 self-end pb-2 text-sm">
                <input type="checkbox" name="company_group_main" className="size-4 accent-primary" defaultChecked={values.company_group_main === "on"} />
                This is the main (parent) company of the group
              </label>
            ) : null}
          </div>
        </div>
      </Section>

      {siblings.filter((c) => c.id !== lead?.id).length > 0 ? (
        <div className="rounded-2xl border bg-card p-4 shadow-card">
          <p className="mb-2 text-sm font-medium">Other policy cards of this company</p>
          <ul className="flex flex-wrap gap-2">
            {siblings
              .filter((c) => c.id !== lead?.id)
              .map((c) => (
                <li key={c.id}>
                  {c.visible ? (
                    <Link prefetch={false} href={`/leads/${c.id}/edit`} className="inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-sm hover:border-primary hover:text-primary">
                      {c.sub_product_name || c.policy_product}
                      <span className="text-xs text-muted-foreground">· {c.status}</span>
                    </Link>
                  ) : (
                    <span className="inline-flex rounded-full border px-3 py-1 text-sm text-muted-foreground">{c.sub_product_name || c.policy_product}</span>
                  )}
                </li>
              ))}
          </ul>
        </div>
      ) : null}

      {drafts.map((draft, index) => (
        <PolicyCardEditor
          key={index}
          index={index}
          card={draft}
          corporate={corporate}
          onChange={(next) => setDrafts(drafts.map((d, i) => (i === index ? next : d)))}
          onRemove={() => setDrafts(drafts.filter((_, i) => i !== index))}
        />
      ))}

      {drafts.length < MAX_NEW_CARDS ? (
        <button
          type="button"
          onClick={addCard}
          className="flex w-full items-center justify-center gap-2 rounded-2xl border border-dashed px-4 py-3 text-sm font-medium text-muted-foreground transition-colors hover:border-primary hover:text-primary"
        >
          <Plus className="size-4" />
          {corporate ? "Add another policy card for this company (e.g. GPA next to GMC)" : "Add another policy card for this client"}
        </button>
      ) : null}

      <div className="grid gap-5 lg:grid-cols-2">
        {(["poc", "poc2"] as const).map((prefix) => (
          <Section
            key={prefix}
            title={prefix === "poc" ? "Primary POC" : "Secondary POC"}
            description={prefix === "poc" ? "Designation defaults to poc unless you enter one." : "Optional."}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Name" name={`${prefix}_name`} error={errors[`${prefix}_name`]} flag={flags[`${prefix}_name`]}>
                <Input id={`${prefix}_name`} name={`${prefix}_name`} maxLength={120} defaultValue={values[`${prefix}_name`]} />
              </Field>
              <Field label="Designation" name={`${prefix}_designation`} error={errors[`${prefix}_designation`]}>
                <Input
                  id={`${prefix}_designation`}
                  name={`${prefix}_designation`}
                  maxLength={120}
                  defaultValue={values[`${prefix}_designation`]}
                  placeholder="poc"
                />
              </Field>
              <Field label="Phone" name={`${prefix}_contact_number`} error={errors[`${prefix}_contact_number`]} flag={flags[`${prefix}_contact_number`]}>
                <MobileInput
                  id={`${prefix}_contact_number`}
                  name={`${prefix}_contact_number`}
                  defaultValue={values[`${prefix}_contact_number`]}
                  aria-invalid={Boolean(errors[`${prefix}_contact_number`])}
                />
              </Field>
              <Field label="Email" name={`${prefix}_email_id`} error={errors[`${prefix}_email_id`]} flag={flags[`${prefix}_email_id`]}>
                <Input
                  id={`${prefix}_email_id`}
                  name={`${prefix}_email_id`}
                  type="email"
                  maxLength={200}
                  defaultValue={values[`${prefix}_email_id`]}
                  aria-invalid={Boolean(errors[`${prefix}_email_id`])}
                />
              </Field>
            </div>
          </Section>
        ))}
      </div>

      <Section
        title="Lead notes"
        description="Background captured with the lead. Use the notes thread on the lead page for timestamped updates."
      >
        <Textarea
          ref={notesRef}
          id="notes"
          name="notes"
          rows={4}
          maxLength={20000}
          defaultValue={values.notes}
          placeholder="Current insurer, premium, family size, anything the next person should know"
        />
        <DictateButton target={notesRef} className="mt-2" />
      </Section>

      {mode === "create" ? (
        <Section
          title="Schedule a meeting (optional)"
          description="Already fixed a meeting? Add it here and it goes on your calendar, linked to this lead."
        >
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Meeting" name="meeting_title" error={errors.meeting_title} className="md:col-span-2">
              <Input
                id="meeting_title"
                name="meeting_title"
                maxLength={300}
                defaultValue={values.meeting_title ?? ""}
                placeholder="e.g. Scheduled a meet with Rajesh at their office"
              />
            </Field>
            <Field label="Date" name="meeting_date" error={errors.meeting_date}>
              <Input
                id="meeting_date"
                name="meeting_date"
                type="date"
                defaultValue={values.meeting_date ?? ""}
                aria-invalid={Boolean(errors.meeting_date)}
              />
            </Field>
            <Field label="Time" name="meeting_time" error={errors.meeting_time}>
              <div className="flex flex-wrap items-center gap-2">
                <TimeField name="meeting_time" label="Meeting time" defaultValue={values.meeting_time || "10:00"} />
                <ClockToggle />
              </div>
            </Field>
            <Field label="Details" name="meeting_notes" error={errors.meeting_notes} className="md:col-span-2">
              <Textarea
                id="meeting_notes"
                name="meeting_notes"
                rows={2}
                maxLength={5000}
                defaultValue={values.meeting_notes ?? ""}
                placeholder="Agenda, venue, who is attending"
              />
            </Field>
          </div>
        </Section>
      ) : null}

      <div className="flex flex-wrap items-center justify-end gap-2">
        {onCancel ? (
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        ) : (
          <Button asChild variant="ghost">
            <Link href={lead ? `/leads/${lead.id}` : "/leads"}>Cancel</Link>
          </Button>
        )}
        <ProgressButton type="submit" pending={pending}>
          {mode === "edit" ? "Save changes" : drafts.length > 0 ? `Save lead with ${drafts.length + 1} policy cards` : "Save lead"}
        </ProgressButton>
      </div>
    </form>
  );
}
