import { useSyncExternalStore } from "react";

import type { VoiceCallSummaryRecord } from "./voice-call-summary";

export const VOICE_CALL_SUMMARY_STORAGE_KEY = "linger.voice-call-recaps.v1";

const MAX_STORED_SUMMARIES = 20;
const EMPTY_SUMMARIES: readonly VoiceCallSummaryRecord[] = [];

const listeners = new Set<() => void>();
const roomSnapshotCache = new Map<string, readonly VoiceCallSummaryRecord[]>();

let cache: VoiceCallSummaryRecord[] = readFromStorage();

function readFromStorage(): VoiceCallSummaryRecord[] {
  try {
    const raw = localStorage.getItem(VOICE_CALL_SUMMARY_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is VoiceCallSummaryRecord =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as VoiceCallSummaryRecord).callId === "string" &&
        typeof (item as VoiceCallSummaryRecord).tenantId === "string" &&
        typeof (item as VoiceCallSummaryRecord).roomId === "string" &&
        Array.isArray((item as VoiceCallSummaryRecord).transcript),
    );
  } catch {
    return [];
  }
}

function commit(next: VoiceCallSummaryRecord[]): void {
  cache = next.slice(0, MAX_STORED_SUMMARIES);
  roomSnapshotCache.clear();
  try {
    if (cache.length === 0) {
      localStorage.removeItem(VOICE_CALL_SUMMARY_STORAGE_KEY);
    } else {
      localStorage.setItem(
        VOICE_CALL_SUMMARY_STORAGE_KEY,
        JSON.stringify(cache),
      );
    }
  } catch {
    // Keep summaries in memory if storage quota is unavailable.
  }
  for (const listener of listeners) listener();
}

export function subscribeVoiceCallSummaries(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getRoomVoiceCallSummaries(
  tenantId: string,
  roomId: string,
): readonly VoiceCallSummaryRecord[] {
  const key = `${tenantId}\0${roomId}`;
  const existing = roomSnapshotCache.get(key);
  if (existing) return existing;
  const filtered = cache.filter(
    (entry) => entry.tenantId === tenantId && entry.roomId === roomId,
  );
  const result = filtered.length > 0 ? filtered : EMPTY_SUMMARIES;
  roomSnapshotCache.set(key, result);
  return result;
}

export function recordVoiceCallSummary(record: VoiceCallSummaryRecord): void {
  const deduped = cache.filter((entry) => entry.callId !== record.callId);
  commit([record, ...deduped]);
}

export function toggleVoiceCallActionItem(
  callId: string,
  actionItemId: string,
): void {
  let changed = false;
  const next = cache.map((entry) => {
    if (entry.callId !== callId) return entry;
    changed = true;
    return {
      ...entry,
      actionItems: entry.actionItems.map((item) =>
        item.id === actionItemId ? { ...item, checked: !item.checked } : item,
      ),
    };
  });
  if (changed) commit(next);
}

export function attachVoiceCallLivePage(
  callId: string,
  documentId: string,
): void {
  let changed = false;
  const next = cache.map((entry) => {
    if (entry.callId !== callId) return entry;
    changed = true;
    return { ...entry, livePageDocumentId: documentId };
  });
  if (changed) commit(next);
}

export function dismissVoiceCallSummary(callId: string): void {
  const next = cache.filter((entry) => entry.callId !== callId);
  if (next.length !== cache.length) commit(next);
}

export function clearAllVoiceCallSummaries(): void {
  commit([]);
}

export function useRoomVoiceCallSummaries(
  tenantId: string,
  roomId: string,
): readonly VoiceCallSummaryRecord[] {
  return useSyncExternalStore(
    subscribeVoiceCallSummaries,
    () => getRoomVoiceCallSummaries(tenantId, roomId),
    () => EMPTY_SUMMARIES,
  );
}
