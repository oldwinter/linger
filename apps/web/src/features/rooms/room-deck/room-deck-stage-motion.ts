import type { Transition } from "motion/react";

import { isImeComposition } from "@/lib/ime";

export const INDEX_DECK_SPRING: Transition = {
  damping: 28,
  mass: 0.9,
  stiffness: 380,
  type: "spring",
};

export const CARD_STACK_SPRING: Transition = {
  damping: 32,
  mass: 0.85,
  stiffness: 420,
  type: "spring",
};

export const ORBITAL_SPRING: Transition = {
  damping: 26,
  mass: 1,
  stiffness: 240,
  type: "spring",
};

export const SPLIT_FLAP_TRANSITION: Transition = {
  duration: 0.24,
  ease: [0.16, 1, 0.3, 1],
};

export const INSTANT_TRANSITION: Transition = { duration: 0 };

/** Non-linear decelerating intervals (ms) for Surprise me index riffle (~750ms total). */
export const SURPRISE_RIFFLE_DELAYS_MS = [55, 70, 95, 130, 175, 225] as const;

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Guards global page-level shortcuts so typing in inputs, interacting with
 * open modal dialogs, using modifier combos, or composing IME text is never hijacked.
 */
export function shouldIgnoreDeckShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || isImeComposition(event)) return true;
  if (event.metaKey || event.ctrlKey || event.altKey) return true;
  if (document.querySelector("dialog[open]")) return true;
  const target = event.target as HTMLElement | null;
  if (!target) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}
