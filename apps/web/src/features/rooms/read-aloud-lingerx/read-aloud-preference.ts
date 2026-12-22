import { useSyncExternalStore } from "react";

import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export const READ_ALOUD_RATES = [1, 1.25, 1.5, 2] as const;

export type ReadAloudRate = (typeof READ_ALOUD_RATES)[number];

export const DEFAULT_READ_ALOUD_RATE: ReadAloudRate = 1;

export const READ_ALOUD_RATE_STORAGE_KEY = "linger.read-aloud.rate.v1";

const READ_ALOUD_RATE_CHANGE_EVENT = "linger:read-aloud-rate-changed";

let fallbackRate: ReadAloudRate = DEFAULT_READ_ALOUD_RATE;

export function isReadAloudRate(value: unknown): value is ReadAloudRate {
  return (
    typeof value === "number" &&
    READ_ALOUD_RATES.some((candidate) => candidate === value)
  );
}

export function formatReadAloudRate(rate: ReadAloudRate): string {
  const formatted = Number.isInteger(rate) ? rate.toFixed(1) : String(rate);
  return `${formatted}\u00d7`;
}

export function nextReadAloudRate(current: ReadAloudRate): ReadAloudRate {
  const index = READ_ALOUD_RATES.indexOf(current);
  if (index === -1) return DEFAULT_READ_ALOUD_RATE;
  return READ_ALOUD_RATES[(index + 1) % READ_ALOUD_RATES.length]!;
}

export function readReadAloudRate(): ReadAloudRate {
  try {
    const raw = window.localStorage.getItem(READ_ALOUD_RATE_STORAGE_KEY);
    if (raw === null) return DEFAULT_READ_ALOUD_RATE;
    const parsed = Number(raw);
    return isReadAloudRate(parsed) ? parsed : DEFAULT_READ_ALOUD_RATE;
  } catch {
    return fallbackRate;
  }
}

export function writeReadAloudRate(next: ReadAloudRate): void {
  if (!isReadAloudRate(next)) return;
  fallbackRate = next;
  try {
    if (next === DEFAULT_READ_ALOUD_RATE) {
      window.localStorage.removeItem(READ_ALOUD_RATE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(READ_ALOUD_RATE_STORAGE_KEY, String(next));
    }
  } catch {
    // Keep operating in restricted or private browser storage contexts.
  }
  notifyPreferenceChange(READ_ALOUD_RATE_CHANGE_EVENT);
}

export function hasReadAloudRate(): boolean {
  try {
    return window.localStorage.getItem(READ_ALOUD_RATE_STORAGE_KEY) !== null;
  } catch {
    return fallbackRate !== DEFAULT_READ_ALOUD_RATE;
  }
}

export function clearReadAloudRate(): void {
  fallbackRate = DEFAULT_READ_ALOUD_RATE;
  try {
    window.localStorage.removeItem(READ_ALOUD_RATE_STORAGE_KEY);
  } catch {
    // Ignore storage removal errors in restricted contexts.
  }
  notifyPreferenceChange(READ_ALOUD_RATE_CHANGE_EVENT);
}

export function subscribeReadAloudRate(listener: () => void): () => void {
  return subscribePreferenceChange(READ_ALOUD_RATE_CHANGE_EVENT, listener);
}

export function useReadAloudRate(): ReadAloudRate {
  return useSyncExternalStore(
    subscribeReadAloudRate,
    readReadAloudRate,
    () => DEFAULT_READ_ALOUD_RATE,
  );
}
