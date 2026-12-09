import { createContext, useContext } from "react";

/**
 * Provided as `true` inside `RoomShell` so module layouts (Library, Wiki,
 * Dashboard) omit their per-sidebar collapse/expand buttons and defer to the
 * single persistent top-bar toggle. Standalone tests rendered without the
 * shell keep their local fallback controls.
 */
export const UnifiedSidebarToggleContext = createContext(false);

export function useHasUnifiedSidebarToggle(): boolean {
  return useContext(UnifiedSidebarToggleContext);
}

export type RevealCurrentScope = "messages" | "library" | "wiki";

export interface RevealCurrentEvent {
  readonly scope: RevealCurrentScope;
  readonly seq: number;
  readonly timestamp: number;
}

type RevealListener = (event: RevealCurrentEvent) => void;

const REPLAY_WINDOW_MS = 800;
const REVEAL_HIGHLIGHT_MS = 1_400;

let revealSeq = 0;
let lastRevealEvent: RevealCurrentEvent | null = null;
const revealListeners = new Set<RevealListener>();
const highlightTimers = new WeakMap<HTMLElement, number>();

/**
 * Requests the active secondary sidebar to unfold any collapsed section or
 * folder containing the current item, scroll it into view, and pulse a brief
 * visual highlight.
 */
export function dispatchRevealCurrent(
  scope: RevealCurrentScope,
): RevealCurrentEvent {
  revealSeq += 1;
  const event: RevealCurrentEvent = {
    scope,
    seq: revealSeq,
    timestamp: Date.now(),
  };
  lastRevealEvent = event;
  for (const listener of [...revealListeners]) {
    listener(event);
  }
  return event;
}

/**
 * Subscribes a sidebar to Reveal Current requests for `scope`. If the sidebar
 * just mounted because Reveal Current auto-expanded it within the replay
 * window, the listener runs immediately for the pending request.
 */
export function subscribeRevealCurrent(
  scope: RevealCurrentScope,
  listener: RevealListener,
): () => void {
  const wrapped: RevealListener = (event) => {
    if (event.scope === scope) {
      listener(event);
    }
  };
  revealListeners.add(wrapped);

  if (
    lastRevealEvent &&
    lastRevealEvent.scope === scope &&
    Date.now() - lastRevealEvent.timestamp <= REPLAY_WINDOW_MS
  ) {
    const pending = lastRevealEvent;
    lastRevealEvent = null;
    queueMicrotask(() => {
      if (revealListeners.has(wrapped)) {
        listener(pending);
      }
    });
  }

  return () => {
    revealListeners.delete(wrapped);
  };
}

/** Clears module-level state between tests. */
export function resetRevealCurrentStateForTest(): void {
  lastRevealEvent = null;
  revealListeners.clear();
}

/**
 * Smoothly scrolls `element` to the center of its scrollable sidebar and adds
 * a transient `data-reveal-highlight="true"` pulse attribute.
 */
export function scrollAndHighlightRevealedElement(
  element: HTMLElement | null,
): void {
  if (!element) return;
  const reduceMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (typeof element.scrollIntoView === "function") {
    element.scrollIntoView({
      behavior: reduceMotion ? "auto" : "smooth",
      block: "center",
    });
  }

  const existingTimer = highlightTimers.get(element);
  if (existingTimer !== undefined) {
    window.clearTimeout(existingTimer);
  }
  element.removeAttribute("data-reveal-highlight");
  // Force a style flush when re-triggered on the same row so CSS keyframes replay.
  void element.offsetWidth;
  element.setAttribute("data-reveal-highlight", "true");
  const timer = window.setTimeout(() => {
    element.removeAttribute("data-reveal-highlight");
    highlightTimers.delete(element);
  }, REVEAL_HIGHLIGHT_MS);
  highlightTimers.set(element, timer);
}
