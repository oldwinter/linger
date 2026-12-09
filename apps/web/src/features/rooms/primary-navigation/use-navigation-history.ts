import { useCallback, useEffect, useEffectEvent, useState } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router";

import { isMacLikePlatform } from "@/features/search/search-shortcut";

interface HistoryStackState {
  readonly entries: readonly string[];
  readonly index: number;
}

const MAX_HISTORY_ENTRIES = 100;

function historyKeyFor(location: {
  readonly key: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}): string {
  return location.key && location.key !== "default"
    ? location.key
    : `${location.pathname}${location.search}${location.hash}`;
}

export function historyBackShortcutLabel(): string {
  return isMacLikePlatform() ? "⌘[" : "Ctrl [";
}

export function historyForwardShortcutLabel(): string {
  return isMacLikePlatform() ? "⌘]" : "Ctrl ]";
}

export function matchHistoryNavigationShortcut(
  event: KeyboardEvent,
): "back" | "forward" | null {
  if (event.isComposing || event.keyCode === 229) return null;
  if (event.shiftKey) return null;
  const mac = isMacLikePlatform();
  // Cmd+[ / Cmd+] on macOS; Ctrl+[ / Ctrl+] (or Alt+ArrowLeft/Right) elsewhere.
  if (mac) {
    if (event.metaKey && !event.ctrlKey && !event.altKey) {
      if (event.key === "[" || event.code === "BracketLeft") return "back";
      if (event.key === "]" || event.code === "BracketRight") return "forward";
    }
    return null;
  }
  if (event.ctrlKey && !event.metaKey && !event.altKey) {
    if (event.key === "[" || event.code === "BracketLeft") return "back";
    if (event.key === "]" || event.code === "BracketRight") return "forward";
  }
  if (event.altKey && !event.ctrlKey && !event.metaKey) {
    if (event.key === "ArrowLeft") return "back";
    if (event.key === "ArrowRight") return "forward";
  }
  return null;
}

export interface NavigationHistoryState {
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly goBack: () => void;
  readonly goForward: () => void;
}

/**
 * Tracks session Back / Forward availability inside React Router so top-bar
 * history controls stay accurate in both BrowserRouter and MemoryRouter.
 */
export function useNavigationHistory(): NavigationHistoryState {
  const location = useLocation();
  const navigationType = useNavigationType();
  const navigate = useNavigate();
  const currentKey = historyKeyFor(location);

  const [stack, setStack] = useState<HistoryStackState>(() => ({
    entries: [currentKey],
    index: 0,
  }));

  useEffect(() => {
    setStack((current) => {
      if (current.entries[current.index] === currentKey) {
        return current;
      }

      if (navigationType === "REPLACE") {
        const nextEntries = [...current.entries];
        nextEntries[current.index] = currentKey;
        return { entries: nextEntries, index: current.index };
      }

      if (navigationType === "POP") {
        const existingIndex = current.entries.lastIndexOf(currentKey);
        if (existingIndex >= 0) {
          return { entries: current.entries, index: existingIndex };
        }
        // Unseen entry popped from an earlier session page before mount.
        const nextEntries = [currentKey, ...current.entries].slice(
          0,
          MAX_HISTORY_ENTRIES,
        );
        return { entries: nextEntries, index: 0 };
      }

      // PUSH drops any forward branch and appends the new entry.
      const truncated = current.entries.slice(0, current.index + 1);
      truncated.push(currentKey);
      const overflow = Math.max(0, truncated.length - MAX_HISTORY_ENTRIES);
      const nextEntries = overflow > 0 ? truncated.slice(overflow) : truncated;
      return {
        entries: nextEntries,
        index: nextEntries.length - 1,
      };
    });
  }, [currentKey, navigationType]);

  const canGoBack = stack.index > 0;
  const canGoForward = stack.index < stack.entries.length - 1;

  const goBack = useCallback(() => {
    if (!canGoBack) return;
    void navigate(-1);
  }, [canGoBack, navigate]);

  const goForward = useCallback(() => {
    if (!canGoForward) return;
    void navigate(1);
  }, [canGoForward, navigate]);

  return {
    canGoBack,
    canGoForward,
    goBack,
    goForward,
  };
}

const OPEN_MODAL_SELECTOR = 'dialog[open], [role="dialog"][aria-modal="true"]';

function isEditableElement(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest(
      "input, textarea, select, [contenteditable]:not([contenteditable='false'])",
    ) !== null
  );
}

/**
 * Binds Cmd+[ / Cmd+] (macOS) and Ctrl+[ / Ctrl+] / Alt+Arrow (other platforms)
 * to Back / Forward history navigation.
 */
export function useHistoryNavigationShortcuts({
  canGoBack,
  canGoForward,
  enabled,
  goBack,
  goForward,
}: NavigationHistoryState & { readonly enabled: boolean }): void {
  const onBack = useEffectEvent(goBack);
  const onForward = useEffectEvent(goForward);

  useEffect(() => {
    if (!enabled) return;

    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      const direction = matchHistoryNavigationShortcut(event);
      if (!direction) return;
      if (isEditableElement(event.target)) return;
      if (document.querySelector(OPEN_MODAL_SELECTOR) !== null) return;
      if (
        typeof window !== "undefined" &&
        window.location.pathname.endsWith("/settings/shortcuts")
      ) {
        return;
      }
      if (direction === "back") {
        if (!canGoBack) return;
        event.preventDefault();
        event.stopPropagation();
        onBack();
        return;
      }
      if (!canGoForward) return;
      event.preventDefault();
      event.stopPropagation();
      onForward();
    }

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [canGoBack, canGoForward, enabled]);
}
