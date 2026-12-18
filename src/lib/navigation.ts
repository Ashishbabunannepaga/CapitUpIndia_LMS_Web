import type { LucideIcon } from "lucide-react";
import {
  AlarmClock,
  BellRing,
  ListChecks,
  HeartPulse,
  History,
  ArchiveRestore,
  Activity,
  BarChart3,
  CalendarCheck,
  CalendarClock,
  CopyCheck,
  FileSpreadsheet,
  Globe,
  IndianRupee,
  KanbanSquare,
  ListTodo,
  ScanText,
  Smartphone,
  Sun,
  Users,
  MessageCircle,
  Inbox,
  Trophy,
  UserPlus,
  NotebookPen,
  ClipboardCheck,
} from "lucide-react";

import type { Profile } from "@/lib/database.types";

/**
 * What someone can open. ADMIN and AGENT are profiles.role; TECH is an ADMIN
 * with profiles.is_tech (the tech team), who sees everything an admin does
 * plus the technical pages.
 */
export type Access = "AGENT" | "ADMIN" | "TECH";

export function accessOf(profile: Pick<Profile, "role" | "is_tech">): Access {
  if (profile.role !== "ADMIN") return "AGENT";
  return profile.is_tech ? "TECH" : "ADMIN";
}

export const ACCESS_LABEL: Record<Access, string> = { AGENT: "Agent", ADMIN: "Admin", TECH: "Tech team" };

/** The admins' unassigned queue: Leads filtered to nobody's, earliest renewal first. */
export const UNASSIGNED_LEADS_HREF = "/leads?agent=unassigned&sort=renewal_asc";

export type NavItem = {
  title: string;
  href: string;
  icon: LucideIcon;
  description: string;
  /** Only these people see the item (default: everyone who sees its section). */
  roles?: readonly Access[];
  /** What the number beside the item counts, for its tooltip ("new notes"). */
  badgeLabel?: string;
};

export type NavSection = {
  title: string;
  roles: readonly Access[];
  items: NavItem[];
};

export const NAV_SECTIONS: NavSection[] = [
  {
    title: "Workspace",
    roles: ["TECH", "ADMIN", "AGENT"],
    items: [
      {
        title: "My Day",
        href: "/my-day",
        badgeLabel: "new notes",
        icon: Sun,
        description: "Renewals due, overdue follow-ups, today's tasks and your pipeline at a glance.",
      },
      {
        title: "Daily update",
        href: "/daily",
        icon: NotebookPen,
        description: "Your day in a minute: the lines the LMS already filled in, your own labels, voice typing, sent before midnight.",
      },
      {
        title: "Task Grid",
        href: "/tasks",
        icon: ListTodo,
        description: "Tasks admins give and your own to-dos, each with a conversation thread.",
      },
      {
        title: "Raise a Tech Request",
        href: "/requests",
        icon: Inbox,
        description: "Ask the tech lead for help from a QR code; the approver sets the order and the queue ranks the rest.",
      },
      {
        title: "Leads",
        href: "/leads",
        icon: KanbanSquare,
        description: "Your pipeline as a table, cards or Kanban, with POCs, notes and duplicate warnings.",
      },
      {
        title: "Unassigned",
        href: UNASSIGNED_LEADS_HREF,
        icon: UserPlus,
        description: "Leads nobody owns yet, earliest renewal first: assign them one by one or split them across agents.",
        roles: ["TECH", "ADMIN"],
        badgeLabel: "unassigned leads",
      },
      {
        title: "Calendar",
        href: "/calendar",
        icon: CalendarClock,
        description: "Renewal due dates, meetings and follow-up tasks by day and week.",
      },
      {
        title: "Renewals this month",
        href: "/renewals",
        icon: CalendarCheck,
        description: "Every renewal in the month as a checklist: renewed, still due, overdue. Admins see it per agent.",
      },
      {
        title: "Add lead",
        href: "/leads/new",
        icon: ScanText,
        description: "AI intake from notes, speech or a visiting card photo, or add the lead manually.",
      },
      {
        title: "Office portal",
        href: "/office",
        icon: Globe,
        description: "Open capitupindia.com/office and see its uploaded policies, gap reports and renewals.",
      },
    ],
  },
  {
    title: "Admin",
    roles: ["TECH", "ADMIN"],
    items: [
      {
        title: "Team activity",
        href: "/admin/activity",
        icon: Activity,
        description: "Live leads tracker, every agent action, and the monthly Excel report.",
      },
      {
        title: "Daily updates",
        href: "/admin/daily-updates",
        icon: ClipboardCheck,
        description: "Who sent today's update, who is late or missed, everyone's lines, the month at a glance and the Excel register.",
      },
      {
        title: "Closed Won by month",
        href: "/admin/closed-won",
        icon: Trophy,
        description: "Every policy closed as Closed Won in a month, with its details and the policy copy to download.",
      },
      {
        title: "Audit log",
        href: "/admin/audit",
        icon: History,
        description: "Every change to every lead: who, which field, old and new value, when.",
      },
      {
        title: "Analytics",
        href: "/admin/analytics",
        icon: BarChart3,
        description: "Pipeline, renewals, conversion and agent performance.",
      },
      {
        title: "Team",
        href: "/admin/team",
        icon: Users,
        description: "Agents and admins, their roles and whether they are active.",
      },
    ],
  },
  {
    // The technical pages: only the tech team (requireTech on each page, assertTech in the data layer).
    title: "Tech team",
    roles: ["TECH"],
    items: [
      {
        title: "Bulk Import",
        href: "/admin/import",
        icon: FileSpreadsheet,
        description: "Paste or upload sheets, map columns, catch duplicates and distribute leads round-robin.",
      },
      {
        title: "App leads",
        href: "/admin/app-leads",
        icon: Smartphone,
        description: "CapitUp app users who opted in to be contacted, ready to hand to an agent.",
      },
      {
        title: "Duplicates",
        href: "/admin/duplicates",
        icon: CopyCheck,
        description: "Companies being pursued by more than one agent, with resolution.",
      },
      {
        title: "Deleted & exports",
        href: "/admin/deleted",
        icon: ArchiveRestore,
        description: "Restore deleted leads for 90 days, and see every Excel download of client data.",
      },
      {
        title: "AI Usage",
        href: "/admin/ai-usage",
        icon: IndianRupee,
        description: "AI calls, tokens and INR cost by agent and feature.",
      },
      {
        title: "Playbooks",
        href: "/admin/playbooks",
        icon: ListChecks,
        description: "Renewal step chains that become tasks for the lead's agent as each date comes up.",
      },
      {
        title: "Task rules",
        href: "/admin/task-rules",
        icon: AlarmClock,
        description: "Reminder, nudge and escalation timings per tag, and the holiday calendar.",
      },
      {
        title: "WhatsApp",
        href: "/admin/whatsapp",
        icon: MessageCircle,
        description: "Task alerts on WhatsApp: numbers per person, setup check and a test message.",
      },
      {
        title: "Alert recipients",
        href: "/admin/alerts",
        icon: BellRing,
        description: "Who gets each admin alert (daily updates missed, Closed Won, system health) and on bell or WhatsApp.",
      },
      {
        title: "System health",
        href: "/admin/health",
        icon: HeartPulse,
        description: "Uptime checks every 5 minutes, server and browser errors, and where alerts go.",
      },
    ],
  },
];

export function navForRole(access: Access): NavSection[] {
  return NAV_SECTIONS.filter((section) => section.roles.includes(access)).map((section) => ({
    ...section,
    items: section.items.filter((item) => !item.roles || item.roles.includes(access)),
  }));
}

/** Pages only the tech team may open. */
export const TECH_PAGES: readonly string[] = NAV_SECTIONS.filter((s) => s.roles.length === 1 && s.roles[0] === "TECH").flatMap(
  (s) => s.items.map((item) => item.href),
);

export function findNavItem(href: string): NavItem | undefined {
  return NAV_SECTIONS.flatMap((s) => s.items).find((item) => item.href === href);
}
