import { useSyncExternalStore } from "react";

import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export type SendShortcutMode = "enter" | "mod-enter";

export interface FocusSheetSelection {
  readonly start: number;
  readonly end: number;
}

export const DEFAULT_SEND_SHORTCUT_MODE: SendShortcutMode = "enter";

export const SEND_SHORTCUT_STORAGE_KEY = "lingerx.chat-ux.send-shortcut.v1";

const SEND_SHORTCUT_CHANGE_EVENT = "lingerx:send-shortcut-preference-changed";

let fallbackSendShortcutMode: SendShortcutMode = DEFAULT_SEND_SHORTCUT_MODE;
let useMemoryFallback = false;

export function isSendShortcutMode(value: unknown): value is SendShortcutMode {
  return value === "enter" || value === "mod-enter";
}

export function readSendShortcutMode(): SendShortcutMode {
  if (useMemoryFallback) {
    return fallbackSendShortcutMode;
  }
  try {
    const raw = window.localStorage.getItem(SEND_SHORTCUT_STORAGE_KEY);
    return isSendShortcutMode(raw) ? raw : DEFAULT_SEND_SHORTCUT_MODE;
  } catch {
    useMemoryFallback = true;
    return fallbackSendShortcutMode;
  }
}

export function writeSendShortcutMode(next: SendShortcutMode): void {
  if (!isSendShortcutMode(next)) return;
  fallbackSendShortcutMode = next;
  try {
    if (next === DEFAULT_SEND_SHORTCUT_MODE) {
      window.localStorage.removeItem(SEND_SHORTCUT_STORAGE_KEY);
    } else {
      window.localStorage.setItem(SEND_SHORTCUT_STORAGE_KEY, next);
    }
    useMemoryFallback = false;
  } catch {
    // Keep toggling reliably in restricted or read-only browser storage contexts.
    useMemoryFallback = true;
  }
  notifyPreferenceChange(SEND_SHORTCUT_CHANGE_EVENT);
}

export function toggleSendShortcutMode(): SendShortcutMode {
  const next: SendShortcutMode =
    readSendShortcutMode() === "enter" ? "mod-enter" : "enter";
  writeSendShortcutMode(next);
  return next;
}

export function hasSendShortcutPreference(): boolean {
  if (useMemoryFallback) {
    return fallbackSendShortcutMode !== DEFAULT_SEND_SHORTCUT_MODE;
  }
  try {
    return window.localStorage.getItem(SEND_SHORTCUT_STORAGE_KEY) !== null;
  } catch {
    return fallbackSendShortcutMode !== DEFAULT_SEND_SHORTCUT_MODE;
  }
}

export function clearSendShortcutPreference(): void {
  fallbackSendShortcutMode = DEFAULT_SEND_SHORTCUT_MODE;
  useMemoryFallback = false;
  try {
    window.localStorage.removeItem(SEND_SHORTCUT_STORAGE_KEY);
  } catch {
    // Keep memory fallback active so read-only storage cannot re-read a stale value.
    useMemoryFallback = true;
  }
  notifyPreferenceChange(SEND_SHORTCUT_CHANGE_EVENT);
}

export function subscribeSendShortcutPreference(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(SEND_SHORTCUT_CHANGE_EVENT, listener);
}

export function useSendShortcutMode(): SendShortcutMode {
  return useSyncExternalStore(
    subscribeSendShortcutPreference,
    readSendShortcutMode,
    () => DEFAULT_SEND_SHORTCUT_MODE,
  );
}

export function formatModEnterLabel(isMac: boolean): string {
  return isMac ? "⌘↵" : "Ctrl+Enter";
}

export function formatSendShortcutKey(
  mode: SendShortcutMode,
  isMac: boolean,
): string {
  return mode === "enter" ? "Enter" : formatModEnterLabel(isMac);
}

export function formatSendShortcutCompactKey(
  mode: SendShortcutMode,
  isMac: boolean,
): string {
  if (mode === "enter") {
    return "Enter";
  }
  return isMac ? "⌘↵" : "Ctrl+↵";
}

export function formatNewlineShortcutKey(mode: SendShortcutMode): string {
  return mode === "enter" ? "Shift+Enter" : "Enter";
}

export function formatExpandWritingShortcut(isMac: boolean): string {
  return isMac ? "⌘⇧E" : "Ctrl+Shift+E";
}

export function sendShortcutAriaKeyShortcuts(mode: SendShortcutMode): string {
  return mode === "enter" ? "Enter" : "Meta+Enter Control+Enter";
}

export function hasOpenForegroundModal(): boolean {
  if (typeof document === "undefined") {
    return false;
  }
  return (
    document.querySelector(
      '[aria-modal="true"]:not([hidden]), dialog[open]:not([hidden])',
    ) !== null
  );
}

export type ComposerEnterAction = "ignore" | "send" | "queue";

/**
 * Decides whether a non-IME Enter keydown should send, queue, or pass through
 * to insert a newline under the active send-shortcut preference.
 */
export function resolveComposerEnterAction(
  event: {
    altKey: boolean;
    ctrlKey: boolean;
    key: string;
    metaKey: boolean;
    shiftKey: boolean;
  },
  mode: SendShortcutMode,
  agentWorking: boolean,
): ComposerEnterAction {
  if (event.key !== "Enter") {
    return "ignore";
  }
  if (mode === "mod-enter") {
    if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
      return "send";
    }
    return "ignore";
  }
  if (event.shiftKey || event.altKey) {
    return "ignore";
  }
  if (agentWorking && (event.metaKey || event.ctrlKey)) {
    return "queue";
  }
  return "send";
}
