"use client";

import { useEffect, useId, useRef, useState, type ComponentProps, type ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { MOTION, holdProgress } from "@/lib/motion";
import { cn } from "@/lib/utils";

type ButtonProps = Omit<ComponentProps<typeof Button>, "onClick" | "asChild">;

/**
 * A destructive button that fires only after it is pressed and held
 * (MOTION.holdMs). A fill runs across the button while it is held and runs
 * back if it is let go early, so a slip of the mouse never deletes anything.
 *
 * - Mouse, pen and touch: press and hold.
 * - Keyboard: hold Enter or Space.
 * - Screen readers and switch access, which send a single click with no
 *   press: falls back to a plain confirm with `confirmText`, so nobody is
 *   locked out of the action.
 * - A quick tap shows a short "Hold to …" hint instead of doing nothing.
 *
 * The fill is driven by transform: scaleX only.
 */
export function HoldToConfirmButton({
  onConfirm,
  confirmText,
  hint = "Press and hold to confirm",
  fillClassName = "bg-destructive/15",
  children,
  className,
  disabled,
  ...props
}: ButtonProps & {
  onConfirm: () => void;
  /** Asked in a confirm box when the button is activated without a press (screen readers). */
  confirmText: string;
  /** Shown after a quick tap, and read to screen readers as the button's description. */
  hint?: string;
  fillClassName?: string;
  children: ReactNode;
}) {
  const hintId = useId();
  const fill = useRef<HTMLSpanElement>(null);
  const frame = useRef<number | null>(null);
  const startedAt = useRef<number | null>(null);
  const keyHeld = useRef(false);
  const fired = useRef(false);
  const [holding, setHolding] = useState(false);
  const [showHint, setShowHint] = useState(false);

  const paint = (progress: number) => {
    if (fill.current) fill.current.style.transform = `scaleX(${progress})`;
  };

  const stopFrame = () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current);
    frame.current = null;
  };

  useEffect(() => stopFrame, []);
  // Runs the fill back once the button is no longer marked as held, so the
  // CSS transition (off while holding) animates the return.
  useEffect(() => {
    if (!holding && fill.current) fill.current.style.transform = "scaleX(0)";
  }, [holding]);
  useEffect(() => {
    if (!showHint) return;
    const timer = window.setTimeout(() => setShowHint(false), 2200);
    return () => window.clearTimeout(timer);
  }, [showHint]);

  const tick = () => {
    if (startedAt.current === null) return;
    const progress = holdProgress(performance.now() - startedAt.current);
    paint(progress);
    if (progress >= 1) {
      fired.current = true;
      end(false);
      onConfirm();
      return;
    }
    frame.current = requestAnimationFrame(tick);
  };

  const start = () => {
    if (disabled || startedAt.current !== null) return;
    fired.current = false;
    setShowHint(false);
    setHolding(true);
    startedAt.current = performance.now();
    stopFrame();
    frame.current = requestAnimationFrame(tick);
  };

  /** Lets go. A release before the hold completes runs the fill back. */
  function end(early: boolean) {
    const began = startedAt.current;
    startedAt.current = null;
    stopFrame();
    setHolding(false);
    if (early && began !== null && performance.now() - began < MOTION.tapMs) setShowHint(true);
  }

  return (
    <span className="relative inline-flex">
      <Button
        {...props}
        type="button"
        disabled={disabled}
        aria-describedby={hintId}
        data-holding={holding || undefined}
        className={cn("relative overflow-hidden select-none touch-none", className)}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.currentTarget.setPointerCapture?.(event.pointerId);
          start();
        }}
        onPointerUp={() => startedAt.current !== null && end(true)}
        onPointerCancel={() => startedAt.current !== null && end(false)}
        onLostPointerCapture={() => startedAt.current !== null && end(true)}
        onContextMenu={(event) => event.preventDefault()}
        onKeyDown={(event) => {
          if ((event.key === "Enter" || event.key === " ") && !event.repeat) {
            event.preventDefault();
            keyHeld.current = true;
            start();
          } else if (event.key === "Escape" && startedAt.current !== null) {
            end(false);
          }
        }}
        onKeyUp={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            if (startedAt.current !== null) end(true);
            window.setTimeout(() => (keyHeld.current = false), 0);
          }
        }}
        onClick={(event) => {
          // A click with no press behind it (detail 0, no key held) comes from a
          // screen reader or switch device: ask in words instead of a hold.
          if (event.detail !== 0 || keyHeld.current || fired.current) return;
          if (window.confirm(confirmText)) onConfirm();
        }}
      >
        <span
          ref={fill}
          aria-hidden="true"
          className={cn("motion-hold-fill pointer-events-none absolute inset-0 origin-left", fillClassName)}
          style={{ transform: "scaleX(0)" }}
        />
        <span className="relative inline-flex items-center gap-[inherit]">{children}</span>
      </Button>
      <span id={hintId} className="sr-only">
        {hint}
      </span>
      {showHint ? (
        <span
          role="status"
          className="motion-menu pointer-events-none absolute bottom-full left-1/2 z-40 mb-1.5 -translate-x-1/2 rounded-md bg-foreground px-2 py-1 text-xs whitespace-nowrap text-background shadow-lift"
          style={{ transformOrigin: "center bottom" }}
        >
          {hint}
        </span>
      ) : null}
    </span>
  );
}
