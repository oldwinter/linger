import { useCallback, useEffect, useSyncExternalStore } from "react";

export type ReplyRhythm = "concise" | "detailed";

const RHYTHM_STORAGE_PREFIX = "linger.interface.rhythm.v1:";

const listeners = new Set<() => void>();

export function rhythmStorageKey(accountId: string): string {
  return `${RHYTHM_STORAGE_PREFIX}${accountId}`;
}

function isReplyRhythm(value: unknown): value is ReplyRhythm {
  return value === "concise" || value === "detailed";
}

export function readReplyRhythm(accountId: string): ReplyRhythm {
  try {
    const raw = localStorage.getItem(rhythmStorageKey(accountId));
    return isReplyRhythm(raw) ? raw : "detailed";
  } catch {
    return "detailed";
  }
}

export function writeReplyRhythm(accountId: string, rhythm: ReplyRhythm): void {
  try {
    localStorage.setItem(rhythmStorageKey(accountId), rhythm);
  } catch {
    // Keep going when storage is unavailable in private sessions.
  }
  for (const listener of listeners) listener();
}

export function subscribeReplyRhythm(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useReplyRhythmPreference(accountId: string) {
  const rhythm = useSyncExternalStore(
    subscribeReplyRhythm,
    () => readReplyRhythm(accountId),
    () => "detailed",
  );

  useEffect(() => {
    const key = rhythmStorageKey(accountId);
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== key) return;
      for (const listener of listeners) listener();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [accountId]);

  const setRhythm = useCallback(
    (next: ReplyRhythm) => {
      writeReplyRhythm(accountId, next);
    },
    [accountId],
  );

  return { replyRhythm: rhythm, setReplyRhythm: setRhythm };
}
