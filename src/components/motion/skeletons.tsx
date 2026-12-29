import { cn } from "@/lib/utils";

/**
 * Skeleton handoff: each list screen's loading.tsx draws the page's real
 * header and the outline of its content in the same places, so when the data
 * arrives the content takes over without anything jumping; the page's own
 * fade (app template) does the crossfade. Blocks breathe gently and stand
 * still under reduced motion.
 */
export function Skeleton({ className }: { className?: string }) {
  return <div aria-hidden="true" className={cn("motion-skeleton rounded-md", className)} />;
}

/** The page header with its real title, so the heading never moves. */
export function SkeletonHeader({ eyebrow, title, action = true }: { eyebrow: string; title: string; action?: boolean }) {
  return (
    <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
      <div className="space-y-1">
        <p className="text-sm text-muted-foreground">{eyebrow}</p>
        <h1 className="text-[28px] leading-tight font-medium tracking-tight">{title}</h1>
        <Skeleton className="mt-1 h-4 w-80 max-w-full" />
      </div>
      {action ? <Skeleton className="h-9 w-28 rounded-lg" /> : null}
    </div>
  );
}

export function LoadingScreen({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div aria-busy="true">
      <p className="sr-only" role="status">
        {label}
      </p>
      {children}
    </div>
  );
}

/** Filters row + table rows (Leads). */
export function TableSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <Skeleton className="h-9 w-full max-w-sm rounded-lg" />
        <Skeleton className="ml-auto h-9 w-56 rounded-lg" />
      </div>
      <div className="mb-4 hidden gap-2 sm:flex">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-8 w-32 rounded-lg" />
        ))}
      </div>
      <div className="surface overflow-hidden">
        <div className="border-b px-4 py-3">
          <Skeleton className="h-3 w-1/3" />
        </div>
        {Array.from({ length: rows }, (_, i) => (
          <div key={i} className="flex items-center gap-4 border-b px-4 py-3.5 last:border-b-0">
            <Skeleton className="h-4 w-44 max-w-[40%]" />
            <Skeleton className="hidden h-4 w-24 sm:block" />
            <Skeleton className="h-6 w-28 rounded-md" />
            <Skeleton className="ml-auto hidden h-4 w-20 md:block" />
          </div>
        ))}
      </div>
    </>
  );
}

/** Status columns of cards (Task Grid). */
export function BoardSkeleton({ columns = 3 }: { columns?: number }) {
  return (
    <>
      <div className="mb-4 flex flex-wrap gap-2">
        <Skeleton className="h-9 w-full max-w-xs rounded-lg" />
        <Skeleton className="h-9 w-32 rounded-lg" />
      </div>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: columns }, (_, c) => (
          <section key={c} className="min-w-0 rounded-2xl bg-muted/40 p-3">
            <Skeleton className="mb-3 h-4 w-24" />
            <div className="space-y-2">
              {Array.from({ length: 3 - (c % 2) }, (_, i) => (
                <div key={i} className="surface space-y-2 p-3">
                  <Skeleton className="h-4 w-4/5" />
                  <Skeleton className="h-3 w-1/2" />
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    </>
  );
}

/** Month grid (Calendar). */
export function CalendarSkeleton() {
  return (
    <>
      <Skeleton className="mb-4 h-9 w-64 rounded-lg" />
      <div className="surface p-4">
        <div className="mb-4 flex items-center justify-between">
          <Skeleton className="h-6 w-40" />
          <Skeleton className="h-8 w-32 rounded-lg" />
        </div>
        <div className="mb-3 flex flex-wrap gap-1.5">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-6 w-24 rounded-full" />
          ))}
        </div>
        <div className="grid grid-cols-7 gap-1">
          {Array.from({ length: 35 }, (_, i) => (
            <Skeleton key={i} className="aspect-square rounded-lg sm:aspect-[4/3]" />
          ))}
        </div>
      </div>
    </>
  );
}
