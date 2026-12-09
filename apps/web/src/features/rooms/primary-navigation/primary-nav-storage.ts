import { useCallback, useEffect, useState } from "react";

import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  removePreferenceKeys,
  storedPreferenceKeys,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

import {
  DEFAULT_PRIMARY_NAV_PREFERENCES,
  isDefaultPrimaryNavPreferences,
  normalizePrimaryNavPreferences,
  type PrimaryNavPreferences,
} from "./primary-nav-registry";

const PREFERENCE_PREFIX = ACCOUNT_PREFERENCE_KEY_PREFIXES.primaryNavigation;
const PREFERENCE_CHANGED_EVENT = "primary-navigation-preferences-changed";

// In-memory fallback used when `localStorage` is blocked or over quota so
// preference updates survive subscriber refreshes within the current session.
const memoryFallbackPreferences = new Map<string, PrimaryNavPreferences>();

function storageKey(accountId: string | undefined): string {
  return `${PREFERENCE_PREFIX}${accountId?.trim() || "default"}`;
}

export function readPrimaryNavPreferences(
  accountId: string | undefined,
): PrimaryNavPreferences {
  const key = storageKey(accountId);
  const fallback = memoryFallbackPreferences.get(key);
  if (fallback) return fallback;
  if (typeof window === "undefined") {
    return DEFAULT_PRIMARY_NAV_PREFERENCES;
  }
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return DEFAULT_PRIMARY_NAV_PREFERENCES;
    return normalizePrimaryNavPreferences(JSON.parse(raw));
  } catch {
    return DEFAULT_PRIMARY_NAV_PREFERENCES;
  }
}

export function writePrimaryNavPreferences(
  accountId: string | undefined,
  preferences: PrimaryNavPreferences,
): void {
  const key = storageKey(accountId);
  const normalized = normalizePrimaryNavPreferences(preferences);
  const isDefault = isDefaultPrimaryNavPreferences(normalized);
  try {
    if (isDefault) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(normalized));
    }
    memoryFallbackPreferences.delete(key);
  } catch {
    // Blocked or full storage degrades to in-memory state for this session.
    if (isDefault) {
      memoryFallbackPreferences.delete(key);
    } else {
      memoryFallbackPreferences.set(key, normalized);
    }
  }
  notifyPreferenceChange(PREFERENCE_CHANGED_EVENT);
}

export function resetPrimaryNavPreferences(
  accountId: string | undefined,
): void {
  writePrimaryNavPreferences(accountId, DEFAULT_PRIMARY_NAV_PREFERENCES);
}

export function hasPrimaryNavPreferences(): boolean {
  return (
    memoryFallbackPreferences.size > 0 ||
    storedPreferenceKeys([PREFERENCE_PREFIX]).length > 0
  );
}

export function clearPrimaryNavPreferences(): void {
  memoryFallbackPreferences.clear();
  removePreferenceKeys([PREFERENCE_PREFIX]);
  notifyPreferenceChange(PREFERENCE_CHANGED_EVENT);
}

export function subscribePrimaryNavPreferences(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(PREFERENCE_CHANGED_EVENT, listener);
}

export function usePrimaryNavPreferences(accountId: string | undefined): {
  preferences: PrimaryNavPreferences;
  resetPreferences: () => void;
  updatePreferences: (
    updater:
      | PrimaryNavPreferences
      | ((current: PrimaryNavPreferences) => PrimaryNavPreferences),
  ) => void;
} {
  const [state, setState] = useState<{
    accountId: string | undefined;
    value: PrimaryNavPreferences;
  }>(() => ({
    accountId,
    value: readPrimaryNavPreferences(accountId),
  }));

  const preferences =
    state.accountId === accountId
      ? state.value
      : readPrimaryNavPreferences(accountId);

  useEffect(() => {
    const refresh = () => {
      setState({
        accountId,
        value: readPrimaryNavPreferences(accountId),
      });
    };
    refresh();
    return subscribePrimaryNavPreferences(refresh);
  }, [accountId]);

  const updatePreferences = useCallback(
    (
      updater:
        | PrimaryNavPreferences
        | ((current: PrimaryNavPreferences) => PrimaryNavPreferences),
    ) => {
      const current = readPrimaryNavPreferences(accountId);
      const next = normalizePrimaryNavPreferences(
        typeof updater === "function" ? updater(current) : updater,
      );
      setState({ accountId, value: next });
      writePrimaryNavPreferences(accountId, next);
    },
    [accountId],
  );

  const resetPreferences = useCallback(() => {
    setState({ accountId, value: DEFAULT_PRIMARY_NAV_PREFERENCES });
    resetPrimaryNavPreferences(accountId);
  }, [accountId]);

  return {
    preferences,
    resetPreferences,
    updatePreferences,
  };
}
