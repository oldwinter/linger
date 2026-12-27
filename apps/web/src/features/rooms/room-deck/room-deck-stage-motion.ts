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

let surpriseRiffleDelaysForTest: readonly number[] | null = null;

export function getSurpriseRiffleDelaysMs(): readonly number[] {
  return import.meta.env.MODE === "test" && surpriseRiffleDelaysForTest !== null
    ? surpriseRiffleDelaysForTest
    : SURPRISE_RIFFLE_DELAYS_MS;
}

export function setSurpriseRiffleDelaysForTest(
  delays: readonly number[] | null,
) {
  surpriseRiffleDelaysForTest = delays;
}

if (import.meta.env.MODE === "test") {
  const key = Symbol.for("linger.test.resetRegistry");
  const g = globalThis as Record<symbol, Set<() => void> | undefined>;
  (g[key] ??= new Set()).add(() => {
    surpriseRiffleDelaysForTest = null;
  });
}

export function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

const INTERACTIVE_ROLES = new Set([
  "button",
  "checkbox",
  "combobox",
  "link",
  "listbox",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "option",
  "radio",
  "slider",
  "spinbutton",
  "switch",
  "tab",
]);

const INTERACTIVE_ANCESTOR_SELECTOR =
  'button, a[href], input, select, textarea, summary, [role="button"], [role="checkbox"], [role="combobox"], [role="link"], [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], [role="radio"], [role="slider"], [role="switch"], [role="tab"]';

/**
 * Returns true when an element (such as `document.activeElement` or
 * `event.target`) belongs to an interactive control whose native activation
 * keys (`Space` / `Enter`) must not be hijacked by global Room Deck shortcuts.
 */
export function isInteractiveControlElement(
  element: EventTarget | Element | null | undefined,
): boolean {
  if (!element || !(element instanceof HTMLElement)) return false;
  const tag = element.tagName;
  if (
    tag === "BUTTON" ||
    tag === "A" ||
    tag === "INPUT" ||
    tag === "SELECT" ||
    tag === "TEXTAREA" ||
    tag === "SUMMARY"
  ) {
    return true;
  }
  const role = element.getAttribute("role");
  if (role && INTERACTIVE_ROLES.has(role)) return true;
  if (element.isContentEditable) return true;
  return element.closest(INTERACTIVE_ANCESTOR_SELECTOR) !== null;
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
