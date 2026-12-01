import type { BusinessType } from "@/lib/database.types";

// The two dropdowns (plus corporate/retail and agent) beside "Download
// report" on the Calendar and Leads screens. Left on "All", a dropdown does
// not filter. Shared by the form and the download route.

export const REPORT_WINDOWS = {
  "": "All dates",
  next30: "Next 30 days",
  next60: "Next 60 days",
  next90: "Next 3 months",
  past30: "Last 30 days",
  past60: "Last 60 days",
  past90: "Last 3 months",
} as const;
export type ReportWindow = keyof typeof REPORT_WINDOWS;

export const REPORT_STATUSES = {
  "": "All statuses",
  pending: "Pending (Prospect, Quoted, Follow-up)",
  awaiting: "Closed Awaiting Policy",
  won: "Won (Closed Won, Auto Renewed)",
  lost: "Lost (Closed Lost)",
} as const;
export type ReportStatus = keyof typeof REPORT_STATUSES;

/** Which sheet (status group) each status goes on. */
export const STATUS_GROUP: Record<string, Exclude<ReportStatus, "">> = {
  Prospect: "pending",
  Quoted: "pending",
  "Follow-up": "pending",
  "Closed Awaiting Policy": "awaiting",
  "Closed Won": "won",
  "Auto Renewed": "won",
  "Closed Lost": "lost",
};

export type StatusReportFilters = {
  window: ReportWindow;
  status: ReportStatus;
  business: BusinessType | null;
  /** Agent id, "unassigned", or null for everyone (admins only). */
  agent: string | null;
};

type RawParams = Record<string, string | string[] | undefined> | URLSearchParams;

function one(params: RawParams, key: string): string {
  const value = params instanceof URLSearchParams ? params.get(key) : params[key];
  return ((Array.isArray(value) ? value[0] : value) ?? "").trim();
}

export function parseStatusReportFilters(params: RawParams): StatusReportFilters {
  const window = one(params, "window");
  const status = one(params, "status");
  const business = one(params, "business");
  const agent = one(params, "agent");
  return {
    window: Object.hasOwn(REPORT_WINDOWS, window) ? (window as ReportWindow) : "",
    status: Object.hasOwn(REPORT_STATUSES, status) ? (status as ReportStatus) : "",
    business: business === "Corporate" || business === "Retail" ? business : null,
    agent: agent === "unassigned" || /^[0-9a-f-]{36}$/i.test(agent) ? agent : null,
  };
}

/** The window's date range (inclusive, YYYY-MM-DD), or null for all dates. */
export function windowRange(window: ReportWindow, today: string, addDays: (d: string, n: number) => string): { from: string; to: string } | null {
  if (!window) return null;
  const days = Number(window.slice(-2));
  return window.startsWith("next") ? { from: today, to: addDays(today, days) } : { from: addDays(today, -days), to: addDays(today, -1) };
}
