/**
 * Motion tokens and the small bits of maths behind the shared motion parts
 * (src/components/motion). The CSS side of the same tokens lives in
 * globals.css (--motion-* and the motion-* utilities); keep the two in step.
 *
 * Rules every animation in the app follows:
 * - Only transform and opacity move, so nothing triggers layout or paint work.
 * - One easing curve. Feedback is fast (150ms), movement 220ms, entrances 400ms.
 * - prefers-reduced-motion turns movement off; state still changes at once.
 * - Nothing loops except a "working…" indicator while the app is actually waiting.
 */

export const MOTION = {
  /** The one easing curve (a soft ease-out). */
  ease: "cubic-bezier(0.22, 1, 0.36, 1)",
  /** Press feedback, hover, colour changes. */
  fast: 150,
  /** Things that move: the tab pill, menus opening. */
  base: 220,
  /** Content entering: dialogs, lists, skeleton handoff. */
  slow: 400,
  /** How long a destructive button must be held before it fires. */
  holdMs: 1000,
  /** A press shorter than this counts as a tap, which only shows the "hold" hint. */
  tapMs: 250,
} as const;

/** How far (0..1) a hold-to-confirm press has got after `elapsedMs`. */
export function holdProgress(elapsedMs: number, holdMs: number = MOTION.holdMs): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0 || holdMs <= 0) return 0;
  return Math.min(1, elapsedMs / holdMs);
}

/**
 * The transform that puts the sliding tab pill (a box `baseWidth` wide, at
 * the container's left edge) under the selected tab. Uses translate + scaleX
 * so the glide never animates width or left (layout properties).
 */
export function pillTransform(target: { left: number; width: number }, baseWidth: number): string {
  const scale = baseWidth > 0 ? target.width / baseWidth : 1;
  const x = Math.round(target.left * 100) / 100;
  const sx = Math.round(scale * 1000) / 1000;
  return `translateX(${x}px) scaleX(${sx})`;
}

/**
 * Where a popover should grow from, as a CSS transform-origin, given which
 * side of its trigger it opens on and how it is aligned. A menu that opens
 * upward from a bottom-left button grows from its bottom-left corner.
 */
export function originFor(side: "top" | "bottom" | "left" | "right", align: "start" | "center" | "end" = "center"): string {
  const cross = align === "start" ? "left" : align === "end" ? "right" : "center";
  const crossY = align === "start" ? "top" : align === "end" ? "bottom" : "center";
  switch (side) {
    case "top":
      return `${cross} bottom`;
    case "bottom":
      return `${cross} top`;
    case "left":
      return `right ${crossY}`;
    case "right":
      return `left ${crossY}`;
  }
}
