import { useCallback, useEffect, useRef, useState } from "react";

import {
  notifyPreferenceChange,
  subscribePreferenceChange,
} from "@/lib/local-preference-keys";

export const ARTIFACT_LAST_VIEWED_STORAGE_KEY = "lingerx.artifactLastViewed.v1";
const ARTIFACT_LAST_VIEWED_CHANGE_EVENT =
  "lingerx:artifact-last-viewed-changed";
export const MAX_ARTIFACT_LAST_VIEWED_ENTRIES = 500;

export interface ArtifactLastViewedRecord {
  readonly versionNumber: number;
  readonly updatedAt: number;
}

export interface ArtifactLastViewedScope {
  readonly tenantId?: string;
  readonly roomId?: string;
}

export type ArtifactLastViewedMap = Record<string, ArtifactLastViewedRecord>;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function isUsableStorage(candidate: unknown): candidate is StorageLike {
  return (
    typeof candidate === "object" &&
    candidate !== null &&
    typeof (candidate as StorageLike).getItem === "function" &&
    typeof (candidate as StorageLike).setItem === "function" &&
    typeof (candidate as StorageLike).removeItem === "function"
  );
}

function getSafeLocalStorage(
  override?: StorageLike | null,
): StorageLike | null {
  if (override !== undefined) {
    return isUsableStorage(override) ? override : null;
  }
  if (typeof window === "undefined") {
    return null;
  }
  try {
    const candidate = window.localStorage;
    return isUsableStorage(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

/**
 * Builds a collision-free composite storage key scoped by `tenantId` and
 * `roomId` so artifacts sharing the same `artifactId` across tenants or rooms
 * never overwrite each other's `lastViewedVersion`.
 */
export function buildArtifactLastViewedKey(
  artifactId: string,
  scope?: ArtifactLastViewedScope,
): string {
  const tenantPart = encodeURIComponent(scope?.tenantId?.trim() ?? "");
  const roomPart = encodeURIComponent(scope?.roomId?.trim() ?? "");
  const artifactPart = encodeURIComponent(artifactId.trim());
  return `t:${tenantPart}:r:${roomPart}:a:${artifactPart}`;
}

function isValidVersionNumber(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isFinite(value) &&
    value >= 1
  );
}

function isValidTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function pruneBoundedLru(
  entries: readonly (readonly [string, ArtifactLastViewedRecord])[],
  maxEntries: number,
): ArtifactLastViewedMap {
  const sorted = [...entries].sort(
    (left, right) => right[1].updatedAt - left[1].updatedAt,
  );
  const kept = sorted.slice(0, Math.max(1, maxEntries));
  const result: ArtifactLastViewedMap = Object.create(
    null,
  ) as ArtifactLastViewedMap;
  for (const [key, record] of kept) {
    result[key] = record;
  }
  return result;
}

/**
 * Reads the persisted bounded last-viewed version map safely.
 * Returns an empty map on unavailable storage, invalid JSON, or wrong shape.
 */
export function readArtifactLastViewedMap(
  storageOverride?: StorageLike | null,
): ArtifactLastViewedMap {
  const storage = getSafeLocalStorage(storageOverride);
  if (!storage) {
    return Object.create(null) as ArtifactLastViewedMap;
  }
  let raw: string | null;
  try {
    raw = storage.getItem(ARTIFACT_LAST_VIEWED_STORAGE_KEY);
  } catch {
    return Object.create(null) as ArtifactLastViewedMap;
  }
  if (!raw) {
    return Object.create(null) as ArtifactLastViewedMap;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Object.create(null) as ArtifactLastViewedMap;
    }
    const entries: Array<readonly [string, ArtifactLastViewedRecord]> = [];
    for (const [entryKey, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (
        !entryKey ||
        entryKey === "__proto__" ||
        entryKey === "constructor" ||
        entryKey === "prototype"
      ) {
        continue;
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        continue;
      }
      const record = value as Record<string, unknown>;
      if (
        !isValidVersionNumber(record.versionNumber) ||
        !isValidTimestamp(record.updatedAt)
      ) {
        continue;
      }
      entries.push([
        entryKey,
        {
          updatedAt: record.updatedAt,
          versionNumber: record.versionNumber,
        },
      ]);
    }
    return pruneBoundedLru(entries, MAX_ARTIFACT_LAST_VIEWED_ENTRIES);
  } catch {
    return Object.create(null) as ArtifactLastViewedMap;
  }
}

function writeArtifactLastViewedMap(
  map: ArtifactLastViewedMap,
  storageOverride?: StorageLike | null,
): boolean {
  const storage = getSafeLocalStorage(storageOverride);
  if (!storage) {
    return false;
  }
  const plain: Record<string, ArtifactLastViewedRecord> = {};
  for (const [entryKey, record] of Object.entries(map)) {
    plain[entryKey] = record;
  }
  try {
    storage.setItem(ARTIFACT_LAST_VIEWED_STORAGE_KEY, JSON.stringify(plain));
    if (storageOverride === undefined) {
      notifyPreferenceChange(ARTIFACT_LAST_VIEWED_CHANGE_EVENT);
    }
    return true;
  } catch {
    // On QuotaExceededError, shrink to the freshest half and retry once.
    const entries = Object.entries(plain).sort(
      (left, right) => right[1].updatedAt - left[1].updatedAt,
    );
    if (entries.length <= 1) {
      return false;
    }
    const shrunk: Record<string, ArtifactLastViewedRecord> = {};
    for (const [entryKey, record] of entries.slice(
      0,
      Math.max(1, Math.floor(entries.length / 2)),
    )) {
      shrunk[entryKey] = record;
    }
    try {
      storage.setItem(ARTIFACT_LAST_VIEWED_STORAGE_KEY, JSON.stringify(shrunk));
      if (storageOverride === undefined) {
        notifyPreferenceChange(ARTIFACT_LAST_VIEWED_CHANGE_EVENT);
      }
      return true;
    } catch {
      return false;
    }
  }
}

export interface ArtifactLastViewedLookupOptions extends ArtifactLastViewedScope {
  readonly storage?: StorageLike | null;
}

export interface ArtifactLastViewedWriteOptions extends ArtifactLastViewedLookupOptions {
  readonly maxEntries?: number;
  readonly now?: number;
}

/** Looks up the last viewed version record for one scoped artifact. */
export function getArtifactLastViewed(
  artifactId: string,
  options?: ArtifactLastViewedLookupOptions | StorageLike | null,
): ArtifactLastViewedRecord | null {
  if (!artifactId) return null;
  const resolved =
    options === null || isUsableStorage(options)
      ? { storage: options }
      : options;
  const key = buildArtifactLastViewedKey(artifactId, resolved);
  const map = readArtifactLastViewedMap(resolved?.storage);
  return map[key] ?? null;
}

/**
 * Records the last viewed version number for a tenant/room-scoped artifact,
 * maintaining an LRU bound of `maxEntries` (default 500). Never throws when
 * storage is blocked or full.
 */
export function setArtifactLastViewed(
  artifactId: string,
  versionNumber: number,
  options?: ArtifactLastViewedWriteOptions,
): ArtifactLastViewedRecord | null {
  if (!artifactId || !isValidVersionNumber(versionNumber)) {
    return null;
  }
  const key = buildArtifactLastViewedKey(artifactId, options);
  const maxEntries = options?.maxEntries ?? MAX_ARTIFACT_LAST_VIEWED_ENTRIES;
  const now = options?.now ?? Date.now();
  const map = readArtifactLastViewedMap(options?.storage);
  const nextRecord: ArtifactLastViewedRecord = {
    updatedAt: now,
    versionNumber,
  };
  const entries = Object.entries(map).filter(([id]) => id !== key);
  entries.push([key, nextRecord]);
  const pruned = pruneBoundedLru(entries, maxEntries);
  writeArtifactLastViewedMap(pruned, options?.storage);
  return nextRecord;
}

/**
 * Advances `lastViewedVersion` only if the incoming version is newer than the
 * currently persisted value (or if no record exists yet).
 */
export function advanceArtifactLastViewed(
  artifactId: string,
  versionNumber: number,
  options?: ArtifactLastViewedWriteOptions,
): ArtifactLastViewedRecord | null {
  if (!artifactId || !isValidVersionNumber(versionNumber)) {
    return null;
  }
  const existing = getArtifactLastViewed(artifactId, options);
  if (existing && existing.versionNumber >= versionNumber) {
    return existing;
  }
  return setArtifactLastViewed(artifactId, versionNumber, options);
}

export function clearArtifactLastViewedStorage(
  storageOverride?: StorageLike | null,
): void {
  const storage = getSafeLocalStorage(storageOverride);
  if (!storage) return;
  try {
    storage.removeItem(ARTIFACT_LAST_VIEWED_STORAGE_KEY);
    if (storageOverride === undefined) {
      notifyPreferenceChange(ARTIFACT_LAST_VIEWED_CHANGE_EVENT);
    }
  } catch {
    // Ignore restricted storage environments.
  }
}

export function hasArtifactLastViewedHistory(): boolean {
  return Object.keys(readArtifactLastViewedMap()).length > 0;
}

export function clearArtifactLastViewedHistory(): void {
  clearArtifactLastViewedStorage();
}

export function subscribeArtifactLastViewed(listener: () => void): () => void {
  return subscribePreferenceChange(ARTIFACT_LAST_VIEWED_CHANGE_EVENT, listener);
}

// Tracks live mounted viewers per composite storage key so React StrictMode
// synchronous mount -> cleanup -> remount cycles never prematurely advance
// lastViewedVersion before the user has seen the change banner.
const activeArtifactViewers = new Map<string, number>();

export interface ArtifactLastViewedSession {
  /**
   * The prior version number the user had last seen when opening this artifact,
   * or `null` when this is the first visit, no newer version exists, or the
   * user already marked the latest version as read.
   */
  readonly baselineVersionNumber: number | null;
  /** Advances `lastViewedVersion` to the active (or specified) version and hides the banner. */
  readonly markAsRead: (versionOverride?: number) => void;
  /** Commits `lastViewedVersion` immediately (e.g. when explicitly closing the viewer). */
  readonly commitViewed: () => void;
}

/**
 * Implements the artifact last-viewed lifecycle invariant scoped by tenantId,
 * roomId, and artifactId:
 * - First visit initializes `lastViewedVersion = latestVersionNumber` silently
 *   with `baselineVersionNumber = null` (no noisy diff banner).
 * - Revisit with `latestVersionNumber > lastViewedVersion` captures
 *   `baselineVersionNumber = lastViewedVersion` for the active session without
 *   overwriting storage yet so the restrained banner stays visible while
 *   inspecting or comparing.
 * - Advances `lastViewedVersion` when the user clicks "Mark as read / Dismiss"
 *   or switches away / closes the artifact (StrictMode-safe).
 */
export function useArtifactLastViewedSession(input: {
  readonly artifactId: string;
  readonly tenantId?: string;
  readonly roomId?: string;
  readonly latestVersionNumber?: number;
  readonly disabled?: boolean;
}): ArtifactLastViewedSession {
  const {
    artifactId,
    disabled = false,
    latestVersionNumber,
    roomId,
    tenantId,
  } = input;
  const scopedKey = artifactId
    ? buildArtifactLastViewedKey(artifactId, { roomId, tenantId })
    : "";

  const [sessionState, setSessionState] = useState<{
    readonly scopedKey: string;
    readonly baselineVersionNumber: number | null;
    readonly dismissedForVersion: number | null;
  }>(() => {
    if (disabled || !artifactId || !isValidVersionNumber(latestVersionNumber)) {
      return {
        baselineVersionNumber: null,
        dismissedForVersion: null,
        scopedKey,
      };
    }
    const existing = getArtifactLastViewed(artifactId, { roomId, tenantId });
    if (!existing) {
      return {
        baselineVersionNumber: null,
        dismissedForVersion: null,
        scopedKey,
      };
    }
    return {
      baselineVersionNumber:
        latestVersionNumber > existing.versionNumber
          ? existing.versionNumber
          : null,
      dismissedForVersion: null,
      scopedKey,
    };
  });

  const latestRef = useRef(latestVersionNumber);
  const activeScopeRef = useRef<{
    readonly artifactId: string;
    readonly tenantId?: string;
    readonly roomId?: string;
    readonly scopedKey: string;
  }>({ artifactId, roomId, scopedKey, tenantId });
  const disabledRef = useRef(disabled);

  useEffect(() => {
    latestRef.current = latestVersionNumber;
    activeScopeRef.current = { artifactId, roomId, scopedKey, tenantId };
    disabledRef.current = disabled;
  }, [artifactId, disabled, latestVersionNumber, roomId, scopedKey, tenantId]);

  // Synchronize session baseline when opening a different scoped artifact or
  // when a newer version arrives while viewing.
  useEffect(() => {
    if (disabled || !artifactId || !isValidVersionNumber(latestVersionNumber)) {
      return;
    }

    const existing = getArtifactLastViewed(artifactId, { roomId, tenantId });
    if (!existing) {
      // First-ever visit: record immediately without showing a change banner.
      setArtifactLastViewed(artifactId, latestVersionNumber, {
        roomId,
        tenantId,
      });
      setSessionState((current) =>
        current.scopedKey === scopedKey &&
        current.baselineVersionNumber === null
          ? current
          : {
              baselineVersionNumber: null,
              dismissedForVersion: null,
              scopedKey,
            },
      );
      return;
    }

    setSessionState((current) => {
      if (current.scopedKey !== scopedKey) {
        return {
          baselineVersionNumber:
            latestVersionNumber > existing.versionNumber
              ? existing.versionNumber
              : null,
          dismissedForVersion: null,
          scopedKey,
        };
      }
      if (
        current.dismissedForVersion !== null &&
        latestVersionNumber <= current.dismissedForVersion
      ) {
        return current;
      }
      if (
        current.baselineVersionNumber !== null &&
        latestVersionNumber > current.baselineVersionNumber
      ) {
        return current;
      }
      if (latestVersionNumber > existing.versionNumber) {
        return {
          baselineVersionNumber: existing.versionNumber,
          dismissedForVersion: null,
          scopedKey,
        };
      }
      return {
        baselineVersionNumber: null,
        dismissedForVersion: null,
        scopedKey,
      };
    });
  }, [artifactId, disabled, latestVersionNumber, roomId, scopedKey, tenantId]);

  // Advance `lastViewedVersion` cleanly when switching away from an artifact or
  // genuinely unmounting (deferring one microtask so React StrictMode's
  // synchronous mount -> cleanup -> remount never prematurely clears the banner).
  useEffect(() => {
    if (disabled || !artifactId || !scopedKey) {
      return;
    }
    const prevCount = activeArtifactViewers.get(scopedKey) ?? 0;
    activeArtifactViewers.set(scopedKey, prevCount + 1);

    return () => {
      const nextCount = (activeArtifactViewers.get(scopedKey) ?? 1) - 1;
      if (nextCount <= 0) {
        activeArtifactViewers.delete(scopedKey);
      } else {
        activeArtifactViewers.set(scopedKey, nextCount);
      }
      const versionToCommit = latestRef.current;
      queueMicrotask(() => {
        if (
          !activeArtifactViewers.has(scopedKey) &&
          isValidVersionNumber(versionToCommit)
        ) {
          advanceArtifactLastViewed(artifactId, versionToCommit, {
            roomId,
            tenantId,
          });
        }
      });
    };
  }, [artifactId, disabled, roomId, scopedKey, tenantId]);

  const markAsRead = useCallback((versionOverride?: number) => {
    const scope = activeScopeRef.current;
    const version = isValidVersionNumber(versionOverride)
      ? versionOverride
      : latestRef.current;
    if (
      disabledRef.current ||
      !scope.artifactId ||
      !isValidVersionNumber(version)
    ) {
      return;
    }
    latestRef.current = Math.max(latestRef.current ?? 0, version);
    advanceArtifactLastViewed(scope.artifactId, version, {
      roomId: scope.roomId,
      tenantId: scope.tenantId,
    });
    setSessionState({
      baselineVersionNumber: null,
      dismissedForVersion: version,
      scopedKey: scope.scopedKey,
    });
  }, []);

  const commitViewed = useCallback(() => {
    const scope = activeScopeRef.current;
    const version = latestRef.current;
    if (
      disabledRef.current ||
      !scope.artifactId ||
      !isValidVersionNumber(version)
    ) {
      return;
    }
    advanceArtifactLastViewed(scope.artifactId, version, {
      roomId: scope.roomId,
      tenantId: scope.tenantId,
    });
  }, []);

  const baselineVersionNumber =
    !disabled &&
    sessionState.scopedKey === scopedKey &&
    sessionState.baselineVersionNumber !== null &&
    isValidVersionNumber(latestVersionNumber) &&
    latestVersionNumber > sessionState.baselineVersionNumber &&
    (sessionState.dismissedForVersion === null ||
      latestVersionNumber > sessionState.dismissedForVersion)
      ? sessionState.baselineVersionNumber
      : null;

  return {
    baselineVersionNumber,
    commitViewed,
    markAsRead,
  };
}
