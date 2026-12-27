import { useCallback, useEffect, useRef, useState } from "react";

export const ARTIFACT_LAST_VIEWED_STORAGE_KEY = "lingerx.artifactLastViewed.v1";
export const MAX_ARTIFACT_LAST_VIEWED_ENTRIES = 500;

export interface ArtifactLastViewedRecord {
  readonly versionNumber: number;
  readonly updatedAt: number;
}

export type ArtifactLastViewedMap = Record<string, ArtifactLastViewedRecord>;

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getSafeLocalStorage(
  override?: StorageLike | null,
): StorageLike | null {
  if (override !== undefined) {
    return override;
  }
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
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
  for (const [artifactId, record] of kept) {
    result[artifactId] = record;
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
    for (const [artifactId, value] of Object.entries(
      parsed as Record<string, unknown>,
    )) {
      if (
        !artifactId ||
        artifactId === "__proto__" ||
        artifactId === "constructor" ||
        artifactId === "prototype"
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
        artifactId,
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
  for (const [artifactId, record] of Object.entries(map)) {
    plain[artifactId] = record;
  }
  try {
    storage.setItem(ARTIFACT_LAST_VIEWED_STORAGE_KEY, JSON.stringify(plain));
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
    for (const [artifactId, record] of entries.slice(
      0,
      Math.max(1, Math.floor(entries.length / 2)),
    )) {
      shrunk[artifactId] = record;
    }
    try {
      storage.setItem(ARTIFACT_LAST_VIEWED_STORAGE_KEY, JSON.stringify(shrunk));
      return true;
    } catch {
      return false;
    }
  }
}

/** Looks up the last viewed version record for one artifact. */
export function getArtifactLastViewed(
  artifactId: string,
  storageOverride?: StorageLike | null,
): ArtifactLastViewedRecord | null {
  if (!artifactId) return null;
  const map = readArtifactLastViewedMap(storageOverride);
  return map[artifactId] ?? null;
}

/**
 * Records the last viewed version number for an artifact, maintaining an LRU
 * bound of `maxEntries` (default 500). Never throws when storage is blocked
 * or full.
 */
export function setArtifactLastViewed(
  artifactId: string,
  versionNumber: number,
  options?: {
    readonly maxEntries?: number;
    readonly now?: number;
    readonly storage?: StorageLike | null;
  },
): ArtifactLastViewedRecord | null {
  if (!artifactId || !isValidVersionNumber(versionNumber)) {
    return null;
  }
  const maxEntries = options?.maxEntries ?? MAX_ARTIFACT_LAST_VIEWED_ENTRIES;
  const now = options?.now ?? Date.now();
  const map = readArtifactLastViewedMap(options?.storage);
  const nextRecord: ArtifactLastViewedRecord = {
    updatedAt: now,
    versionNumber,
  };
  const entries = Object.entries(map).filter(([id]) => id !== artifactId);
  entries.push([artifactId, nextRecord]);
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
  options?: {
    readonly maxEntries?: number;
    readonly now?: number;
    readonly storage?: StorageLike | null;
  },
): ArtifactLastViewedRecord | null {
  if (!artifactId || !isValidVersionNumber(versionNumber)) {
    return null;
  }
  const existing = getArtifactLastViewed(artifactId, options?.storage);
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
  } catch {
    // Ignore restricted storage environments.
  }
}

// Tracks live mounted viewers per artifactId so React StrictMode synchronous
// mount -> cleanup -> remount cycles never prematurely advance lastViewedVersion
// before the user has seen the change banner.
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
 * Implements the artifact last-viewed lifecycle invariant:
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
  readonly latestVersionNumber?: number;
  readonly disabled?: boolean;
}): ArtifactLastViewedSession {
  const { artifactId, disabled = false, latestVersionNumber } = input;
  const [sessionState, setSessionState] = useState<{
    readonly artifactId: string;
    readonly baselineVersionNumber: number | null;
    readonly dismissedForVersion: number | null;
  }>(() => {
    if (disabled || !artifactId || !isValidVersionNumber(latestVersionNumber)) {
      return {
        artifactId,
        baselineVersionNumber: null,
        dismissedForVersion: null,
      };
    }
    const existing = getArtifactLastViewed(artifactId);
    if (!existing) {
      return {
        artifactId,
        baselineVersionNumber: null,
        dismissedForVersion: null,
      };
    }
    return {
      artifactId,
      baselineVersionNumber:
        latestVersionNumber > existing.versionNumber
          ? existing.versionNumber
          : null,
      dismissedForVersion: null,
    };
  });

  const latestRef = useRef(latestVersionNumber);
  const activeArtifactRef = useRef(artifactId);
  const disabledRef = useRef(disabled);

  useEffect(() => {
    latestRef.current = latestVersionNumber;
    activeArtifactRef.current = artifactId;
    disabledRef.current = disabled;
  }, [artifactId, disabled, latestVersionNumber]);

  // Synchronize session baseline when opening a different artifact or when a
  // newer version arrives while viewing.
  useEffect(() => {
    if (disabled || !artifactId || !isValidVersionNumber(latestVersionNumber)) {
      return;
    }

    const existing = getArtifactLastViewed(artifactId);
    if (!existing) {
      // First-ever visit: record immediately without showing a change banner.
      setArtifactLastViewed(artifactId, latestVersionNumber);
      setSessionState((current) =>
        current.artifactId === artifactId &&
        current.baselineVersionNumber === null
          ? current
          : {
              artifactId,
              baselineVersionNumber: null,
              dismissedForVersion: null,
            },
      );
      return;
    }

    setSessionState((current) => {
      if (current.artifactId !== artifactId) {
        return {
          artifactId,
          baselineVersionNumber:
            latestVersionNumber > existing.versionNumber
              ? existing.versionNumber
              : null,
          dismissedForVersion: null,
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
          artifactId,
          baselineVersionNumber: existing.versionNumber,
          dismissedForVersion: null,
        };
      }
      return {
        artifactId,
        baselineVersionNumber: null,
        dismissedForVersion: null,
      };
    });
  }, [artifactId, disabled, latestVersionNumber]);

  // Advance `lastViewedVersion` cleanly when switching away from an artifact or
  // genuinely unmounting (deferring one microtask so React StrictMode's
  // synchronous mount -> cleanup -> remount never prematurely clears the banner).
  useEffect(() => {
    if (disabled || !artifactId) {
      return;
    }
    const prevCount = activeArtifactViewers.get(artifactId) ?? 0;
    activeArtifactViewers.set(artifactId, prevCount + 1);

    return () => {
      const nextCount = (activeArtifactViewers.get(artifactId) ?? 1) - 1;
      if (nextCount <= 0) {
        activeArtifactViewers.delete(artifactId);
      } else {
        activeArtifactViewers.set(artifactId, nextCount);
      }
      const versionToCommit = latestRef.current;
      queueMicrotask(() => {
        if (
          !activeArtifactViewers.has(artifactId) &&
          isValidVersionNumber(versionToCommit)
        ) {
          advanceArtifactLastViewed(artifactId, versionToCommit);
        }
      });
    };
  }, [artifactId, disabled]);

  const markAsRead = useCallback((versionOverride?: number) => {
    const id = activeArtifactRef.current;
    const version = isValidVersionNumber(versionOverride)
      ? versionOverride
      : latestRef.current;
    if (disabledRef.current || !id || !isValidVersionNumber(version)) {
      return;
    }
    latestRef.current = Math.max(latestRef.current ?? 0, version);
    advanceArtifactLastViewed(id, version);
    setSessionState({
      artifactId: id,
      baselineVersionNumber: null,
      dismissedForVersion: version,
    });
  }, []);

  const commitViewed = useCallback(() => {
    const id = activeArtifactRef.current;
    const version = latestRef.current;
    if (disabledRef.current || !id || !isValidVersionNumber(version)) {
      return;
    }
    advanceArtifactLastViewed(id, version);
  }, []);

  const baselineVersionNumber =
    !disabled &&
    sessionState.artifactId === artifactId &&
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
