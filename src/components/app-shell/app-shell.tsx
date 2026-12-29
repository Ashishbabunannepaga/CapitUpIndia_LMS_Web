"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { LogOut, Menu, ShieldCheck, X } from "lucide-react";

import { BrandLockup, BrandMark } from "@/components/brand/brand";

import { Button } from "@/components/ui/button";
import type { Profile } from "@/lib/database.types";
import { cn } from "@/lib/utils";
import type { AppNotification } from "@/lib/database.types";
import { NotificationBell } from "./notification-bell";
import { OfflineBanner } from "./offline-banner";
import { QuickLeadButton } from "./quick-lead";
import { PushBanner } from "./push-notifications";
import { ACCESS_LABEL, accessOf } from "@/lib/navigation";

import { SidebarNav } from "./sidebar-nav";

type ShellUser = Pick<Profile, "full_name" | "email" | "role" | "is_tech">;


type NotificationItem = Pick<AppNotification, "id" | "kind" | "title" | "body" | "lead_id" | "task_id" | "created_at" | "read_at">;

function UserPanel({
  user,
  notifications,
  unreadNotifications,
  pushPublicKey,
}: {
  user: ShellUser;
  notifications: NotificationItem[];
  unreadNotifications: number;
  pushPublicKey: string | null;
}) {
  const initials = user.full_name
    .split(/\s+/)
    .map((part) => part[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return (
    <div className="relative m-3 rounded-xl border border-sidebar-border bg-white/[0.04] p-3">
      {/* The name has its own row so the buttons never squeeze it to an initial. */}
      <div className="flex items-center gap-3">
        <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-gold-300 text-xs font-medium text-gold-900">
          {initials}
        </div>
        <div className="min-w-0 flex-1 leading-tight">
          <p className="truncate text-sm font-medium text-sidebar-foreground" title={user.email}>
            {user.full_name}
          </p>
          <p className="mt-0.5 text-xs text-sidebar-foreground/60">{ACCESS_LABEL[accessOf(user)]}</p>
        </div>
      </div>
      <div className="mt-2 flex items-center justify-between border-t border-sidebar-border pt-2">
        <NotificationBell notifications={notifications} unread={unreadNotifications} pushPublicKey={pushPublicKey} />
        <Button
          asChild
          variant="ghost"
          size="icon"
          title="Two-step sign-in"
          className="text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        >
          <Link href="/two-factor" aria-label="Two-step sign-in">
            <ShieldCheck />
          </Link>
        </Button>
        <form action="/auth/signout" method="post">
          <Button
            type="submit"
            variant="ghost"
            size="icon"
            title="Sign out"
            aria-label="Sign out"
            className="text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
          >
            <LogOut />
          </Button>
        </form>
      </div>
    </div>
  );
}

type NavBadges = Record<string, number>;

function SidebarContents({
  user,
  badges,
  notifications,
  unreadNotifications,
  pushPublicKey,
  onNavigate,
}: {
  user: ShellUser;
  badges?: NavBadges;
  notifications: NotificationItem[];
  unreadNotifications: number;
  pushPublicKey: string | null;
  onNavigate?: () => void;
}) {
  return (
    <div className="relative flex h-full flex-col bg-sidebar">
      <div className="relative flex h-16 shrink-0 items-center px-5">
        <BrandLockup />
      </div>
      {/* overscroll-contain: reaching the end of the menu must not start scrolling the page behind it. */}
      <div data-sidebar-scroll className="relative min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <SidebarNav access={accessOf(user)} badges={badges} onNavigate={onNavigate} />
      </div>
      <div className="relative">
        <UserPanel
          user={user}
          notifications={notifications}
          unreadNotifications={unreadNotifications}
          pushPublicKey={pushPublicKey}
        />
      </div>
    </div>
  );
}

export function AppShell({
  user,
  badges,
  notifications = [],
  unreadNotifications = 0,
  pushPublicKey = null,
  children,
}: {
  user: ShellUser;
  /** Counts shown next to sidebar items, keyed by href (e.g. unread notes on My Day). */
  badges?: NavBadges;
  /** Renewal reminders for the bell, newest first. */
  notifications?: NotificationItem[];
  unreadNotifications?: number;
  /** The server's VAPID public key for browser push; null while push is not set up. */
  pushPublicKey?: string | null;
  children: React.ReactNode;
}) {
  const [mobileOpen, setMobileOpen] = useState(false);

  // While the phone menu is open, the page behind it stays still.
  useEffect(() => {
    if (!mobileOpen) return;
    const root = document.documentElement;
    const previous = root.style.overflow;
    root.style.overflow = "hidden";
    return () => {
      root.style.overflow = previous;
    };
  }, [mobileOpen]);

  return (
    <div className="min-h-svh">
      <OfflineBanner />
      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 z-30 hidden w-64 lg:block">
        <SidebarContents
          user={user}
          badges={badges}
          notifications={notifications}
          unreadNotifications={unreadNotifications}
          pushPublicKey={pushPublicKey}
        />
      </aside>

      {/* Mobile header + drawer */}
      <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-sidebar-border bg-sidebar px-4 lg:hidden">
        <Button
          variant="ghost"
          size="icon"
          aria-label="Open navigation"
          onClick={() => setMobileOpen(true)}
          className="text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
        >
          <Menu />
        </Button>
        <BrandMark className="size-7" />
        <p className="text-sm font-semibold text-sidebar-foreground">CapitUp India</p>
      </header>
      <div
        className={cn("fixed inset-0 z-40 lg:hidden", mobileOpen ? "block" : "hidden")}
        role="dialog"
        aria-modal="true"
        aria-label="Navigation"
      >
        <div className="absolute inset-0 animate-in touch-none bg-black/50 fade-in" onClick={() => setMobileOpen(false)} />
        <div className="absolute inset-y-0 left-0 w-72 max-w-[85vw] animate-in duration-300 slide-in-from-left">
          <SidebarContents
            user={user}
            badges={badges}
            notifications={notifications}
            unreadNotifications={unreadNotifications}
            pushPublicKey={pushPublicKey}
            onNavigate={() => setMobileOpen(false)}
          />
          <Button
            variant="ghost"
            size="icon"
            aria-label="Close navigation"
            onClick={() => setMobileOpen(false)}
            className="absolute top-3 -right-11 text-white hover:bg-white/10 hover:text-white"
          >
            <X />
          </Button>
        </div>
      </div>

      <main className="min-h-svh lg:pl-64">
        {/* Bottom padding keeps the floating "+" clear of the last row of content. */}
        <div className="mx-auto w-full max-w-[1600px] px-4 pt-6 pb-24 sm:px-6 lg:px-8">
          <PushBanner publicKey={pushPublicKey} />
          {children}
        </div>
      </main>
      <QuickLeadButton />
    </div>
  );
}
