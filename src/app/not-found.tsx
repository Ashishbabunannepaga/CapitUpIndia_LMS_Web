import type { Metadata } from "next";
import Link from "next/link";
import { SearchX } from "lucide-react";

import { Button } from "@/components/ui/button";

export const metadata: Metadata = { title: "Page not found" };

// Shown for any address the LMS doesn't have, and when a page calls
// notFound() (a lead or task that was deleted, or that you can't open).
// Worker-side, every 404 is also counted on Admin > System health.
export default function NotFound() {
  return (
    <div className="flex min-h-[60vh] items-center justify-center p-6">
      <div className="w-full max-w-md rounded-2xl border bg-card p-6 text-card-foreground shadow-card">
        <div className="flex items-start gap-3">
          <SearchX className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
          <div className="space-y-1">
            <h1 className="text-base font-semibold">Page not found</h1>
            <p className="text-sm text-muted-foreground">
              This link is old, mistyped, or points to something that was deleted or isn’t shared with you.
            </p>
          </div>
        </div>
        <div className="mt-5 flex flex-wrap gap-2">
          <Button asChild size="sm">
            <Link href="/my-day">Go to My Day</Link>
          </Button>
          <Button asChild size="sm" variant="outline">
            <Link href="/leads">Search leads</Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
