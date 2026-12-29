# WhatsApp task alerts

Task Grid alerts can also go to each person's WhatsApp, through the Meta
WhatsApp Cloud API. Each alert has **Done** and **Snooze 1h** buttons, and
pressing one updates the task in the LMS as that person. The team can also
reply, send voice notes, add tasks and ask questions on WhatsApp (section 5).

Only these alerts are sent (Ash, 2026-12-12, after the team got task updates on a Saturday):
- A task assigned to someone: new task, task handed over, task raised to someone
- Renewal playbook steps
- A lead given a new owner
- Closed Won alerts to accounts (Admin > Alert recipients > Closed Won)
- Daily update reminders (only on the day they were made) and the missed list to reviewers
- Policy-pending reminders

Everything else stays in the bell only: due soon, due now, overdue, still not done,
repeating tasks, scheduled task reminders, Need update, task chat replies and approvals.
The list lives in `WHATSAPP_TASK_ALERTS` / `WHATSAPP_LEAD_ALERTS` in `src/server/data/whatsapp.ts`.

### Working calendar (office hours gate)

All of the above go out only in office hours on working days: Monday to Friday,
09:30-18:30 India time, not on holidays. Anything raised outside them is **held, not
dropped**, and goes out when the office next opens (a task assigned on Saturday
arrives Monday 09:30, or Tuesday if Monday is a holiday). Held messages go out in the
first two hours after opening.

- **Exception:** a renewal step whose renewal is due within 24 hours (or already past)
  goes out at any hour.
- A "Daily update due" reminder that was held past its own day is stale and stays in
  the bell (for example the 20:30 "last call", or a Saturday reminder).
- Days and hours: `app_settings` key `working_calendar`
  (`{"days":[1,2,3,4,5],"start":"09:30","end":"18:30","timezone":"Asia/Kolkata"}`, 0 = Sunday),
  edited on Admin > Task rules > Working calendar.
- Holidays: the `business_holidays` table, edited on Admin > Task rules > Holidays (the
  same list task nudges and daily updates already use).
- Other CapitUp apps read the same calendar from `GET /api/working-calendar` (public,
  read-only: days, hours, timezone and holidays from last week on).
- Code: `src/lib/working-calendar.ts` (rules), `src/server/data/working-calendar.ts` (storage).

Code:
- `src/server/whatsapp/client.ts` sends the alerts and checks webhook signatures.
- `src/server/data/whatsapp.ts` holds the rules.
- `src/app/api/whatsapp/route.ts` is the webhook.
- `src/server/task-copilot.ts` answers questions and drafts tasks (shared with Tasks > Copilot).
- `src/worker/scheduled.ts` sends the alerts every minute.

## 1. Worker secrets (Cloudflare > Workers > capitup-lms-web > Settings > Variables and Secrets, type Secret)

| Name | What |
|---|---|
| `WHATSAPP_TOKEN` | Permanent token of the system user (`whatsapp_business_messaging`, `whatsapp_business_management`) |
| `WHATSAPP_PHONE_NUMBER_ID` | Phone number ID (WhatsApp > API Setup) |
| `WHATSAPP_BUSINESS_ID` | WhatsApp Business Account ID |
| `WHATSAPP_APP_SECRET` | App settings > Basic > App secret (checks the webhook signature) |
| `WHATSAPP_VERIFY_TOKEN` | Any long random text you choose. You type the same text in Meta's webhook form |

Optional vars: `WHATSAPP_TEMPLATE` (default `lms_task_alert`) and `WHATSAPP_TEMPLATE_LANG` (default `en`).

## 2. Message template (WhatsApp Manager > Message templates > Create)

Meta reviews new templates, usually within minutes to a few hours.

- **Category:** Utility
- **Name:** `lms_task_alert`
- **Language:** English (`en`)
- **Body:**
  ```
  Hello, you have a task update from CapitUp LMS.

  Update: {{1}}
  Details: {{2}}

  Tap Done when it is finished, or Snooze 1h to be reminded in an hour.
  ```
  (Meta rejects a body that starts or ends with a variable, or has too little text around them.)
  Sample values: `{{1}}` = `Due now: Zenith renewal quote`, `{{2}}` = `P1 · due 26 Nov, 6:00 pm`.
- **Buttons:** Quick reply, `Done`. Quick reply, `Snooze 1h`. Keep them in this order.

## 3. Webhook (Meta app > WhatsApp > Configuration)

1. Callback URL: `https://<your LMS address>/api/whatsapp`. Admin > WhatsApp shows the exact address.
2. Verify token: the same text as `WHATSAPP_VERIFY_TOKEN`.
3. Press **Verify and save**.
4. Under Webhook fields, subscribe to **messages**.

## 4. Turn it on per person (Admin > WhatsApp)

1. Enter each person's mobile number. A 10-digit Indian number gets +91 added.
2. Tick **Alerts on** and press **Save**.
3. Press **Send test** to check that everything works end to end.

## 4b. Closed Won alerts to accounts (Admin > Alert recipients > Closed Won)

When a lead moves into Closed Won (admin status change, edit form, board, or a confirmed policy upload), each
person ticked under "Closed Won" on Admin > Alert recipients gets a bell message and/or WhatsApp (as ticked there); the per-minute cron sends it to their WhatsApp
on the same `lms_task_alert` template: Update = "Closed Won: <client> (<product>)", Details = client and client
code, product, agent, POC 1 and 2, premium, sum insured, insurer, policy number and dates, next renewal, source,
notes (cut to fit) and the lead's link (always kept; WhatsApp caps the details at 600 characters). Done marks it
read and replies with the link; Snooze 1h sends it again. Edits to an already Closed Won lead send nothing, a
lead moved in and out of Closed Won alerts once per 24 hours, and nobody is alerted about their own change.
Migration 0030 starts the list with Satish Rudra (accounts). Code: `src/server/data/closed-won-alerts.ts`.

## 4c. Who gets admin alerts (Admin > Alert recipients)

Tech team only. For each admin alert (Daily updates missed, Daily update sent, Closed Won, System health, Failed
sign-ins) pick the people and the channels: **Bell** (in-app bell and browser push) and/or **WhatsApp**. Nobody
picked means the usual people (the daily update reviewers, or every active admin; nobody for Closed Won). Untick
both channels to turn an alert off. A WhatsApp-only alert never shows in the bell (`notifications.in_bell = 0`);
`notifications.via_whatsapp = 1` tells the WhatsApp cron to send it whatever its title. Migration 0037 starts
"Daily updates missed" with tech@capitupindia.com and Satish Rudra on WhatsApp only. Code:
`src/server/data/admin-alerts.ts`.

## 5. Messages from the team

Team members with **Alerts on** can also write to the number. Each message
acts as that person, under the same rules as the app.

- **Done** or **Snooze** (a button, a word or a voice note) on an alert closes or pauses that task.
- A swipe-reply to an alert goes into that task's chat. A voice note is kept with its transcript.
- **Need update** (task screen, giver or admin): the assignee gets a "Need update:" bell item with the
  optional note (bell only since 2026-12-12, so the WhatsApp answer routing below no longer starts). Their next message within two hours, swiped or not, goes into that task's chat
  (unless it starts with "todo:"/"lead:" or they already answered in the app).
- Chat messages on a task ("Amit replied on: ...") stay in the bell; they no longer go to WhatsApp
  (since 2026-12-12). A swipe-reply to an assignment alert still lands in that task's chat.
- `todo: ...` or `remind me ...` adds their own task. A teammate's name first (`Sravani: send the GMC quote by Friday`) gives one. Agents can only raise tasks to admins, as in the app.
- A **forwarded** or pasted client message (long, with a phone number or email, not a question), a **photo** (visiting card, client details) or a **PDF** (quote request, old policy), or text starting `lead:`, becomes a lead draft. The reply has a link to Add lead with every field filled in; nothing is saved until they press Save lead. Drafts open only for the person who made them, for 7 days (table `whatsapp_lead_drafts`). Files must be under 5 MB.
- Anything else is a question for the Task Grid copilot ("what is overdue?", "my renewals this week"). It answers from their own tasks, renewals and leads only.
- `help` lists all of this.

The AI parts (answers, new tasks, voice transcripts, lead drafts) use `OPENAI_API_KEY` and
show in Admin > AI usage. Each delivery is handled once, even when Meta
retries it (table `whatsapp_inbound`).

## 6. Clients and the old bot on the same number

Meta sends every incoming message to every app subscribed to the WhatsApp
account. An older app on the same number (for example the policy gap report
bot) answers everything, including the team.

To make the LMS the front door:
1. Add these Worker secrets:
   - `WHATSAPP_FORWARD_URL`: the older app's webhook (callback) URL, from its Meta app > WhatsApp > Configuration.
   - `WHATSAPP_FORWARD_SECRET`: that app's own App secret (its Meta app > App settings > Basic), only if it checks signatures.
2. In the **older** Meta app > WhatsApp > Configuration > Webhook fields, unsubscribe **messages**.

After that, the LMS handles the team's messages and passes everything else
(clients, delivery receipts) on to the older app, signed the way Meta signs
it, so the older app keeps working unchanged.

Without a forward URL, Admin > WhatsApp can hold a short auto-reply for
clients. It goes at most once a day per number.
