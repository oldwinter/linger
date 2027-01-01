import { isRecord } from "@linger/service-kit";

export const roomComposerDraftPrefix = "linger.room-composer-draft:";
export const composerDraftFormat = "linger-composer-draft-v3";
export const roomComposerHistoryPrefix = "linger.room-composer-history:";
export const MAX_STORED_DRAFTS_TOTAL = 60;
const QUOTA_EVICT_STALE_AGE_MS = 60_000;
const QUOTA_EVICT_COMBINED_CHARS = 16_384;
const QUOTA_EVICT_MIN_ENTRIES = 10;

function isQuotaError(error: unknown) {
  return (
    isRecord(error) &&
    (error.name === "QuotaExceededError" ||
      error.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      error.code === 22 ||
      error.code === 1014)
  );
}

function entries(storage: Storage, prefix: string, excludeKey: string) {
  const result: {
    key: string;
    size: number;
    savedAt?: number;
    corrupted: boolean;
  }[] = [];
  for (let index = 0; index < storage.length; index += 1) {
    const key = storage.key(index);
    if (!key?.startsWith(prefix) || key === excludeKey) continue;
    const raw = storage.getItem(key);
    if (raw === null) continue;
    let savedAt: number | undefined;
    let corrupted = false;
    if (prefix === roomComposerDraftPrefix) {
      try {
        const value: unknown = JSON.parse(raw);
        if (!isRecord(value) || value.format !== composerDraftFormat)
          corrupted = true;
        else if (
          typeof value.savedAt === "number" &&
          Number.isFinite(value.savedAt)
        )
          savedAt = value.savedAt;
      } catch {
        corrupted = true;
      }
    }
    result.push({ key, size: raw.length, savedAt, corrupted });
  }
  return result.sort(
    (a, b) =>
      Number(b.corrupted) - Number(a.corrupted) ||
      (a.savedAt ?? 0) - (b.savedAt ?? 0) ||
      b.size - a.size ||
      (a.key < b.key ? -1 : 1),
  );
}

function remove(storage: Storage, key: string) {
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Reclaim history before drafts. An unavailable storage API must not evict sibling drafts. */
export function persistRoomDraft(storage: Storage, key: string, value: string) {
  try {
    if (
      storage.getItem(key) === null &&
      storage.length >= MAX_STORED_DRAFTS_TOTAL
    ) {
      const others = entries(storage, roomComposerDraftPrefix, key);
      const excess = others.length - MAX_STORED_DRAFTS_TOTAL + 1;
      for (let i = 0; i < excess; i++) remove(storage, others[i]!.key);
    }
  } catch {
    // Some browsers allow writes but not enumeration.
  }
  function tryWrite() {
    try {
      storage.setItem(key, value);
      return true;
    } catch (error) {
      if (!isQuotaError(error)) throw error;
      return false;
    }
  }
  if (tryWrite()) return true;
  for (const entry of entries(storage, roomComposerHistoryPrefix, key)) {
    if (remove(storage, entry.key) && tryWrite()) return true;
  }
  const drafts = entries(storage, roomComposerDraftPrefix, key);
  const now = Date.now();
  const stale = drafts.some(
    (entry) =>
      entry.corrupted ||
      (entry.savedAt !== undefined &&
        now - entry.savedAt > QUOTA_EVICT_STALE_AGE_MS),
  );
  if (
    stale ||
    drafts.length > QUOTA_EVICT_MIN_ENTRIES ||
    drafts.reduce((sum, entry) => sum + entry.size, 0) >=
      QUOTA_EVICT_COMBINED_CHARS
  ) {
    for (const entry of drafts) {
      if (remove(storage, entry.key) && tryWrite()) return true;
    }
  }
  return false;
}
