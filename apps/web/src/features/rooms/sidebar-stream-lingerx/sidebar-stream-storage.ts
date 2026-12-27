import { useCallback, useMemo, useState, useSyncExternalStore } from "react";

import {
  ACCOUNT_PREFERENCE_KEY_PREFIXES,
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";
import { createPreferenceStorage } from "@/lib/preference-storage";

import { clearFolderNeedsYouCursors } from "./folder-needs-you";

const PREFERENCE_PREFIX =
  ACCOUNT_PREFERENCE_KEY_PREFIXES.sidebarStreamPreferences;
const SIDEBAR_STREAM_CHANGED = "lingerx-sidebar-stream-changed";
const MAX_HIDDEN_SECTION_IDS = 100;

export type SidebarViewMode = "default" | "status";

export const BUILTIN_VISIBILITY_SECTION_IDS = [
  "running",
  "pinned",
  "groups",
  "agents",
  "snoozed",
  "archived",
] as const;

export type BuiltinVisibilitySectionId =
  (typeof BUILTIN_VISIBILITY_SECTION_IDS)[number];

export interface SidebarStreamPreferences {
  readonly viewMode: SidebarViewMode;
  readonly hiddenSectionIds: readonly string[];
}

export const DEFAULT_SIDEBAR_STREAM_PREFERENCES: SidebarStreamPreferences = {
  hiddenSectionIds: [],
  viewMode: "default",
};

export function isSidebarViewMode(value: unknown): value is SidebarViewMode {
  return value === "default" || value === "status";
}

const RESERVED_SECTION_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function uniqueSectionIds(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed || RESERVED_SECTION_KEYS.has(trimmed) || seen.has(trimmed)) {
      continue;
    }
    if (result.length >= MAX_HIDDEN_SECTION_IDS) break;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

export function normalizeSidebarStreamPreferences(
  raw: unknown,
): SidebarStreamPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return DEFAULT_SIDEBAR_STREAM_PREFERENCES;
  }
  const record = raw as Record<string, unknown>;
  const viewMode: SidebarViewMode = isSidebarViewMode(record.viewMode)
    ? record.viewMode
    : "default";
  const hiddenSectionIds = uniqueSectionIds(record.hiddenSectionIds);
  if (viewMode === "default" && hiddenSectionIds.length === 0) {
    return DEFAULT_SIDEBAR_STREAM_PREFERENCES;
  }
  return {
    hiddenSectionIds,
    viewMode,
  };
}

export function isDefaultSidebarStreamPreferences(
  preferences: SidebarStreamPreferences,
): boolean {
  return (
    preferences.viewMode === "default" &&
    preferences.hiddenSectionIds.length === 0
  );
}

function preferenceScopeKey(
  accountId: string | undefined,
  tenantId: string | undefined,
): string | null {
  const normalizedTenant = tenantId?.trim();
  if (!normalizedTenant) return null;
  const normalizedAccount = accountId?.trim() || "local";
  return `${normalizedAccount}:${normalizedTenant}`;
}

function storageKey(
  accountId: string | undefined,
  tenantId: string | undefined,
): string | null {
  const scope = preferenceScopeKey(accountId, tenantId);
  return scope ? `${PREFERENCE_PREFIX}${scope}` : null;
}

const storage = createPreferenceStorage(() => window.localStorage);

function parsePreferences(raw: string | null): SidebarStreamPreferences {
  if (raw === null) return DEFAULT_SIDEBAR_STREAM_PREFERENCES;
  try {
    return normalizeSidebarStreamPreferences(JSON.parse(raw));
  } catch {
    return DEFAULT_SIDEBAR_STREAM_PREFERENCES;
  }
}

export function readSidebarStreamPreferences(
  accountId: string | undefined,
  tenantId: string | undefined,
): SidebarStreamPreferences {
  const key = storageKey(accountId, tenantId);
  return parsePreferences(key ? storage.read(key) : null);
}

export function writeSidebarStreamPreferences(
  accountId: string | undefined,
  tenantId: string | undefined,
  preferences: SidebarStreamPreferences,
): boolean {
  const key = storageKey(accountId, tenantId);
  if (!key) return false;
  const normalized = normalizeSidebarStreamPreferences(preferences);
  const persisted = storage.write(
    key,
    isDefaultSidebarStreamPreferences(normalized)
      ? null
      : JSON.stringify(normalized),
  );
  notifyPreferenceChange(SIDEBAR_STREAM_CHANGED);
  return persisted;
}

export function hasSidebarStreamPreferences(): boolean {
  return storage.hasAny(PREFERENCE_PREFIX);
}

export function clearSidebarStreamPreferences(): void {
  storage.clear(PREFERENCE_PREFIX);
  clearFolderNeedsYouCursors();
  notifyPreferenceChange(SIDEBAR_STREAM_CHANGED);
}

export function subscribeSidebarStreamPreferences(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(SIDEBAR_STREAM_CHANGED, listener);
}

export function toggleHiddenSectionId(
  preferences: SidebarStreamPreferences,
  sectionId: string,
): SidebarStreamPreferences {
  const trimmed = sectionId.trim();
  if (!trimmed || RESERVED_SECTION_KEYS.has(trimmed)) return preferences;
  const exists = preferences.hiddenSectionIds.includes(trimmed);
  const nextHidden = exists
    ? preferences.hiddenSectionIds.filter((id) => id !== trimmed)
    : [...preferences.hiddenSectionIds, trimmed];
  return normalizeSidebarStreamPreferences({
    ...preferences,
    hiddenSectionIds: nextHidden,
  });
}

export function useSidebarStreamPreferences(
  accountId: string | undefined,
  tenantId: string | undefined,
) {
  const key = storageKey(accountId, tenantId);
  const raw = useSyncExternalStore(
    subscribeSidebarStreamPreferences,
    () => (key ? storage.read(key) : null),
    () => null,
  );
  const saved = useMemo(() => parsePreferences(raw), [raw]);
  const [unscoped, setUnscoped] = useState(DEFAULT_SIDEBAR_STREAM_PREFERENCES);
  if (key && unscoped !== DEFAULT_SIDEBAR_STREAM_PREFERENCES) {
    setUnscoped(DEFAULT_SIDEBAR_STREAM_PREFERENCES);
  }

  const updatePreferences = useCallback(
    (
      updater: (current: SidebarStreamPreferences) => SidebarStreamPreferences,
    ) => {
      if (!key) {
        setUnscoped((current) =>
          normalizeSidebarStreamPreferences(updater(current)),
        );
        return;
      }
      writeSidebarStreamPreferences(
        accountId,
        tenantId,
        updater(readSidebarStreamPreferences(accountId, tenantId)),
      );
    },
    [accountId, key, tenantId],
  );

  const setViewMode = useCallback(
    (viewMode: SidebarViewMode) => {
      updatePreferences((current) => ({
        ...current,
        viewMode,
      }));
    },
    [updatePreferences],
  );

  const toggleSectionVisibility = useCallback(
    (sectionId: string) => {
      updatePreferences((current) => toggleHiddenSectionId(current, sectionId));
    },
    [updatePreferences],
  );

  const resetHiddenSections = useCallback(() => {
    updatePreferences((current) => ({
      ...current,
      hiddenSectionIds: [],
    }));
  }, [updatePreferences]);

  return {
    preferences: key ? saved : unscoped,
    resetHiddenSections,
    setViewMode,
    toggleSectionVisibility,
  } as const;
}
