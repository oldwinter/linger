import { useEffect, useEffectEvent } from "react";

import { isMacLikePlatform } from "@/features/search/search-shortcut";

const openOverlaySelector =
  "dialog[open], [role='menu'], [role='listbox'], [role='alertdialog'], [role='dialog']:not(dialog)";

/** Label for the /btw Side Cabin shortcut; Mac keyboards read Cmd+Opt+B, others Ctrl Alt B. */
export function btwCabinShortcutLabel(): string {
  return isMacLikePlatform() ? "⌘⌥B" : "Ctrl Alt B";
}

/**
 * Cmd/Ctrl+Alt+B toggles the in-place /btw Side Cabin from a Direct or Group Room.
 * Skips when IME composition is in flight or a modal dialog/menu is open.
 */
export function isBtwCabinShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.isComposing || event.keyCode === 229) {
    return false;
  }
  if (!(event.metaKey || event.ctrlKey) || !event.altKey || event.shiftKey) {
    return false;
  }
  const matchesB = event.code === "KeyB" || event.key.toLowerCase() === "b";
  if (!matchesB) return false;
  return !document.querySelector(openOverlaySelector);
}

export function useBtwCabinShortcut(
  onToggle: () => void,
  options?: { enabled?: boolean },
): void {
  const enabled = options?.enabled ?? true;
  const trigger = useEffectEvent(onToggle);
  useEffect(() => {
    if (!enabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (!isBtwCabinShortcut(event)) return;
      event.preventDefault();
      event.stopPropagation();
      trigger();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled]);
}
