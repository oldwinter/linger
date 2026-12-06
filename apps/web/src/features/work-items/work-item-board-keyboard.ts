import {
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";

import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";
import { isShortcutKeyEvent } from "@/lib/keyboard-shortcut";

/** Which way one dashboard navigation key moves the focus ring. */
export type WorkItemBoardMove = "next" | "previous";

/**
 * The card or row a move lands on. With nothing marked, either direction starts
 * at the first visible item; at each end the mark stays put instead of wrapping,
 * the same way the document trees clamp their arrow keys.
 */
export function nextWorkItemCardId(
  cardIds: readonly string[],
  focusedCardId: string | undefined,
  move: WorkItemBoardMove,
): string | undefined {
  if (cardIds.length === 0) return undefined;
  const current =
    focusedCardId === undefined ? -1 : cardIds.indexOf(focusedCardId);
  if (current < 0) return cardIds[0];
  const step = move === "next" ? 1 : -1;
  const index = Math.min(Math.max(current + step, 0), cardIds.length - 1);
  return cardIds[index];
}

/** The move a key asks for, or undefined for a key the dashboard leaves alone. */
export function workItemBoardMoveForKey(
  key: string,
): WorkItemBoardMove | undefined {
  if (key === "j" || key === "ArrowDown") return "next";
  if (key === "k" || key === "ArrowUp") return "previous";
  return undefined;
}

/** Finds the rendered interactive link element for a Work Item across Board or List view. */
export function workItemElementById(
  workItemId: string,
): HTMLAnchorElement | null {
  for (const element of document.querySelectorAll<HTMLAnchorElement>(
    "[data-work-item-id]",
  )) {
    if (element.dataset.workItemId === workItemId) return element;
  }
  return null;
}

/**
 * Shared j/k/ArrowDown/ArrowUp/Enter/Escape keyboard navigation hook for both
 * Grouped Focus List and Adaptive Kanban Board views. Operates strictly over
 * the currently visible items so collapsed rails and hidden empty groups are
 * automatically skipped.
 */
export function useWorkItemKeyboardNav(
  shownItems: readonly TeamHubWorkItem[],
  onPeek: (item: TeamHubWorkItem, card: HTMLAnchorElement) => void,
  options?: { enabled?: boolean },
): string | undefined {
  const enabled = options?.enabled ?? true;
  const [keyboardFocusId, setKeyboardFocusId] = useState<string>();
  const orderedIdsKey = shownItems.map((item) => item.id).join("\n");
  const orderedIds = useMemo(
    () => (orderedIdsKey ? orderedIdsKey.split("\n") : []),
    [orderedIdsKey],
  );
  const [prevOrderedIdsKey, setPrevOrderedIdsKey] = useState(orderedIdsKey);
  if (prevOrderedIdsKey !== orderedIdsKey) {
    setPrevOrderedIdsKey(orderedIdsKey);
    if (
      keyboardFocusId !== undefined &&
      !orderedIds.includes(keyboardFocusId)
    ) {
      setKeyboardFocusId(undefined);
    }
  }

  useLayoutEffect(() => {
    if (!enabled || keyboardFocusId === undefined) return;
    workItemElementById(keyboardFocusId)?.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
    });
  }, [enabled, keyboardFocusId]);

  const handleKey = useEffectEvent((event: KeyboardEvent) => {
    if (!enabled) return;
    const move = workItemBoardMoveForKey(event.key);
    if (move) {
      event.preventDefault();
      const nextId = nextWorkItemCardId(orderedIds, keyboardFocusId, move);
      if (nextId !== undefined) setKeyboardFocusId(nextId);
      return;
    }
    if (event.key === "Escape" && keyboardFocusId !== undefined) {
      event.preventDefault();
      setKeyboardFocusId(undefined);
      return;
    }
    if (event.key !== "Enter" || keyboardFocusId === undefined) return;
    // A link or button keeps its own Enter, so the ring never steals the key
    // from the control the person actually focused.
    if (
      event.target instanceof Element &&
      event.target.closest(
        "a, button, summary, [role='button'], [role='menuitem']",
      )
    ) {
      return;
    }
    const item = shownItems.find(
      (candidate) => candidate.id === keyboardFocusId,
    );
    const card = workItemElementById(keyboardFocusId);
    if (!item || !card) return;
    event.preventDefault();
    onPeek(item, card);
  });

  useEffect(() => {
    if (!enabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!isShortcutKeyEvent(event)) return;
      handleKey(event);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [enabled]);

  return enabled ? keyboardFocusId : undefined;
}
