import { useSyncExternalStore } from "react";

export const POWER_SAVING_STORAGE_KEY = "linger.power-saving.v1";

const listeners = new Set<() => void>();
let currentEnabled: boolean = readStoredPowerSavingMode();
let cleanupRuntime: (() => void) | undefined;

function parseStoredValue(raw: string | null): boolean {
  return raw === "on" || raw === "true" || raw === "1";
}

export function readStoredPowerSavingMode(): boolean {
  try {
    return parseStoredValue(localStorage.getItem(POWER_SAVING_STORAGE_KEY));
  } catch {
    return false;
  }
}

function writeStoredPowerSavingMode(enabled: boolean): void {
  try {
    if (enabled) {
      localStorage.setItem(POWER_SAVING_STORAGE_KEY, "on");
    } else {
      localStorage.removeItem(POWER_SAVING_STORAGE_KEY);
    }
  } catch {
    // Keep session preference in memory when browser storage is unavailable.
  }
}

function applyPowerSavingToDocument(enabled: boolean): void {
  if (typeof document === "undefined") return;
  if (enabled) {
    document.documentElement.dataset.powerSaving = "on";
  } else {
    delete document.documentElement.dataset.powerSaving;
  }
}

function commitPowerSaving(next: boolean): void {
  applyPowerSavingToDocument(next);
  if (currentEnabled === next) return;
  currentEnabled = next;
  for (const listener of listeners) listener();
}

export function getPowerSavingMode(): boolean {
  return currentEnabled;
}

export function setPowerSavingMode(enabled: boolean): void {
  writeStoredPowerSavingMode(enabled);
  commitPowerSaving(enabled);
}

export function subscribeToPowerSavingMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function initPowerSavingMode(): void {
  const stored = readStoredPowerSavingMode();
  commitPowerSaving(stored);
  if (typeof window === "undefined" || cleanupRuntime) return;

  const handleStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== POWER_SAVING_STORAGE_KEY) return;
    commitPowerSaving(readStoredPowerSavingMode());
  };
  window.addEventListener("storage", handleStorage);
  cleanupRuntime = () => {
    window.removeEventListener("storage", handleStorage);
  };
}

export function usePowerSavingMode(): boolean {
  return useSyncExternalStore(
    subscribeToPowerSavingMode,
    getPowerSavingMode,
    () => false,
  );
}

/** Resets runtime listeners and state between unit tests. */
export function resetPowerSavingModeForTest(): void {
  cleanupRuntime?.();
  cleanupRuntime = undefined;
  currentEnabled = false;
  if (typeof document !== "undefined") {
    delete document.documentElement.dataset.powerSaving;
  }
  for (const listener of listeners) listener();
}
