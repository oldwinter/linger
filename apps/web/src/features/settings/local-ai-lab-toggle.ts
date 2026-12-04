import { useSyncExternalStore } from "react";

export const LOCAL_AI_LAB_STORAGE_KEY = "linger.settings.local_ai_lab";

export const LOCAL_AI_LAB_PATHS = [
  "local-arena",
  "privacy-router",
  "ambient-recall",
  "voice-companion",
  "model-arena",
] as const;

const listeners = new Set<() => void>();

function readStoredEnabled(): boolean {
  try {
    return localStorage.getItem(LOCAL_AI_LAB_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

let enabled = readStoredEnabled();

function emitChange(): void {
  for (const listener of listeners) listener();
}

export function isLocalAiLabPath(pathname: string): boolean {
  return LOCAL_AI_LAB_PATHS.some((segment) =>
    pathname.endsWith(`/settings/${segment}`),
  );
}

export function getLocalAiLabEnabled(): boolean {
  return enabled;
}

export function setLocalAiLabEnabled(next: boolean): void {
  if (enabled === next) return;
  enabled = next;
  try {
    if (next) {
      localStorage.setItem(LOCAL_AI_LAB_STORAGE_KEY, "1");
    } else {
      localStorage.removeItem(LOCAL_AI_LAB_STORAGE_KEY);
    }
  } catch {
    // Keep the toggle in memory when browser storage is unavailable.
  }
  emitChange();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useLocalAiLabEnabled(): boolean {
  return useSyncExternalStore(
    subscribe,
    getLocalAiLabEnabled,
    getLocalAiLabEnabled,
  );
}

/** Resets Local AI Lab sidebar disclosure state between unit tests. */
export function resetLocalAiLabEnabledForTest(): void {
  enabled = readStoredEnabled();
  emitChange();
}
