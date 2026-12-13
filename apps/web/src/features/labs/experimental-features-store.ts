import { useCallback, useMemo, useSyncExternalStore } from "react";

import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

import {
  EXPERIMENTAL_FEATURE_IDS,
  isExperimentalFeatureId,
  type ExperimentalFeatureId,
} from "./experimental-features";

export const EXPERIMENTAL_FEATURES_STORAGE_PREFIX = "linger.labs.v1:";
const EXPERIMENTAL_FEATURES_CHANGE_EVENT = "linger:labs-changed";
const FALLBACK_ACCOUNT_SCOPE = "default";

export type ExperimentalFeaturesMap = Readonly<
  Record<ExperimentalFeatureId, boolean>
>;

interface StoredExperimentalFeaturesPayload {
  readonly version: 1;
  readonly enabled: Record<string, boolean>;
}

const EMPTY_ENABLED_MAP: ExperimentalFeaturesMap = Object.freeze(
  Object.fromEntries(
    EXPERIMENTAL_FEATURE_IDS.map((id) => [id, false]),
  ) as Record<ExperimentalFeatureId, boolean>,
);

export function experimentalFeaturesStorageKey(accountId?: string): string {
  const normalized = accountId?.trim() || FALLBACK_ACCOUNT_SCOPE;
  return `${EXPERIMENTAL_FEATURES_STORAGE_PREFIX}${encodeURIComponent(normalized)}`;
}

function readRawRecord(raw: string | null): Record<string, boolean> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const enabled = Reflect.get(parsed, "enabled");
    if (!enabled || typeof enabled !== "object" || Array.isArray(enabled)) {
      return {};
    }
    const result: Record<string, boolean> = {};
    for (const [key, value] of Object.entries(
      enabled as Record<string, unknown>,
    )) {
      if (typeof value === "boolean") {
        result[key] = value;
      }
    }
    return result;
  } catch {
    return {};
  }
}

export function parseExperimentalFeatures(
  raw: string | null,
): ExperimentalFeaturesMap {
  if (!raw) return EMPTY_ENABLED_MAP;
  const record = readRawRecord(raw);
  let anyEnabled = false;
  const next = { ...EMPTY_ENABLED_MAP } as Record<
    ExperimentalFeatureId,
    boolean
  >;
  for (const id of EXPERIMENTAL_FEATURE_IDS) {
    if (record[id] === true) {
      next[id] = true;
      anyEnabled = true;
    }
  }
  return anyEnabled ? next : EMPTY_ENABLED_MAP;
}

export function readRawExperimentalFeatures(accountId?: string): string | null {
  try {
    return window.localStorage.getItem(
      experimentalFeaturesStorageKey(accountId),
    );
  } catch {
    return null;
  }
}

export function readExperimentalFeatures(
  accountId?: string,
): ExperimentalFeaturesMap {
  return parseExperimentalFeatures(readRawExperimentalFeatures(accountId));
}

function writeRawRecord(
  accountId: string | undefined,
  record: Record<string, boolean>,
): boolean {
  const key = experimentalFeaturesStorageKey(accountId);
  const enabled: Record<string, boolean> = {};
  for (const [id, value] of Object.entries(record)) {
    if (value) enabled[id] = true;
  }
  const payload: StoredExperimentalFeaturesPayload = {
    version: 1,
    enabled,
  };
  try {
    if (Object.keys(enabled).length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(payload));
    }
    notifyPreferenceChange(EXPERIMENTAL_FEATURES_CHANGE_EVENT);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sets one experimental feature flag for the given account while preserving any
 * unknown future feature IDs already stored in the payload.
 */
export function setExperimentalFeatureEnabled(
  accountId: string | undefined,
  id: ExperimentalFeatureId,
  enabled: boolean,
): boolean {
  const current = readRawRecord(readRawExperimentalFeatures(accountId));
  if (enabled) {
    current[id] = true;
  } else {
    delete current[id];
  }
  return writeRawRecord(accountId, current);
}

/**
 * Turns off all known experimental features for the given account and returns
 * the list of IDs that were previously enabled so callers can offer Undo.
 */
export function disableAllExperimentalFeatures(
  accountId?: string,
): readonly ExperimentalFeatureId[] {
  const current = readRawRecord(readRawExperimentalFeatures(accountId));
  const previouslyEnabled: ExperimentalFeatureId[] = [];
  for (const id of EXPERIMENTAL_FEATURE_IDS) {
    if (current[id] === true) {
      previouslyEnabled.push(id);
      delete current[id];
    }
  }
  if (previouslyEnabled.length === 0) return [];
  writeRawRecord(accountId, current);
  return previouslyEnabled;
}

/** Restores a previously disabled set of experimental feature IDs (Undo). */
export function restoreExperimentalFeatures(
  accountId: string | undefined,
  ids: readonly ExperimentalFeatureId[],
): boolean {
  if (ids.length === 0) return true;
  const current = readRawRecord(readRawExperimentalFeatures(accountId));
  for (const id of ids) {
    if (isExperimentalFeatureId(id)) {
      current[id] = true;
    }
  }
  return writeRawRecord(accountId, current);
}

export function subscribeExperimentalFeatures(
  listener: () => void,
): () => void {
  return subscribePreferenceChange(
    EXPERIMENTAL_FEATURES_CHANGE_EVENT,
    listener,
  );
}

function subscribeNoop(): () => void {
  return () => undefined;
}

function getEmptySnapshot(): null {
  return null;
}

export function useExperimentalFeaturesStore(
  accountId?: string,
  active = true,
) {
  const getSnapshot = useCallback(
    () => (active ? readRawExperimentalFeatures(accountId) : null),
    [accountId, active],
  );
  const raw = useSyncExternalStore(
    active ? subscribeExperimentalFeatures : subscribeNoop,
    getSnapshot,
    getEmptySnapshot,
  );
  const enabledMap = useMemo(() => parseExperimentalFeatures(raw), [raw]);

  const setEnabled = useCallback(
    (id: ExperimentalFeatureId, enabled: boolean) =>
      setExperimentalFeatureEnabled(accountId, id, enabled),
    [accountId],
  );
  const disableAll = useCallback(
    () => disableAllExperimentalFeatures(accountId),
    [accountId],
  );
  const restore = useCallback(
    (ids: readonly ExperimentalFeatureId[]) =>
      restoreExperimentalFeatures(accountId, ids),
    [accountId],
  );

  return useMemo(
    () => ({
      disableAll,
      enabledMap,
      restore,
      setEnabled,
    }),
    [disableAll, enabledMap, restore, setEnabled],
  );
}
