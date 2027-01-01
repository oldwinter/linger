import { useSyncExternalStore } from "react";

import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  registerAccountPreferenceCleaner,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";
import { createPreferenceStorage } from "@/lib/preference-storage";

export type ArrivalNotificationPosition = "top-right" | "bottom";

export const ARRIVAL_NOTIFICATION_POSITIONS = [
  "top-right",
  "bottom",
] as const satisfies readonly ArrivalNotificationPosition[];

export const DEFAULT_ARRIVAL_NOTIFICATION_POSITION: ArrivalNotificationPosition =
  "top-right";

const STORAGE_PREFIX =
  ACCOUNT_PREFERENCE_KEY_PREFIXES.arrivalNotificationPosition;
const POSITION_CHANGED_EVENT = "lingerx:arrival-notification-position-changed";

let storage = createPreferenceStorage(() => window.localStorage);

function storageKey(accountId?: string): string {
  return `${STORAGE_PREFIX}${accountId || "default"}`;
}

export function isArrivalNotificationPosition(
  value: unknown,
): value is ArrivalNotificationPosition {
  return value === "top-right" || value === "bottom";
}

export function parseArrivalNotificationPosition(
  value: unknown,
): ArrivalNotificationPosition {
  return isArrivalNotificationPosition(value)
    ? value
    : DEFAULT_ARRIVAL_NOTIFICATION_POSITION;
}

export function readArrivalNotificationPosition(
  accountId?: string,
): ArrivalNotificationPosition {
  if (typeof window === "undefined") {
    return DEFAULT_ARRIVAL_NOTIFICATION_POSITION;
  }
  return parseArrivalNotificationPosition(storage.read(storageKey(accountId)));
}

export function writeArrivalNotificationPosition(
  accountId: string | undefined,
  next: ArrivalNotificationPosition,
): void {
  if (!isArrivalNotificationPosition(next) || typeof window === "undefined") {
    return;
  }
  storage.write(storageKey(accountId), next);
  notifyPreferenceChange(POSITION_CHANGED_EVENT);
}

export function clearArrivalNotificationPosition(accountId?: string): void {
  if (typeof window === "undefined") return;
  storage.write(storageKey(accountId), null);
  notifyPreferenceChange(POSITION_CHANGED_EVENT);
}

export function clearArrivalNotificationPositions(): void {
  if (typeof window === "undefined") return;
  storage.clear(STORAGE_PREFIX);
  notifyPreferenceChange(POSITION_CHANGED_EVENT);
}

registerAccountPreferenceCleaner(() => {
  clearArrivalNotificationPositions();
});

export function subscribeArrivalNotificationPosition(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(POSITION_CHANGED_EVENT, listener);
}

/**
 * In-app Another Me arrival notification placement for this Account in this
 * browser. Defaults to `"top-right"` and falls back safely on invalid storage.
 */
export function useArrivalNotificationPosition(
  accountId?: string,
): ArrivalNotificationPosition {
  return useSyncExternalStore(
    subscribeArrivalNotificationPosition,
    () => readArrivalNotificationPosition(accountId),
    () => DEFAULT_ARRIVAL_NOTIFICATION_POSITION,
  );
}

if (import.meta.env.MODE === "test") {
  (globalThis as { [key: symbol]: Set<() => void> | undefined })[
    Symbol.for("linger.test.resetRegistry")
  ]?.add(() => {
    storage = createPreferenceStorage(() => window.localStorage);
  });
}
