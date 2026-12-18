import { dailyNotificationHref } from "@/lib/daily-updates";
import { monthlyRenewalsHref } from "@/lib/monthly-renewals";

/** Where a bell item or push notification opens: its task's thread, its lead, the daily update pages, Renewals this month, or My Day. */
export function notificationHref(n: { lead_id: number | null; task_id?: number | null; title?: string | null }): string {
  if (n.task_id) return `/tasks/${n.task_id}`;
  if (n.lead_id) return `/leads/${n.lead_id}`;
  return (n.title ? (dailyNotificationHref(n.title) ?? monthlyRenewalsHref(n.title)) : null) ?? "/my-day";
}
