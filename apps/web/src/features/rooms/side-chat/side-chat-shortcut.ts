import { useEffect, useEffectEvent } from "react";

import { isMacLikePlatform } from "@/features/search/search-shortcut";

const openOverlaySelector =
  "dialog[open], [role='menu'], [role='listbox'], [role='alertdialog'], [role='dialog']:not(dialog)";

/** Label for the new Side Chat shortcut; Mac keyboards read ⌘⌥S, others Ctrl Alt S. */
export function sideChatShortcutLabel(): string {
  return isMacLikePlatform() ? "⌘⌥S" : "Ctrl Alt S";
}

/**
 * Cmd/Ctrl+Alt+S opens a new parallel Side Chat from a Direct Room or one of
 * its Side Chats. Skips when IME composition is in flight or a dialog/menu is open.
 */
export function isSideChatShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    return false;
  }
  if (!(event.metaKey || event.ctrlKey) || !event.altKey || event.shiftKey) {
    return false;
  }
  const matchesS = event.code === "KeyS" || event.key.toLowerCase() === "s";
  if (!matchesS) return false;
  return !document.querySelector(openOverlaySelector);
}

export function useSideChatShortcut(
  onCreate: () => void,
  options?: { enabled?: boolean },
): void {
  const enabled = options?.enabled ?? true;
  const trigger = useEffectEvent(onCreate);
  useEffect(() => {
    if (!enabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!isSideChatShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      trigger();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled]);
}
