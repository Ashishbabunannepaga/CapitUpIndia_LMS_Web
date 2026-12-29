"use client";

import { useLayoutEffect, useRef } from "react";

import { pillTransform } from "@/lib/motion";
import { cn } from "@/lib/utils";

const SELECTED = ':scope > [aria-selected="true"], :scope > [aria-checked="true"]';

/**
 * The sliding highlight behind a row of tabs or a segmented switch. Drop it
 * in as the first child of the tablist (or radiogroup); it finds the
 * selected item by its aria state, so the tabs keep their own markup, roles
 * and keyboard behaviour. Until it has measured, the selected tab keeps its
 * own background (no flash on first paint or without JavaScript); after
 * that the container gets data-glide and the pill takes over.
 *
 * `squash` makes the pill give a little under the finger while a tab is
 * pressed (the "toggle squash"), used on two-way switches.
 */
export function PillGlide({ className, squash = false }: { className?: string; squash?: boolean }) {
  const pill = useRef<HTMLSpanElement>(null);

  useLayoutEffect(() => {
    const el = pill.current;
    const container = el?.parentElement;
    if (!el || !container) return;
    let base = 0;
    let placed = false;

    const place = () => {
      const target = container.querySelector<HTMLElement>(SELECTED);
      if (!target) {
        el.style.opacity = "0";
        return;
      }
      if (!base) {
        base = target.offsetWidth || 1;
        el.style.width = `${base}px`;
      }
      el.style.top = `${target.offsetTop}px`;
      el.style.height = `${target.offsetHeight}px`;
      el.style.transform = pillTransform({ left: target.offsetLeft, width: target.offsetWidth }, base);
      el.style.opacity = "1";
      if (!placed) {
        placed = true;
        container.dataset.glide = squash ? "squash" : "";
        // Turn the transition on only after the first placement, so the pill
        // appears in place instead of sliding in from the left edge.
        requestAnimationFrame(() => el.setAttribute("data-ready", ""));
      }
    };

    place();
    const attrs = new MutationObserver(place);
    attrs.observe(container, { subtree: true, attributes: true, attributeFilter: ["aria-selected", "aria-checked"] });
    const sizes = new ResizeObserver(place);
    sizes.observe(container);
    return () => {
      attrs.disconnect();
      sizes.disconnect();
      delete container.dataset.glide;
    };
  }, [squash]);

  return <span ref={pill} aria-hidden="true" className={cn("motion-pill", className)} style={{ opacity: 0 }} />;
}
