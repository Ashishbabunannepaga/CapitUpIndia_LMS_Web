"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { friendlyError } from "@/lib/action-errors";
import { getSession, isAdmin } from "@/lib/auth";
import type { BusinessType, LeadSource, LeadStatus, LeadType, LostReason, PolicyProduct } from "@/lib/database.types";
import { isLeadStatus } from "@/lib/domain";
import { tidyLeadNotes } from "@/lib/lead-notes";
import { businessDateTimeToIso, isIsoDate } from "@/lib/dates";
import {
  contactSchema,
  formDataToObject,
  leadFormSchema,
  meetingSchema,
  parseExtraCards,
  parseGroupChoice,
  type LeadFormValues,
  type PolicyCardValues,
} from "@/lib/lead-schema";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL } from "@/lib/upload-limits";
import { attachCardToLead } from "@/server/data/cards";
import { createTask } from "@/server/data/events";
import { findSimilarLeads, type SimilarLead } from "@/server/data/duplicates";
import * as groupData from "@/server/data/company-groups";
import { isOwnCardPath } from "@/lib/visiting-cards";
import { isAiConfigured } from "@/lib/ai/client";
import type { Actor } from "@/server/data/actor";
import type { DataContext } from "@/server/data/context";
import { ConflictError } from "@/server/data/errors";
import * as leadData from "@/server/data/leads";
import * as transactionData from "@/server/data/transactions";
import { listTeam } from "@/server/data/users";

export type { SimilarLead };

export type LeadFormState = {
  error?: string;
  fieldErrors?: Partial<Record<string, string>>;
  /** Similar companies found on save; the user must confirm to continue. */
  duplicates?: SimilarLead[];
  values?: Record<string, string>;
  /** Someone else saved the lead after this form was opened; the user must reload. */
  conflict?: boolean;
};

export type ActionResult = { ok: true; message?: string } | { ok: false; error: string };

const SIGNED_OUT = "Your session has ended. Sign in again.";

function refreshWorkspace() {
  revalidatePath("/", "layout");
}

function toRow(v: LeadFormValues) {
  return {
    client_name: v.client_name,
    type: v.type as LeadType,
    business_type: v.business_type as BusinessType,
    policy_product: v.policy_product as PolicyProduct,
    sub_product_name: v.sub_product_name,
    address: v.address,
    renewal_date: v.renewal_date,
    poc_name: v.poc_name,
    poc_designation: v.poc_designation,
    poc_contact_number: v.poc_contact_number,
    poc_email_id: v.poc_email_id,
    poc2_name: v.poc2_name,
    poc2_designation: v.poc2_designation,
    poc2_contact_number: v.poc2_contact_number,
    poc2_email_id: v.poc2_email_id,
    notes: v.notes,
    relationship_manager: v.relationship_manager,
    status: v.status as LeadStatus,
    lead_source: v.lead_source as LeadSource | "",
    lost_reason: v.lost_reason as LostReason | "",
    lost_reason_detail: v.lost_reason_detail,
    premium_inr: v.premium_inr,
    insurer_name: v.insurer_name,
    policy_number: v.policy_number,
  };
}

/** The lead's updated_at when the form was opened (edit form only). */
function expectedVersion(formData: FormData): string | null {
  const value = formData.get("expected_updated_at");
  return typeof value === "string" && value ? value.slice(0, 40) : null;
}

function parseLeadForm(formData: FormData) {
  const raw = formDataToObject(formData);
  const parsed = leadFormSchema.safeParse(raw);
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) {
      const key = String(issue.path[0] ?? "form");
      fieldErrors[key] ??= issue.message;
    }
    return { ok: false as const, state: { error: "Check the highlighted fields.", fieldErrors, values: raw } };
  }
  return { ok: true as const, values: parsed.data, raw };
}

/** The POC phone numbers and emails a duplicate check also matches on. */
function contactsOf(v: { poc_contact_number: string; poc2_contact_number: string; poc_email_id: string; poc2_email_id: string }) {
  return {
    phones: [v.poc_contact_number, v.poc2_contact_number].filter((p) => p.trim() !== ""),
    emails: [v.poc_email_id, v.poc2_email_id].filter((e) => e.trim() !== ""),
  };
}

/** Fuzzy duplicate lookup while the user types a company name. */
export async function checkDuplicates(clientName: string, excludeId?: number): Promise<SimilarLead[]> {
  const session = await getSession();
  if (!session) return [];
  const name = clientName.trim().slice(0, 300);
  if (name.length < 3) return [];
  return findSimilarLeads(session.ctx, session.actor, name, { excludeId });
}

export async function createLead(_prev: LeadFormState, formData: FormData): Promise<LeadFormState> {
  const session = await getSession();
  if (!session) return { error: SIGNED_OUT };
  const { ctx, actor } = session;
  const parsed = parseLeadForm(formData);
  if (!parsed.ok) return parsed.state;
  const { values, raw } = parsed;
  if (!values.lead_source) {
    return { error: "Check the highlighted fields.", fieldErrors: { lead_source: "Pick where the lead came from." }, values: raw };
  }
  const cards = parseExtraCards(raw.extra_cards);
  if (!cards.ok) return { error: cards.error, values: raw };
  const group = parseGroupChoice(raw);
  if (group.kind === "new" && !group.name) {
    return { error: "Check the highlighted fields.", fieldErrors: { company_group_name: "Enter the group's name, for example the parent company." }, values: raw };
  }
  // Checked before the lead is saved, so a bad meeting date never leaves a lead without its meeting.
  const meeting = meetingSchema.safeParse(raw);
  if (!meeting.success) {
    const issue = meeting.error.issues[0];
    return {
      error: "Check the highlighted fields.",
      fieldErrors: { [String(issue?.path[0] ?? "meeting_date")]: issue?.message ?? "Check the meeting." },
      values: raw,
    };
  }

  // Never create a competing company record without an explicit decision.
  const similar = await findSimilarLeads(ctx, actor, values.client_name, contactsOf(values));
  if (similar.length > 0 && !values.confirm_duplicate) {
    return { duplicates: similar, values: raw };
  }

  let id: number;
  let groupId: number | null = null;
  try {
    groupId = group.kind === "existing" ? group.id : group.kind === "new" ? await groupData.ensureCompanyGroup(ctx, actor, group.name, values.business_type === "Retail" ? "family" : "company") : null;
    id = await leadData.createLead(ctx, actor, {
      ...toRow(values),
      company_group_id: groupId,
      // A scanned card is attached only if this user uploaded it.
      visiting_card_path:
        values.visiting_card_path && isOwnCardPath(values.visiting_card_path, actor.id) ? values.visiting_card_path : null,
      // Agents always own what they create; admins choose (or leave unassigned).
      assigned_agent_id: isAdmin(actor) ? values.assigned_agent_id : actor.id,
    });
  } catch (error) {
    return { error: friendlyError(error), values: raw };
  }

  let saved = "created";
  if (groupId !== null && group.kind !== "keep" && group.kind !== "none" && group.main) {
    try {
      await groupData.setLeadCompanyGroup(ctx, actor, id, groupId, { main: true });
    } catch {
      // The lead is in the group; only the "main company" mark is missing, and the lead page can set it.
    }
  }
  if (!(await addCards(ctx, actor, id, cards.cards))) saved = "created_cards_failed";
  const { meeting_title, meeting_date, meeting_time, meeting_notes } = meeting.data;
  if (meeting_title) {
    try {
      // The meeting is the creator's own, linked to the new lead.
      await createTask(ctx, actor, {
        title: meeting_title,
        kind: "meeting",
        notes: meeting_notes,
        lead_id: id,
        event_timestamp: businessDateTimeToIso(meeting_date, meeting_time || "10:00"),
      });
      saved = "created_meeting";
    } catch {
      // The lead is saved; say so and let them add the meeting on its page.
      saved = "created_no_meeting";
    }
  }

  refreshWorkspace();
  redirect(`/leads/${id}?saved=${saved}`);
}

export async function updateLead(leadId: number, _prev: LeadFormState, formData: FormData): Promise<LeadFormState> {
  const session = await getSession();
  if (!session) return { error: SIGNED_OUT };
  const { ctx, actor } = session;
  const parsed = parseLeadForm(formData);
  if (!parsed.ok) return parsed.state;
  const { values, raw } = parsed;
  const cards = parseExtraCards(raw.extra_cards);
  if (!cards.ok) return { error: cards.error, values: raw };
  const group = parseGroupChoice(raw);
  if (group.kind === "new" && !group.name) {
    return { error: "Check the highlighted fields.", fieldErrors: { company_group_name: "Enter the group's name, for example the parent company." }, values: raw };
  }

  try {
    const current = await leadData.getLead(ctx, actor, leadId);
    if (!current) return { error: "That lead no longer exists or isn't yours.", values: raw };

    // Checked again when the name changes, or when a phone or email is new on this lead.
    const known = new Set([current.poc_contact_number, current.poc2_contact_number, current.poc_email_id, current.poc2_email_id].map((v) => v.trim().toLowerCase()));
    const contacts = contactsOf(values);
    const newContacts = {
      phones: contacts.phones.filter((p) => !known.has(p.trim().toLowerCase())),
      emails: contacts.emails.filter((e) => !known.has(e.trim().toLowerCase())),
    };
    const renamed = current.client_name.trim().toLowerCase() !== values.client_name.toLowerCase();
    if (renamed || newContacts.phones.length > 0 || newContacts.emails.length > 0) {
      const similar = renamed
        ? await findSimilarLeads(ctx, actor, values.client_name, { excludeId: leadId, ...newContacts })
        : await findSimilarLeads(ctx, actor, "", { excludeId: leadId, ...newContacts });
      if (similar.length > 0 && !values.confirm_duplicate) {
        return { duplicates: similar, values: raw };
      }
    }

    await leadData.updateLead(
      ctx,
      actor,
      leadId,
      {
        ...toRow(values),
        ...(isAdmin(actor) ? { assigned_agent_id: values.assigned_agent_id } : {}),
      },
      { expectedUpdatedAt: expectedVersion(formData) },
    );
    if (group.kind !== "keep") {
      const groupId = group.kind === "existing" ? group.id : group.kind === "new" ? await groupData.ensureCompanyGroup(ctx, actor, group.name, values.business_type === "Retail" ? "family" : "company") : null;
      const main = group.kind !== "none" && group.main;
      if (groupId !== current.company_group_id || main) await groupData.setLeadCompanyGroup(ctx, actor, leadId, groupId, { main });
    }
  } catch (error) {
    return { error: friendlyError(error), values: raw, conflict: error instanceof ConflictError };
  }

  const added = await addCards(ctx, actor, leadId, cards.cards);
  refreshWorkspace();
  redirect(`/leads/${leadId}?saved=${added ? (cards.cards.length > 0 ? "updated_cards" : "updated") : "updated_cards_failed"}`);
}

/** Adds the form's extra policy cards to the lead's company. False when one could not be saved. */
async function addCards(ctx: DataContext, actor: Actor, leadId: number, cards: PolicyCardValues[]): Promise<boolean> {
  for (const card of cards) {
    try {
      await leadData.addPolicyCard(ctx, actor, leadId, {
        ...card,
        type: card.type as LeadType,
        policy_product: card.policy_product as PolicyProduct,
        status: card.status as LeadStatus,
      });
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Instead of creating a competing record, add the form's contacts (and note)
 * to a lead the user can already see, using the POC merge rule. The target
 * lead comes from the clicked button (name="merge_into").
 */
export async function mergeIntoExistingLead(_prev: LeadFormState, formData: FormData): Promise<LeadFormState> {
  const session = await getSession();
  if (!session) return { error: SIGNED_OUT };
  const { ctx, actor } = session;
  const parsed = parseLeadForm(formData);
  if (!parsed.ok) return parsed.state;
  const { values, raw } = parsed;
  const targetLeadId = Number(formData.get("merge_into"));
  if (!Number.isInteger(targetLeadId) || targetLeadId <= 0) return { error: "Pick a lead to add to.", values: raw };

  const contacts = [
    [values.poc_name, values.poc_designation, values.poc_contact_number, values.poc_email_id],
    [values.poc2_name, values.poc2_designation, values.poc2_contact_number, values.poc2_email_id],
  ].filter(([name, , phone, email]) => name || phone || email);

  try {
    for (const [name, designation, phone, email] of contacts) {
      await leadData.addLeadContact(ctx, actor, targetLeadId, { name, designation, phone, email });
    }
    if (values.notes) await leadData.addLeadNote(ctx, actor, targetLeadId, values.notes);
  } catch (error) {
    return { error: friendlyError(error), values: raw };
  }

  refreshWorkspace();
  redirect(`/leads/${targetLeadId}?saved=merged`);
}

/** Runs a data call as the signed-in user and refreshes the workspace on success. */
async function run(fn: (session: NonNullable<Awaited<ReturnType<typeof getSession>>>) => Promise<unknown>): Promise<ActionResult> {
  const session = await getSession();
  if (!session) return { ok: false, error: SIGNED_OUT };
  try {
    await fn(session);
  } catch (error) {
    return { ok: false, error: friendlyError(error) };
  }
  refreshWorkspace();
  return { ok: true };
}

/**
 * Changes a lead's status. `renewalDate` is the next renewal date the person
 * confirmed when closing the lead (Closed Won, Renewed or Closed Lost); left
 * out, the server rolls the date to next year itself.
 */
export async function setLeadStatus(
  leadId: number,
  status: string,
  renewalDate?: string | null,
  lost?: { reason: string; detail: string },
): Promise<ActionResult> {
  if (!isLeadStatus(status)) return { ok: false, error: "Unknown status." };
  return run(({ ctx, actor }) =>
    leadData.setLeadStatus(ctx, actor, leadId, status, {
      ...(renewalDate === undefined ? {} : { renewalDate: renewalDate || null }),
      ...(lost ? { lostReason: String(lost.reason ?? ""), lostReasonDetail: String(lost.detail ?? "").slice(0, 500) } : {}),
    }),
  );
}

/** Sets only the renewal date (the "Move to next year" button on a closed lead). */
export async function setRenewalDate(leadId: number, renewalDate: string): Promise<ActionResult> {
  if (!isIsoDate(renewalDate)) return { ok: false, error: "Pick a valid renewal date." };
  return run(({ ctx, actor }) => leadData.updateLead(ctx, actor, leadId, { renewal_date: renewalDate }));
}

/** Moves closed leads with a past renewal date on to next year (admins, up to 100 per press). */
export async function rollForwardClosedLeads(): Promise<ActionResult> {
  let outcome = { rolled: 0, remaining: 0 };
  const result = await run(async ({ ctx, actor }) => {
    outcome = await leadData.rollForwardClosedLeads(ctx, actor);
  });
  if (!result.ok) return result;
  const moved = `Moved ${outcome.rolled} lead${outcome.rolled === 1 ? "" : "s"} to next year's renewal date.`;
  return { ok: true, message: outcome.remaining > 0 ? `${moved} ${outcome.remaining} left: press again.` : moved };
}

/** Rewrites the lead's background notes field (anyone who can edit the lead). */
export async function setLeadNotes(leadId: number, notes: string, expectedUpdatedAt?: string): Promise<ActionResult> {
  if (notes.length > 20000) return { ok: false, error: "Keep the notes under 20,000 characters." };
  return run(({ ctx, actor }) =>
    leadData.updateLead(ctx, actor, leadId, { notes: tidyLeadNotes(notes) }, { expectedUpdatedAt: expectedUpdatedAt ?? null }),
  );
}

/** Rewrites a note (agents: their own; admins: any). */
export async function editLeadNote(noteId: number, content: string): Promise<ActionResult> {
  return run(({ ctx, actor }) => leadData.editLeadNote(ctx, actor, noteId, content));
}

/** Adds or changes the transaction details of a won or renewed lead, with an optional policy file. */
export async function saveLeadTransaction(leadId: number, formData: FormData): Promise<ActionResult> {
  const file = formData.get("policy_doc");
  if (file instanceof File && file.size > MAX_UPLOAD_BYTES) return { ok: false, error: `The policy file is larger than ${MAX_UPLOAD_LABEL}.` };
  const id = Number(formData.get("id") || 0);
  const input = {
    id: Number.isInteger(id) && id > 0 ? id : null,
    transaction_date: String(formData.get("transaction_date") ?? ""),
    policy_start_date: String(formData.get("policy_start_date") ?? "") || null,
    policy_status: String(formData.get("policy_status") ?? ""),
  };
  const policyFile = file instanceof File && file.size > 0 ? { bytes: new Uint8Array(await file.arrayBuffer()), name: file.name } : null;
  const result = await run(({ ctx, actor }) => transactionData.saveLeadTransaction(ctx, actor, leadId, input, policyFile));
  return result.ok ? { ok: true, message: input.id ? "Transaction updated." : "Transaction saved." } : result;
}

export async function deleteLeadTransaction(id: number): Promise<ActionResult> {
  return run(({ ctx, actor }) => transactionData.deleteLeadTransaction(ctx, actor, id));
}

export async function assignLead(leadId: number, agentId: string | null): Promise<ActionResult> {
  return run(({ ctx, actor }) => leadData.assignLead(ctx, actor, leadId, agentId));
}

/** Logs a Call, WhatsApp or Email press. Fire and forget: a failure never blocks the contact itself. */
export async function logLeadContact(leadId: number, channel: string, withDraft = false): Promise<void> {
  const session = await getSession();
  if (!session) return;
  try {
    await leadData.logLeadContact(session.ctx, session.actor, leadId, channel, withDraft);
    revalidatePath(`/leads/${leadId}`);
  } catch {
    // The lead vanished or the channel is unknown; nothing to record.
  }
}

export async function addLeadNote(leadId: number, content: string): Promise<ActionResult> {
  return run(({ ctx, actor }) => leadData.addLeadNote(ctx, actor, leadId, content));
}

const CONTACT_RESULT_MESSAGES = {
  poc1: "Added as the primary POC.",
  poc2: "Added as the secondary POC.",
  notes: "Both POC slots are taken, so the contact was added to the lead's notes.",
  existing: "This contact is already on the lead.",
} as const;

export async function addLeadContact(leadId: number, formData: FormData): Promise<ActionResult> {
  const parsed = contactSchema.safeParse({
    name: formData.get("name") ?? "",
    designation: formData.get("designation") ?? "",
    phone: formData.get("phone") ?? "",
    email: formData.get("email") ?? "",
  });
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the contact details." };

  let outcome: leadData.ContactResult = "existing";
  const result = await run(async ({ ctx, actor }) => {
    outcome = await leadData.addLeadContact(ctx, actor, leadId, parsed.data);
  });
  return result.ok ? { ok: true, message: CONTACT_RESULT_MESSAGES[outcome] } : result;
}

export async function resolveDuplicate(leadId: number): Promise<ActionResult> {
  return run(({ ctx, actor }) => leadData.resolveDuplicate(ctx, actor, leadId));
}

export async function deleteLead(leadId: number): Promise<ActionResult> {
  return run(({ ctx, actor }) => leadData.deleteLead(ctx, actor, leadId));
}

/** Attaches a visiting card photo (plus its compressed preview) to a lead the caller can see. */
export async function attachVisitingCard(leadId: number, formData: FormData): Promise<ActionResult> {
  const card = formData.get("card");
  const preview = formData.get("preview");
  if (!(card instanceof File) || card.size === 0) return { ok: false, error: "Choose a photo of the card." };
  if (card.size > MAX_UPLOAD_BYTES) return { ok: false, error: `The photo is larger than ${MAX_UPLOAD_LABEL}.` };
  const bytes = new Uint8Array(await card.arrayBuffer());
  const small = preview instanceof File && preview.size > 0 ? new Uint8Array(await preview.arrayBuffer()) : null;
  const result = await run(({ ctx, actor }) => attachCardToLead(ctx, actor, leadId, bytes, small));
  if (result.ok) revalidatePath(`/leads/${leadId}`);
  return result.ok ? { ok: true, message: "Visiting card attached." } : result;
}

export async function markNotesRead(leadId: number | null): Promise<void> {
  await run(({ ctx, actor }) => leadData.markLeadNotesRead(ctx, actor, leadId));
}

/** Bulk reassign from the leads table (admins). */
export async function reassignLeads(leadIds: number[], agentId: string | null): Promise<ActionResult> {
  let moved = 0;
  const result = await run(async ({ ctx, actor }) => {
    moved = await leadData.reassignLeads(ctx, actor, Array.isArray(leadIds) ? leadIds.map(Number) : [], agentId || null);
  });
  if (!result.ok) return result;
  return { ok: true, message: moved === 0 ? "Those leads already belong there." : `Reassigned ${moved} lead${moved === 1 ? "" : "s"}.` };
}

/** Sets every owner of a lead (equal co-owners; admins). */
export async function setLeadOwners(leadId: number, ownerIds: string[]): Promise<ActionResult> {
  return run(({ ctx, actor }) =>
    leadData.setLeadOwners(ctx, actor, Number(leadId), Array.isArray(ownerIds) ? ownerIds.map(String) : []),
  );
}

/** Adds one person as an owner of the selected leads (admins). */
export async function addLeadOwner(leadIds: number[], userId: string): Promise<ActionResult> {
  let added = 0;
  const result = await run(async ({ ctx, actor }) => {
    added = await leadData.addLeadOwner(ctx, actor, Array.isArray(leadIds) ? leadIds.map(Number) : [], String(userId ?? ""));
  });
  if (!result.ok) return result;
  return { ok: true, message: added === 0 ? "They already own those leads." : `Added them to ${added} lead${added === 1 ? "" : "s"}.` };
}

/** Shares the selected leads evenly across the picked agents (admins). */
export async function distributeLeads(leadIds: number[], agentIds: string[]): Promise<ActionResult> {
  let given: Record<string, number> = {};
  let names = new Map<string, string>();
  const result = await run(async ({ ctx, actor }) => {
    given = await leadData.distributeLeads(
      ctx,
      actor,
      Array.isArray(leadIds) ? leadIds.map(Number) : [],
      Array.isArray(agentIds) ? agentIds.map(String) : [],
    );
    names = new Map((await listTeam(ctx, actor)).map((m) => [m.id, m.full_name]));
  });
  if (!result.ok) return result;
  const total = Object.values(given).reduce((sum, n) => sum + n, 0);
  if (total === 0) return { ok: true, message: "Those leads already belong there." };
  const split = Object.entries(given)
    .map(([id, n]) => `${names.get(id) ?? "Agent"} ${n}`)
    .join(", ");
  return { ok: true, message: `Shared ${total} lead${total === 1 ? "" : "s"}: ${split}.` };
}

/** Replaces a lead's tags ("Hot", "VIP", ...). */
export async function setLeadTags(leadId: number, tags: string[]): Promise<ActionResult> {
  return run(({ ctx, actor }) => leadData.setLeadTags(ctx, actor, leadId, Array.isArray(tags) ? tags : []));
}

export type QuickLeadSetup = {
  agents: { id: string; full_name: string }[];
  groups: groupData.CompanyGroupChoice[];
  currentUserId: string;
  isAdmin: boolean;
  aiConfigured: boolean;
};

/** What the floating "+" quick-capture window needs, loaded only when it opens. */
export async function quickLeadSetup(): Promise<QuickLeadSetup | null> {
  const session = await getSession();
  if (!session) return null;
  const { ctx, actor } = session;
  const admin = isAdmin(actor);
  const [team, groups] = await Promise.all([admin ? listTeam(ctx, actor) : [], groupData.listCompanyGroups(ctx, actor)]);
  return {
    agents: team.filter((m) => m.is_active).map(({ id, full_name }) => ({ id, full_name })),
    groups,
    currentUserId: actor.id,
    isAdmin: admin,
    aiConfigured: isAiConfigured(),
  };
}

/** Makes another lead of the same company a policy card of this one (one company, several policies). */
export async function linkAsPolicyCard(leadId: number, otherLeadId: number): Promise<ActionResult> {
  const result = await run(({ ctx, actor }) => leadData.linkPolicyCards(ctx, actor, Number(leadId), Number(otherLeadId)));
  return result.ok ? { ok: true, message: "Linked: both are now policy cards of one company." } : result;
}

/** Puts the lead's company into a group of sister companies (existing id or a new name), or takes it out. */
export async function setCompanyGroup(
  leadId: number,
  choice: { groupId?: number | null; newName?: string; newKind?: string; main?: boolean },
): Promise<ActionResult> {
  return run(async ({ ctx, actor }) => {
    const groupId = choice.newName ? await groupData.ensureCompanyGroup(ctx, actor, choice.newName, choice.newKind) : (choice.groupId ?? null);
    await groupData.setLeadCompanyGroup(ctx, actor, Number(leadId), groupId, { main: Boolean(choice.main) && groupId !== null });
  });
}

export async function renameCompanyGroup(groupId: number, name: string): Promise<ActionResult> {
  return run(({ ctx, actor }) => groupData.renameCompanyGroup(ctx, actor, Number(groupId), name));
}

export async function setCompanyGroupKind(groupId: number, kind: string): Promise<ActionResult> {
  return run(({ ctx, actor }) => groupData.setCompanyGroupKind(ctx, actor, Number(groupId), kind));
}

/** Makes this lead's company the group's main one; null clears it. */
export async function setCompanyGroupMain(groupId: number, leadId: number | null): Promise<ActionResult> {
  return run(({ ctx, actor }) => groupData.setCompanyGroupMain(ctx, actor, Number(groupId), leadId === null ? null : Number(leadId)));
}

/** Puts another lead (with all its policy cards) into the group, or takes one out (groupId null). */
export async function moveLeadToGroup(leadId: number, groupId: number | null): Promise<ActionResult> {
  return run(({ ctx, actor }) => groupData.setLeadCompanyGroup(ctx, actor, Number(leadId), groupId === null ? null : Number(groupId)));
}

/** Leads the caller may group, by name, for "Add a member". */
export async function findLeadsToGroup(query: string): Promise<leadData.LeadChoice[]> {
  const session = await getSession();
  if (!session) return [];
  return leadData.pickLeads(session.ctx, session.actor, String(query ?? ""));
}

export async function deleteCompanyGroup(groupId: number): Promise<ActionResult> {
  return run(({ ctx, actor }) => groupData.deleteCompanyGroup(ctx, actor, Number(groupId)));
}
