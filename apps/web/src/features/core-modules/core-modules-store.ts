import { useCallback, useMemo, useSyncExternalStore } from "react";

import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

import {
  CORE_MODULE_IDS,
  isCoreModuleId,
  type CoreModuleId,
} from "./core-modules";

export const CORE_MODULES_STORAGE_PREFIX = "linger.core-modules.v1:";
const CORE_MODULES_CHANGE_EVENT = "linger:core-modules-changed";
const FALLBACK_ACCOUNT_SCOPE = "default";

interface StoredCoreModulesPayload {
  readonly version: 1;
  readonly disabled: readonly string[];
}

const EMPTY_DISABLED: readonly CoreModuleId[] = Object.freeze([]);

export function coreModulesStorageKey(accountId?: string): string {
  const normalized = accountId?.trim() || FALLBACK_ACCOUNT_SCOPE;
  return `${CORE_MODULES_STORAGE_PREFIX}${encodeURIComponent(normalized)}`;
}

export function parseDisabledCoreModules(
  raw: string | null,
): readonly CoreModuleId[] {
  if (!raw) return EMPTY_DISABLED;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return EMPTY_DISABLED;
    }
    const disabled = Reflect.get(parsed, "disabled");
    if (!Array.isArray(disabled)) return EMPTY_DISABLED;
    const seen = new Set<CoreModuleId>();
    for (const item of disabled) {
      if (isCoreModuleId(item)) seen.add(item);
    }
    if (seen.size === 0) return EMPTY_DISABLED;
    return CORE_MODULE_IDS.filter((id) => seen.has(id));
  } catch {
    return EMPTY_DISABLED;
  }
}

export function readRawDisabledCoreModules(accountId?: string): string | null {
  try {
    return window.localStorage.getItem(coreModulesStorageKey(accountId));
  } catch {
    return null;
  }
}

export function writeDisabledCoreModules(
  accountId: string | undefined,
  disabledIds: readonly CoreModuleId[],
): boolean {
  const key = coreModulesStorageKey(accountId);
  const clean = CORE_MODULE_IDS.filter((id) => disabledIds.includes(id));
  const payload: StoredCoreModulesPayload = {
    version: 1,
    disabled: clean,
  };
  try {
    if (clean.length === 0) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, JSON.stringify(payload));
    }
    notifyPreferenceChange(CORE_MODULES_CHANGE_EVENT);
    return true;
  } catch {
    return false;
  }
}

export function useStoredDisabledCoreModules(
  accountId?: string,
): readonly CoreModuleId[] {
  const subscribe = useCallback(
    (onStoreChange: () => void) =>
      subscribePreferenceChange(CORE_MODULES_CHANGE_EVENT, onStoreChange),
    [],
  );
  const raw = useSyncExternalStore(
    subscribe,
    () => readRawDisabledCoreModules(accountId),
    () => null,
  );
  return useMemo(() => parseDisabledCoreModules(raw), [raw]);
}
