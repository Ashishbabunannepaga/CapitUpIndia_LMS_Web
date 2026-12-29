"use client";

import { useEffect, useState, type ComponentProps } from "react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type Phase = "idle" | "working" | "done";

/**
 * A submit button that turns into its own progress bar: while `pending`, a
 * thin bar runs along its bottom edge and the label stays put (so the button
 * never changes size or name); when the work finishes the bar fills and
 * fades. No spinner is added, so the label never shifts. The bar moves with
 * transform only; under reduced motion it stands still at 40% and the busy
 * state (aria-busy, dimmed button) carries the message.
 */
export function ProgressButton({
  pending,
  children,
  className,
  disabled,
  ...props
}: Omit<ComponentProps<typeof Button>, "asChild"> & { pending: boolean }) {
  // "done" is set while rendering when pending goes from true to false
  // (React's "adjust state when a prop changes" pattern), then cleared.
  const [prevPending, setPrevPending] = useState(pending);
  const [done, setDone] = useState(false);
  if (pending !== prevPending) {
    setPrevPending(pending);
    setDone(!pending);
  }
  useEffect(() => {
    if (!done) return;
    const timer = window.setTimeout(() => setDone(false), 450);
    return () => window.clearTimeout(timer);
  }, [done]);
  const phase: Phase = pending ? "working" : done ? "done" : "idle";

  return (
    <Button
      {...props}
      disabled={disabled ?? pending}
      aria-busy={pending || undefined}
      data-progress={phase}
      className={cn("relative overflow-hidden data-[progress=working]:cursor-wait data-[progress=working]:opacity-85", className)}
    >
      {children}
      <span aria-hidden="true" className="motion-progress-track pointer-events-none absolute inset-x-0 bottom-0 h-[3px] overflow-hidden">
        <span className="motion-progress-bar absolute inset-0 origin-left bg-current opacity-0" />
      </span>
    </Button>
  );
}
