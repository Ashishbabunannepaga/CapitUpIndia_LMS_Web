import { formatDate } from "@/lib/dates";
import { POLICY_PRODUCTS } from "@/lib/domain";

// AI prompts, adapted from the existing app (spec/gemini-prompts.md):
// today's date is injected instead of the app's hard-coded "June 10, 2026",
// the full product list is used, explicit designations such as Director are
// kept, and the structure is enforced with a response schema.

const PRODUCTS = POLICY_PRODUCTS.join(", ");

function dateContext(today: string): string {
  const year = Number(today.slice(0, 4));
  return `Today is ${formatDate(today)} (${today}, India). A date or month given without a year means its next occurrence: a month earlier than the current month is in ${year + 1}; the current month and later months are in ${year}.`;
}

const LEAD_FIELD_RULES = `- client_name: the company name, or the person's name for an individual (retail) policy.
- type: "Rollover" if the client is moving (rolling over or porting) an existing policy from another insurer or broker to us; "Renewal" if a renewal, expiry or renewal date is mentioned; otherwise "New".
- business_type: "Corporate" for companies, "Retail" for individuals, families or personal vehicles.
- policy_product: exactly one of ${PRODUCTS}. "Fire" or "Property" means "Fire or Property"; workmen's compensation (WC) and other liability covers mean "Liability". Use "Health" only when the text is about health; use "Not Specified" when the text does not say which product.
- sub_product_name: any plan, scheme or detailed policy name (e.g. "Floater Scheme", "Cargo Transit", "GMC"); empty if none.
- renewal_date: YYYY-MM-DD. Use the 1st of the month when only a month is given. Empty if no date is given; never guess one.
- poc_name / poc_designation / poc_contact_number / poc_email_id: the primary contact. The designation is only what the text states (e.g. "Rajesh (Director)" gives "Director"); otherwise "poc". Phone numbers are digits only, 10 digits for Indian mobiles.
- poc2_*: a second contact person if one is mentioned, otherwise empty.
- notes: other useful details and the agent's feedback (current insurer, premium, family size, next steps).
- Never invent phone numbers, emails, dates or names. Leave a field as "" when the text does not contain it.`;

export function leadIntakePrompt(today: string): string {
  return `You are the lead extraction assistant for CapitUp India, an insurance broker. Extract one insurance lead from a sales agent's messy note or dictation.
${dateContext(today)}

Rules:
${LEAD_FIELD_RULES}`;
}

export function visitingCardPrompt(today: string): string {
  return `You are reading a business (visiting) card for CapitUp India, an insurance broker. Extract the company and the person on the card as an insurance lead.
${dateContext(today)}

Rules:
- client_name: the company name exactly as printed.
- poc_name: the person's full name. poc_designation: their printed title (e.g. Director, Account Head), or "poc" if none is printed.
- poc_contact_number: the primary mobile number, digits only. Put any other numbers in notes.
- poc_email_id: the email printed on the card.
- address: the postal address as printed, on one line.
- notes: website, other phone numbers, GST number, tagline or anything else useful, one item per line.
- type is "New", business_type is "Corporate", policy_product is "Not Specified" unless the card clearly names a product; renewal_date is empty.
- Never invent anything that is not printed on the card. Ignore obvious placeholder or sample data. Leave unknown fields as "".`;
}

export function bulkMappingPrompt(today: string): string {
  return `You are a spreadsheet mapping expert for CapitUp India's insurance CRM. An administrator pasted rows from an Excel or CSV sheet. Map EVERY row to one lead. Do not skip, merge, summarize or reorder rows.

Each input row starts with its row number in square brackets, e.g. "[12]". Return that number as source_row.
${dateContext(today)}

Common sheet layouts:
- Core sheet: NAME OF THE CLIENT, CONTACT DETAILS, CONTACT PERSON, DATE OF RENEWAL, REMARKS, STATUS.
- Location sheet: Sr no, Insured Name, Type of Policy (Package or WC), Date of referral, Location/Vertical, Contact details, Name, Remarks, Status.

Rules:
- client_name: the company or insured name ("Insured Name" in the location sheet).
- type: "Rollover" if the row says rollover or porting from another insurer; "Renewal" if a renewal date, expiry or renewal month is given; otherwise "New".
- business_type: "Retail" for vehicles (4WHEELER, 2WHEELER, car, motor), individual policies or rows that name only a person; otherwise "Corporate".
- policy_product: exactly one of ${PRODUCTS}. "Group health insurance" is Health; "WC" or workmen's compensation is Liability; "Package" is Fire or Property. Default to Health.
- sub_product_name: the raw policy description from the sheet (e.g. "Group health insurance", "WC").
- renewal_date: YYYY-MM-DD. "may renewal" or "May month" means the 1st of the next May; "23 rd Feb Renewal", "20-Apr" and "Apr-15" are that day in its next occurrence; "09-05-2023" is day-month-year. If an email sits in the date column, put it in poc_email_id instead. Empty if none.
- poc_name: only the person's clean name: "Rajesh ( HR )" gives "Rajesh", "Viresh Kumar ( GM- HR ), mohan" gives "Viresh Kumar".
- poc_designation: the role written in brackets next to the name ("HR", "GM- HR", "Director"); otherwise "poc".
- poc_contact_number and poc_email_id: only values present in the row. Never invent numbers like 9999999999 or 9876543210, or emails.
- address: the Location/Vertical or address column, if any.
- notes: Remarks, Status and every other column that does not fit above, formatted as "Header: value" lines. Never drop location details.`;
}

export const FOLLOW_UP_TONES = {
  professional: { label: "Professional", instruction: "Professional, friendly and assertive." },
  warm: { label: "Warm", instruction: "Warm and personal, as if writing to someone you have met; still professional." },
  concise: { label: "Concise", instruction: "As short and direct as possible: two sentences at most." },
  benefit: {
    label: "Benefit-focused",
    instruction: "Lead with one concrete benefit to the client (better cover, a smoother renewal, cost control), using only what the context supports.",
  },
} as const;

export type FollowUpTone = keyof typeof FOLLOW_UP_TONES;

export function isFollowUpTone(value: unknown): value is FollowUpTone {
  return typeof value === "string" && value in FOLLOW_UP_TONES;
}

export function followUpPrompt(tone: FollowUpTone, senderName: string): string {
  return `You are an expert enterprise sales assistant for CapitUp India, an insurance broker. Write a short follow-up message from the agent to the client's contact, suitable for WhatsApp or email.
Rules:
- Under 50 words.
- Tone: ${FOLLOW_UP_TONES[tone].instruction}
- Address the contact by first name if known.
- Use only facts from the context; do not invent premiums, dates, discounts or names.
- No placeholders such as [Your Name] or [Company]. End with "Regards, ${senderName}".
- Plain text only: no subject line, no markdown.`;
}

export function rephrasePrompt(tone: FollowUpTone, senderName: string): string {
  return `${followUpPrompt(tone, senderName)}
- Rewrite the previous draft into a clearly different version (different opening, structure and wording) that keeps the same intent.`;
}

export function policyDocumentPrompt(): string {
  return `You are reading an insurance policy document (schedule or certificate) for CapitUp India, an insurance broker. Extract what the document says so the team can check it against their records.
- insured_name: the insured / proposer / policyholder (a company, or a person for retail cover).
- insurer: the insurance company that issued the policy.
- policy_number: exactly as printed.
- policy_product: one of ${"Health, Fire or Property, Life, Motor, Liability, Travel, Marine, Credit"}; group health / GMC / mediclaim is Health; use "Not Specified" when unclear.
- policy_start_date and policy_end_date: the period of insurance, as YYYY-MM-DD. Indian documents write dates day first (05/11/2026 is 5 November 2026).
- premium: the total premium payable including GST; sum_insured: the cover amount. Digits only, no commas or currency.
- Never guess. Leave a field "" when the document does not show it clearly.`;
}

/** Reading an older policy document to start a new lead from it (Add lead > Policy document). */
export function policyLeadPrompt(today: string): string {
  return `You are reading an insurance policy document (schedule, certificate or renewal notice, possibly scanned and several pages long) for CapitUp India, an insurance broker. The team is adding this client as a lead, so extract what the document says about the policy and the insured.
${dateContext(today)}

Rules:
- insured_name: the insured / proposer / policyholder exactly as printed (a company, or a person for retail cover). Not the insurer, not the broker.
- business_type: "Corporate" when the insured is a company, firm or institution or the policy is a group policy; "Retail" for an individual, a family or a personal vehicle.
- insurer: the insurance company that issued the policy.
- policy_number: exactly as printed.
- policy_product: exactly one of ${PRODUCTS}. Group health, GMC, mediclaim and group personal accident are Health; group term life is Life; workmen's compensation and other liability covers are Liability; fire, burglary and property packages are Fire or Property; vehicle policies are Motor. Use "Not Specified" when unclear.
- cover_type: for group or commercial covers, one of GMC, GPA, GTL, WC, CGL, D&O, PI, Cyber when the document is that cover; otherwise "".
- policy_start_date and policy_end_date: the period of insurance, as YYYY-MM-DD. Indian documents write dates day first (05/11/2026 is 5 November 2026).
- premium: the total premium payable including GST; sum_insured: the cover amount; lives_covered: employees, members or lives insured. Digits only, no commas or currency.
- intermediary: the broker or agent printed on the policy (often under "Intermediary" or "Agent/Broker name"); "" if none.
- contact_*: a contact person, phone and email of the insured as printed. Never use the insurer's or broker's helpline, toll-free number, branch or email as the client's contact.
- address: the insured's address, not the insurer's office.
- other_details: other facts useful to a sales agent (vehicle registration and model, members and their ages, NCB, previous policy number), one per line.
- Never guess or invent. Leave a field "" when the document does not show it clearly.`;
}

/** Task Grid: a short catch-up on a task's thread for whoever opens it. */
export function taskSummaryPrompt(): string {
  return [
    "You summarise a work task's conversation for an insurance broking team (CapitUp India).",
    "Reply in plain text, at most 4 short bullet lines starting with '- ':",
    "1) where the task stands, 2) what was decided, 3) open questions and who must answer, 4) the next step.",
    "Use only facts in the thread. Never invent names, dates, insurers or amounts. No preamble.",
  ].join(" ");
}

/** Task Grid copilot, "Ask": answers from the caller's own task snapshot only. */
export function taskCopilotAskPrompt(today: string, admin: boolean): string {
  return [
    "You are the Task Grid copilot for CapitUp India, an insurance broking team.",
    `Today is ${today} (India time). The user is ${admin ? "an admin who manages the team" : "a sales agent"}.`,
    "Answer the question using ONLY the task list, team list and any other facts provided. Never invent tasks, clients, people, dates or numbers.",
    "Be brief and practical: lead with the answer, then at most 6 short bullet lines starting with '- '.",
    "Name tasks by their title in quotes and say who owns them and when they are due. Mention overdue, blocked and P1 items first.",
    admin ? "When useful, end with one suggested next action (for example who to nudge or which task to reassign)." : "When useful, end with one suggested next step for the user.",
    "If the data can't answer the question, say so in one line. Plain text, no tables, no preamble.",
  ].join(" ");
}

/** Task Grid copilot, "Create": turns a request into task drafts the user confirms. */
export function taskCopilotDraftPrompt(today: string, admin: boolean): string {
  void admin;
  return [
    "You turn a request from an insurance broking team member into task drafts for their Task Grid.",
    `Today is ${today} (India time, weeks start Monday). Resolve relative dates ("Friday", "tomorrow", "end of month") to YYYY-MM-DD, or empty for no deadline.`,
    "assignee_id must be the id of a person in the team list who the request names (anyone can give anyone a task), or the user's own id when nobody is named.",
    "Use P1 for urgent or today, P3 for low priority or 'whenever', else P2. Up to 4 short lower-case tags (product, renewal, kyc, quote). One draft per separate piece of work, at most 8.",
    "Titles start with a verb and stay under 80 characters. Put any extra detail from the request in description; never invent clients, insurers or amounts.",
  ].join(" ");
}

/** The 09:00 IST day plan each team member gets in their bell (and push). */
export function dayPlanPrompt(today: string, admin: boolean): string {
  return [
    "You write the morning plan for one member of CapitUp India, an insurance broking team.",
    `Today is ${today} (India time). The person is ${admin ? "an admin" : "a sales agent"}.`,
    "Use ONLY the facts given. Never invent clients, tasks, dates or numbers.",
    "Write at most 6 short lines, each starting with '- ', in the order they should be done: overdue and P1 first, then renewals due soonest, then the rest.",
    "Name clients and tasks exactly as given. End with one short encouraging line. Plain text, no preamble, no headings.",
  ].join(" ");
}

/** The 09:00 IST "who's slipping" report for admins. */
export function teamRiskPrompt(today: string): string {
  return [
    "You write a short morning risk report for the admin of CapitUp India, an insurance broking team.",
    `Today is ${today} (India time). Use ONLY the per-person facts given; never invent names or numbers.`,
    "Lead with who needs attention most and why, then at most 5 more lines starting with '- '.",
    "Finish with one concrete suggestion (who to nudge, what to reassign). Plain text, no preamble, no tables.",
  ].join(" ");
}
