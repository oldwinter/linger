import { useEffect, useEffectEvent } from "react";

import { isMacLikePlatform } from "@/features/search/search-shortcut";

/** Label for the Action Center shortcut; Mac keyboards read ⌘., others Ctrl . */
export function actionCenterShortcutLabel(): string {
  return isMacLikePlatform() ? "⌘." : "Ctrl .";
}

/**
 * Cmd/Ctrl+. toggles the Action Center drawer from anywhere outside editable
 * fields and unrelated dialogs. An IME composition in flight keeps the keystroke.
 */
export function isActionCenterShortcut(event: KeyboardEvent): boolean {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) {
    return false;
  }
  if (event.isComposing || event.keyCode === 229) return false;
  return event.key === "." || event.code === "Period";
}

export function useActionCenterShortcut(
  onToggle: () => void,
  options?: {
    canTrigger?: (event: KeyboardEvent) => boolean;
    enabled?: boolean;
  },
): void {
  const enabled = options?.enabled ?? true;
  const toggle = useEffectEvent(onToggle);
  const canTrigger = useEffectEvent(
    (event: KeyboardEvent) => options?.canTrigger?.(event) ?? true,
  );
  useEffect(() => {
    if (!enabled) return;
    function onKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      if (!isActionCenterShortcut(event)) return;
      if (!canTrigger(event)) return;
      event.preventDefault();
      event.stopPropagation();
      toggle();
    }
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [enabled]);
}
