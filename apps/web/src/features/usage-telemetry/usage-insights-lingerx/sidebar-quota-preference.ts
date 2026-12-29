import { useSyncExternalStore } from "react";

import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export const SIDEBAR_QUOTA_BADGE_MODES = [
  "off",
  "today_tokens",
  "today_cost",
  "tightest_plan_limit",
] as const;

export type SidebarQuotaBadgeMode = (typeof SIDEBAR_QUOTA_BADGE_MODES)[number];

export const SIDEBAR_QUOTA_BADGE_STORAGE_KEY =
  "lingerx.usage.sidebar-quota-badge.v1";
export const DEFAULT_SIDEBAR_QUOTA_BADGE_MODE: SidebarQuotaBadgeMode = "off";

const SIDEBAR_QUOTA_BADGE_CHANGE_EVENT =
  "lingerx:sidebar-quota-badge-mode-changed";

let fallbackMode: SidebarQuotaBadgeMode = DEFAULT_SIDEBAR_QUOTA_BADGE_MODE;
let useMemoryFallback = false;

export function isSidebarQuotaBadgeMode(
  value: unknown,
): value is SidebarQuotaBadgeMode {
  return (
    value === "off" ||
    value === "today_tokens" ||
    value === "today_cost" ||
    value === "tightest_plan_limit"
  );
}

export function readSidebarQuotaBadgeMode(): SidebarQuotaBadgeMode {
  if (useMemoryFallback) return fallbackMode;
  try {
    const raw = window.localStorage.getItem(SIDEBAR_QUOTA_BADGE_STORAGE_KEY);
    if (isSidebarQuotaBadgeMode(raw)) return raw;
    return DEFAULT_SIDEBAR_QUOTA_BADGE_MODE;
  } catch {
    return fallbackMode;
  }
}

export function writeSidebarQuotaBadgeMode(next: SidebarQuotaBadgeMode): void {
  fallbackMode = next;
  try {
    if (next === DEFAULT_SIDEBAR_QUOTA_BADGE_MODE) {
      window.localStorage.removeItem(SIDEBAR_QUOTA_BADGE_STORAGE_KEY);
    } else {
      window.localStorage.setItem(SIDEBAR_QUOTA_BADGE_STORAGE_KEY, next);
    }
    useMemoryFallback = false;
  } catch {
    useMemoryFallback = true;
  }
  notifyPreferenceChange(SIDEBAR_QUOTA_BADGE_CHANGE_EVENT);
}

export function hasSidebarQuotaBadgePreference(): boolean {
  if (useMemoryFallback) {
    return fallbackMode !== DEFAULT_SIDEBAR_QUOTA_BADGE_MODE;
  }
  try {
    return (
      window.localStorage.getItem(SIDEBAR_QUOTA_BADGE_STORAGE_KEY) !== null
    );
  } catch {
    return fallbackMode !== DEFAULT_SIDEBAR_QUOTA_BADGE_MODE;
  }
}

export function clearSidebarQuotaBadgePreference(): void {
  fallbackMode = DEFAULT_SIDEBAR_QUOTA_BADGE_MODE;
  useMemoryFallback = false;
  try {
    window.localStorage.removeItem(SIDEBAR_QUOTA_BADGE_STORAGE_KEY);
  } catch {
    useMemoryFallback = true;
  }
  notifyPreferenceChange(SIDEBAR_QUOTA_BADGE_CHANGE_EVENT);
}

export function subscribeSidebarQuotaBadgeMode(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(SIDEBAR_QUOTA_BADGE_CHANGE_EVENT, listener);
}

export function useSidebarQuotaBadgeMode(): SidebarQuotaBadgeMode {
  return useSyncExternalStore(
    subscribeSidebarQuotaBadgeMode,
    readSidebarQuotaBadgeMode,
    () => DEFAULT_SIDEBAR_QUOTA_BADGE_MODE,
  );
}
