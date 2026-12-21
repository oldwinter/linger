import { useCallback, useSyncExternalStore } from "react";

export type StreamingScrollMode = "follow_bottom" | "stay_at_prompt";

export const COMPOSER_UX_SCROLL_MODE_STORAGE_KEY =
  "lingerx:composer-ux:scroll-mode:v1";
export const COMPOSER_UX_HEIGHT_STORAGE_KEY =
  "lingerx:composer-ux:composer-height:v1";

export const COMPOSER_RESIZE_MIN_HEIGHT_PX = 40;
export const COMPOSER_RESIZE_MAX_CAP_PX = 560;
export const COMPOSER_RESIZE_MAX_VIEWPORT_RATIO = 0.55;
export const COMPOSER_RESIZE_KEYBOARD_STEP_PX = 24;

const DEFAULT_SCROLL_MODE: StreamingScrollMode = "follow_bottom";

interface PersistedComposerHeightRecord {
  readonly version: 1;
  readonly heightPx: number;
}

const scrollModeListeners = new Set<() => void>();
const composerHeightListeners = new Set<() => void>();

let scrollModeSnapshot: StreamingScrollMode = readScrollModeFromStorage();
let composerHeightSnapshot: number | null = readComposerHeightFromStorage();
let storageListenerAttached = false;

function isStreamingScrollMode(value: unknown): value is StreamingScrollMode {
  return value === "follow_bottom" || value === "stay_at_prompt";
}

function getSafeStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function computeComposerMaxHeight(
  viewportHeight: number,
  minHeight: number = COMPOSER_RESIZE_MIN_HEIGHT_PX,
): number {
  const safeMin =
    Number.isFinite(minHeight) && minHeight > 0
      ? Math.round(minHeight)
      : COMPOSER_RESIZE_MIN_HEIGHT_PX;
  if (!Number.isFinite(viewportHeight) || viewportHeight <= 0) {
    return Math.max(safeMin, COMPOSER_RESIZE_MAX_CAP_PX);
  }
  const viewportLimit = Math.floor(
    viewportHeight * COMPOSER_RESIZE_MAX_VIEWPORT_RATIO,
  );
  return Math.max(safeMin, Math.min(COMPOSER_RESIZE_MAX_CAP_PX, viewportLimit));
}

export function clampComposerCustomHeight(
  heightPx: number,
  viewportHeight: number,
  minHeight: number = COMPOSER_RESIZE_MIN_HEIGHT_PX,
): number {
  const safeMin =
    Number.isFinite(minHeight) && minHeight > 0
      ? Math.round(minHeight)
      : COMPOSER_RESIZE_MIN_HEIGHT_PX;
  const maxHeight = computeComposerMaxHeight(viewportHeight, safeMin);
  if (!Number.isFinite(heightPx)) return safeMin;
  return Math.min(maxHeight, Math.max(safeMin, Math.round(heightPx)));
}

function parsePersistedComposerHeight(raw: string | null): number | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    const record = parsed as Partial<PersistedComposerHeightRecord>;
    if (record.version !== 1) return null;
    if (
      typeof record.heightPx !== "number" ||
      !Number.isFinite(record.heightPx)
    ) {
      return null;
    }
    const rounded = Math.round(record.heightPx);
    if (
      rounded < COMPOSER_RESIZE_MIN_HEIGHT_PX ||
      rounded > COMPOSER_RESIZE_MAX_CAP_PX
    ) {
      return null;
    }
    return rounded;
  } catch {
    return null;
  }
}

function readScrollModeFromStorage(): StreamingScrollMode {
  const storage = getSafeStorage();
  if (!storage) return DEFAULT_SCROLL_MODE;
  try {
    const raw = storage.getItem(COMPOSER_UX_SCROLL_MODE_STORAGE_KEY);
    return isStreamingScrollMode(raw) ? raw : DEFAULT_SCROLL_MODE;
  } catch {
    return DEFAULT_SCROLL_MODE;
  }
}

function readComposerHeightFromStorage(): number | null {
  const storage = getSafeStorage();
  if (!storage) return null;
  try {
    return parsePersistedComposerHeight(
      storage.getItem(COMPOSER_UX_HEIGHT_STORAGE_KEY),
    );
  } catch {
    return null;
  }
}

function handleCrossTabStorageEvent(event: StorageEvent): void {
  if (event.key === null || event.key === COMPOSER_UX_SCROLL_MODE_STORAGE_KEY) {
    const nextMode = readScrollModeFromStorage();
    if (nextMode !== scrollModeSnapshot) {
      scrollModeSnapshot = nextMode;
      for (const listener of scrollModeListeners) listener();
    }
  }
  if (event.key === null || event.key === COMPOSER_UX_HEIGHT_STORAGE_KEY) {
    const nextHeight = readComposerHeightFromStorage();
    if (nextHeight !== composerHeightSnapshot) {
      composerHeightSnapshot = nextHeight;
      for (const listener of composerHeightListeners) listener();
    }
  }
}

function ensureStorageListener(): void {
  if (storageListenerAttached || typeof window === "undefined") return;
  storageListenerAttached = true;
  window.addEventListener("storage", handleCrossTabStorageEvent);
}

function maybeDetachStorageListener(): void {
  if (
    !storageListenerAttached ||
    scrollModeListeners.size > 0 ||
    composerHeightListeners.size > 0 ||
    typeof window === "undefined"
  ) {
    return;
  }
  storageListenerAttached = false;
  window.removeEventListener("storage", handleCrossTabStorageEvent);
}

export function getStreamingScrollMode(): StreamingScrollMode {
  return scrollModeSnapshot;
}

export function setStreamingScrollMode(mode: StreamingScrollMode): void {
  if (!isStreamingScrollMode(mode)) return;
  const storage = getSafeStorage();
  if (storage) {
    try {
      storage.setItem(COMPOSER_UX_SCROLL_MODE_STORAGE_KEY, mode);
    } catch {
      // Keep in-memory preference if browser storage quota or access fails.
    }
  }
  if (scrollModeSnapshot === mode) return;
  scrollModeSnapshot = mode;
  for (const listener of scrollModeListeners) listener();
}

export function subscribeStreamingScrollMode(listener: () => void): () => void {
  ensureStorageListener();
  scrollModeListeners.add(listener);
  return () => {
    scrollModeListeners.delete(listener);
    maybeDetachStorageListener();
  };
}

export function useStreamingScrollMode(): readonly [
  StreamingScrollMode,
  (mode: StreamingScrollMode) => void,
] {
  const mode = useSyncExternalStore(
    subscribeStreamingScrollMode,
    getStreamingScrollMode,
    () => DEFAULT_SCROLL_MODE,
  );
  const updateMode = useCallback((next: StreamingScrollMode) => {
    setStreamingScrollMode(next);
  }, []);
  return [mode, updateMode] as const;
}

export function getComposerCustomHeight(): number | null {
  return composerHeightSnapshot;
}

export function setComposerCustomHeight(heightPx: number | null): void {
  const storage = getSafeStorage();
  if (heightPx === null) {
    if (storage) {
      try {
        storage.removeItem(COMPOSER_UX_HEIGHT_STORAGE_KEY);
      } catch {
        // Ignore blocked storage removal.
      }
    }
    if (composerHeightSnapshot === null) return;
    composerHeightSnapshot = null;
    for (const listener of composerHeightListeners) listener();
    return;
  }

  if (!Number.isFinite(heightPx)) return;
  const clamped = Math.min(
    COMPOSER_RESIZE_MAX_CAP_PX,
    Math.max(COMPOSER_RESIZE_MIN_HEIGHT_PX, Math.round(heightPx)),
  );
  const payload: PersistedComposerHeightRecord = {
    heightPx: clamped,
    version: 1,
  };
  if (storage) {
    try {
      storage.setItem(COMPOSER_UX_HEIGHT_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Keep in-memory custom height when browser storage is blocked or full.
    }
  }
  if (composerHeightSnapshot === clamped) return;
  composerHeightSnapshot = clamped;
  for (const listener of composerHeightListeners) listener();
}

export function subscribeComposerCustomHeight(
  listener: () => void,
): () => void {
  ensureStorageListener();
  composerHeightListeners.add(listener);
  return () => {
    composerHeightListeners.delete(listener);
    maybeDetachStorageListener();
  };
}

export function useComposerCustomHeight(): readonly [
  number | null,
  (heightPx: number | null) => void,
] {
  const heightPx = useSyncExternalStore(
    subscribeComposerCustomHeight,
    getComposerCustomHeight,
    () => null,
  );
  const updateHeight = useCallback((next: number | null) => {
    setComposerCustomHeight(next);
  }, []);
  return [heightPx, updateHeight] as const;
}

/** Syncs in-memory snapshots from current browser storage (for test isolation). */
export function syncComposerUxPreferencesFromStorageForTest(): void {
  scrollModeSnapshot = readScrollModeFromStorage();
  composerHeightSnapshot = readComposerHeightFromStorage();
  for (const listener of scrollModeListeners) listener();
  for (const listener of composerHeightListeners) listener();
}

/** Clears listeners and reloads defaults between unit tests. */
export function resetComposerUxPreferencesForTest(): void {
  if (storageListenerAttached && typeof window !== "undefined") {
    window.removeEventListener("storage", handleCrossTabStorageEvent);
  }
  storageListenerAttached = false;
  scrollModeListeners.clear();
  composerHeightListeners.clear();
  scrollModeSnapshot = readScrollModeFromStorage();
  composerHeightSnapshot = readComposerHeightFromStorage();
}
