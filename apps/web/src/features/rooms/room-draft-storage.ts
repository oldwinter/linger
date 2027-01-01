import { isRecord } from "@linger/service-kit";

export const roomComposerDraftPrefix = "linger.room-composer-draft:";
export const composerDraftFormat = "linger-composer-draft-v3";
export const roomComposerHistoryPrefix = "linger.room-composer-history:";
export const MAX_STORED_DRAFTS_TOTAL = 200;
const QUOTA_EVICT_STALE_AGE_MS = 60_000;
const QUOTA_EVICT_COMBINED_CHARS = 16_384;
const QUOTA_EVICT_MIN_ENTRIES = 10;

export const PERSIST_OK = 0;
export const PERSIST_OK_EVICTED = -1;
export const PERSIST_QUOTA = 1;
export const PERSIST_UNAVAILABLE = 2;
export type PersistRoomDraftCode = -1 | 0 | 1 | 2;

export function isQuotaExceededError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = "name" in error ? error.name : undefined;
  const code = "code" in error ? error.code : undefined;
  return (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    code === 22 ||
    code === 1014
  );
}

function entries(storage: Storage, prefix: string, excludeKey: string) {
  const result: { k: string; s: number; t?: number; c: boolean }[] = [];
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const k = storage.key(index);
      if (!k?.startsWith(prefix) || k === excludeKey) continue;
      const raw = storage.getItem(k);
      if (raw === null) continue;
      let t: number | undefined;
      let c = false;
      if (prefix === roomComposerDraftPrefix) {
        try {
          const v: unknown = JSON.parse(raw);
          if (!isRecord(v) || v.format !== composerDraftFormat) c = true;
          else if (typeof v.savedAt === "number" && Number.isFinite(v.savedAt))
            t = v.savedAt;
        } catch {
          c = true;
        }
      }
      result.push({ k, s: raw.length, t, c });
    }
  } catch {
    return [];
  }
  return result.sort(
    (a, b) =>
      Number(b.c) - Number(a.c) ||
      (a.t ?? 0) - (b.t ?? 0) ||
      b.s - a.s ||
      (a.k < b.k ? -1 : 1),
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
export function persistRoomDraft(
  storage: Storage,
  key: string,
  value: string,
): PersistRoomDraftCode {
  let evicted = false;
  try {
    if (
      storage.length >= MAX_STORED_DRAFTS_TOTAL &&
      storage.getItem(key) === null
    ) {
      const others = entries(storage, roomComposerDraftPrefix, key);
      for (let i = 0; i < others.length - MAX_STORED_DRAFTS_TOTAL + 1; i++) {
        if (remove(storage, others[i]!.k)) evicted = true;
      }
    }
  } catch {
    // Some browsers allow writes but not enumeration.
  }
  const tryWrite = (): PersistRoomDraftCode => {
    try {
      storage.setItem(key, value);
      return evicted ? PERSIST_OK_EVICTED : PERSIST_OK;
    } catch (error) {
      return isQuotaExceededError(error) ? PERSIST_QUOTA : PERSIST_UNAVAILABLE;
    }
  };
  let status = tryWrite();
  if (status !== PERSIST_QUOTA) return status;
  for (const e of entries(storage, roomComposerHistoryPrefix, key)) {
    if (remove(storage, e.k) && (status = tryWrite()) !== PERSIST_QUOTA)
      return status;
  }
  const drafts = entries(storage, roomComposerDraftPrefix, key);
  const now = Date.now();
  if (
    drafts.length > QUOTA_EVICT_MIN_ENTRIES ||
    drafts.some(
      (e) => e.c || (e.t !== undefined && now - e.t > QUOTA_EVICT_STALE_AGE_MS),
    ) ||
    drafts.reduce((sum, e) => sum + e.s, 0) >= QUOTA_EVICT_COMBINED_CHARS
  ) {
    for (const e of drafts) {
      if (!remove(storage, e.k)) continue;
      evicted = true;
      if ((status = tryWrite()) !== PERSIST_QUOTA) return status;
    }
  }
  return PERSIST_QUOTA;
}
