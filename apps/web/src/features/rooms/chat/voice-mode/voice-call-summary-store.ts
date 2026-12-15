import { useSyncExternalStore } from "react";

import type {
  VoiceCallActionItem,
  VoiceCallSummaryRecord,
  VoiceCallTranscriptEntry,
} from "./voice-call-summary";

export const VOICE_CALL_SUMMARY_STORAGE_KEY = "linger.voice-call-recaps.v1";

const MAX_STORED_SUMMARIES = 20;
const EMPTY_SUMMARIES: readonly VoiceCallSummaryRecord[] = [];

const listeners = new Set<() => void>();
const roomSnapshotCache = new Map<string, readonly VoiceCallSummaryRecord[]>();

let cache: VoiceCallSummaryRecord[] = readFromStorage();

export function normalizeVoiceCallSummaryRecord(
  item: unknown,
): VoiceCallSummaryRecord | null {
  if (!item || typeof item !== "object") return null;
  const raw = item as Partial<Record<keyof VoiceCallSummaryRecord, unknown>>;
  if (
    typeof raw.callId !== "string" ||
    typeof raw.tenantId !== "string" ||
    typeof raw.roomId !== "string"
  ) {
    return null;
  }

  const transcript: VoiceCallTranscriptEntry[] = Array.isArray(raw.transcript)
    ? raw.transcript
        .filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry) && typeof entry === "object",
        )
        .map((entry, index) => ({
          id:
            typeof entry.id === "string" && entry.id
              ? entry.id
              : `turn-${index}`,
          speaker: entry.speaker === "assistant" ? "assistant" : "user",
          speakerName:
            typeof entry.speakerName === "string" ? entry.speakerName : "",
          text: typeof entry.text === "string" ? entry.text : "",
          timestampMs:
            typeof entry.timestampMs === "number" &&
            Number.isFinite(entry.timestampMs)
              ? entry.timestampMs
              : 0,
        }))
    : [];

  const actionItems: VoiceCallActionItem[] = Array.isArray(raw.actionItems)
    ? raw.actionItems
        .filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry) &&
            typeof entry === "object" &&
            typeof (entry as { text?: unknown }).text === "string",
        )
        .map((entry, index) => ({
          id:
            typeof entry.id === "string" && entry.id
              ? entry.id
              : `action-${index}`,
          text: entry.text as string,
          checked: Boolean(entry.checked),
        }))
    : [];

  return {
    callId: raw.callId,
    tenantId: raw.tenantId,
    roomId: raw.roomId,
    roomName: typeof raw.roomName === "string" ? raw.roomName : "",
    assistantName:
      typeof raw.assistantName === "string" ? raw.assistantName : "",
    ...(typeof raw.assistantActorId === "string"
      ? { assistantActorId: raw.assistantActorId }
      : {}),
    mode: raw.mode === "live" ? "live" : "dictation",
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
    endedAt: typeof raw.endedAt === "string" ? raw.endedAt : "",
    durationMs:
      typeof raw.durationMs === "number" &&
      Number.isFinite(raw.durationMs) &&
      raw.durationMs >= 0
        ? raw.durationMs
        : 0,
    transcript,
    actionItems,
    ...(typeof raw.livePageDocumentId === "string"
      ? { livePageDocumentId: raw.livePageDocumentId }
      : {}),
  };
}

function readFromStorage(): VoiceCallSummaryRecord[] {
  try {
    const raw = localStorage.getItem(VOICE_CALL_SUMMARY_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => normalizeVoiceCallSummaryRecord(entry))
      .filter((entry): entry is VoiceCallSummaryRecord => entry !== null);
  } catch {
    return [];
  }
}

export function reloadVoiceCallSummariesFromStorage(): void {
  cache = readFromStorage();
  roomSnapshotCache.clear();
  for (const listener of listeners) listener();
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
  const normalized = normalizeVoiceCallSummaryRecord(record);
  if (!normalized) return;
  const deduped = cache.filter((entry) => entry.callId !== normalized.callId);
  commit([normalized, ...deduped]);
}

export function toggleVoiceCallActionItem(
  callId: string,
  actionItemId: string,
): void {
  let changed = false;
  const next = cache.map((entry) => {
    if (entry.callId !== callId) return entry;
    const currentItems = Array.isArray(entry.actionItems)
      ? entry.actionItems
      : [];
    changed = true;
    return {
      ...entry,
      actionItems: currentItems.map((item) =>
        item && item.id === actionItemId
          ? { ...item, checked: !item.checked }
          : item,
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
