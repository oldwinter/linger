import { useCallback, useState, useSyncExternalStore } from "react";

import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export const CODE_WRAP_STORAGE_KEY = "lingerx.chat-ux.code-wrap.v1";
export const DEFAULT_CODE_WRAP = false;

const CODE_WRAP_CHANGE_EVENT = "lingerx:code-wrap-preference-changed";

let fallbackCodeWrap = DEFAULT_CODE_WRAP;
let useMemoryFallback = false;
let clearEpoch = 0;

export function readCodeWrapPreference(): boolean {
  if (useMemoryFallback) return fallbackCodeWrap;
  try {
    const raw = window.localStorage.getItem(CODE_WRAP_STORAGE_KEY);
    if (raw === "true") return true;
    if (raw === "false") return false;
    return DEFAULT_CODE_WRAP;
  } catch {
    return fallbackCodeWrap;
  }
}

export function writeCodeWrapPreference(next: boolean): void {
  fallbackCodeWrap = next;
  try {
    if (next === DEFAULT_CODE_WRAP) {
      window.localStorage.removeItem(CODE_WRAP_STORAGE_KEY);
    } else {
      window.localStorage.setItem(CODE_WRAP_STORAGE_KEY, "true");
    }
    useMemoryFallback = false;
  } catch {
    // Keep toggling reliably in restricted or private storage contexts.
    useMemoryFallback = true;
  }
  notifyPreferenceChange(CODE_WRAP_CHANGE_EVENT);
}

export function hasCodeWrapPreference(): boolean {
  if (useMemoryFallback) return fallbackCodeWrap !== DEFAULT_CODE_WRAP;
  try {
    return window.localStorage.getItem(CODE_WRAP_STORAGE_KEY) !== null;
  } catch {
    return fallbackCodeWrap !== DEFAULT_CODE_WRAP;
  }
}

export function clearCodeWrapPreference(): void {
  fallbackCodeWrap = DEFAULT_CODE_WRAP;
  useMemoryFallback = false;
  clearEpoch += 1;
  try {
    window.localStorage.removeItem(CODE_WRAP_STORAGE_KEY);
  } catch {
    // Keep memory fallback active so read-only storage cannot re-read a stale value.
    useMemoryFallback = true;
  }
  notifyPreferenceChange(CODE_WRAP_CHANGE_EVENT);
}

export function subscribeCodeWrapPreference(listener: () => void): () => void {
  return subscribePreferenceChange(CODE_WRAP_CHANGE_EVENT, listener);
}

function readClearEpoch(): number {
  return clearEpoch;
}

export function useCodeWrapPreference(): boolean {
  return useSyncExternalStore(
    subscribeCodeWrapPreference,
    readCodeWrapPreference,
    () => DEFAULT_CODE_WRAP,
  );
}

interface BlockWrapOverride {
  readonly epoch: number;
  readonly value: boolean;
}

/**
 * Two-layer code wrap state:
 * 1. Global default preference (`lingerx.chat-ux.code-wrap.v1`) synchronized
 *    via `useSyncExternalStore`, resilient to `localStorage` `SecurityError`.
 * 2. Per-block override so toggling one block persists the preference while
 *    preserving an explicit override on sibling blocks already toggled.
 */
export function useCodeBlockWrap(): {
  readonly isWrapped: boolean;
  readonly toggleWrap: () => void;
} {
  const globalWrapped = useCodeWrapPreference();
  const epoch = useSyncExternalStore(
    subscribeCodeWrapPreference,
    readClearEpoch,
    () => 0,
  );
  const [override, setOverride] = useState<BlockWrapOverride | null>(null);
  const activeOverride =
    override !== null && override.epoch === epoch ? override.value : null;
  const isWrapped = activeOverride ?? globalWrapped;

  const toggleWrap = useCallback(() => {
    const next = !isWrapped;
    setOverride({ epoch, value: next });
    writeCodeWrapPreference(next);
  }, [epoch, isWrapped]);

  return { isWrapped, toggleWrap };
}
