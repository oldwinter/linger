import { useEffect, useState } from "react";

import { desktopPlatform } from "@/app/desktop-shell";
import { isMacLikePlatform } from "@/features/search/search-shortcut";

export function isMacComposerPlatform(): boolean {
  const platform = desktopPlatform();
  if (platform !== undefined) {
    return platform === "darwin";
  }
  return isMacLikePlatform();
}

export function composerQueueShortcutLabel(
  isMac = isMacComposerPlatform(),
): string {
  return isMac ? "⌘↵" : "Ctrl+↵";
}

export function composerQueueModifierLabel(
  isMac = isMacComposerPlatform(),
): string {
  return isMac ? "⌘" : "Ctrl";
}

function isQueueModifierKeyDown(event: KeyboardEvent): boolean {
  if (event.isComposing || event.altKey || event.shiftKey) {
    return false;
  }
  return (
    event.key === "Meta" ||
    event.key === "Control" ||
    event.metaKey ||
    event.ctrlKey
  );
}

function isQueueModifierKeyStillHeld(event: KeyboardEvent): boolean {
  if (event.altKey || event.shiftKey) {
    return false;
  }
  if (event.key === "Meta") {
    return event.ctrlKey;
  }
  if (event.key === "Control") {
    return event.metaKey;
  }
  return event.metaKey || event.ctrlKey;
}

/**
 * Tracks whether Cmd (Meta) or Ctrl (Control) is currently held while the
 * composer is in active follow-up mode so the send button morphs live between
 * Steer (default) and Queue. Always resets on window blur, tab hide, pagehide,
 * contextmenu, idle transition, or unmount so macOS Cmd+Tab never leaves the
 * composer stuck in Queue styling.
 */
export function useComposerQueueModifier(enabled: boolean): boolean {
  const [held, setHeld] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setHeld(false);
      return;
    }

    const reset = () => setHeld(false);
    const onKeyDown = (event: KeyboardEvent) => {
      setHeld(isQueueModifierKeyDown(event));
    };
    const onKeyUp = (event: KeyboardEvent) => {
      setHeld(isQueueModifierKeyStillHeld(event));
    };
    const onVisibilityChange = () => {
      if (document.hidden) {
        setHeld(false);
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", reset);
    window.addEventListener("pagehide", reset);
    window.addEventListener("contextmenu", reset);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      setHeld(false);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", reset);
      window.removeEventListener("pagehide", reset);
      window.removeEventListener("contextmenu", reset);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [enabled]);

  return enabled && held;
}
