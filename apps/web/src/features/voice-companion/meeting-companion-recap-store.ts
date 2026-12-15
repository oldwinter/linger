import { useSyncExternalStore } from "react";

import type {
  MeetingActionItem,
  MeetingCompanionRecapRecord,
  MeetingKeyPoint,
  MeetingTranscriptLine,
} from "./meeting-minutes-builder";

export const MEETING_COMPANION_RECAP_STORAGE_KEY =
  "linger.meeting-companion-recaps.v1";

const MAX_RECAPS = 15;
const EMPTY_RECAPS: readonly MeetingCompanionRecapRecord[] = [];

const listeners = new Set<() => void>();
const tenantSnapshotCache = new Map<
  string,
  readonly MeetingCompanionRecapRecord[]
>();

let cache: MeetingCompanionRecapRecord[] = readFromStorage();

export function normalizeMeetingCompanionRecapRecord(
  item: unknown,
): MeetingCompanionRecapRecord | null {
  if (!item || typeof item !== "object") return null;
  const raw = item as Partial<
    Record<keyof MeetingCompanionRecapRecord, unknown>
  >;
  if (
    typeof raw.recapId !== "string" ||
    typeof raw.tenantId !== "string" ||
    typeof raw.title !== "string"
  ) {
    return null;
  }

  const participants = Array.isArray(raw.participants)
    ? raw.participants.filter(
        (name): name is string => typeof name === "string" && name.length > 0,
      )
    : [];

  const actionItems: MeetingActionItem[] = Array.isArray(raw.actionItems)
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
          ...(typeof entry.speaker === "string"
            ? { speaker: entry.speaker }
            : {}),
          ...(typeof entry.sourceCardId === "string"
            ? { sourceCardId: entry.sourceCardId }
            : {}),
        }))
    : [];

  const keyPoints: MeetingKeyPoint[] = Array.isArray(raw.keyPoints)
    ? raw.keyPoints
        .filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry) && typeof entry === "object",
        )
        .map((entry, index) => ({
          id:
            typeof entry.id === "string" && entry.id ? entry.id : `kp-${index}`,
          category:
            typeof entry.category === "string"
              ? (entry.category as MeetingKeyPoint["category"])
              : "highlight",
          title: typeof entry.title === "string" ? entry.title : "",
          detail: typeof entry.detail === "string" ? entry.detail : "",
          ...(typeof entry.speaker === "string"
            ? { speaker: entry.speaker }
            : {}),
        }))
    : [];

  const risksAndQuestions: MeetingCompanionRecapRecord["risksAndQuestions"] =
    Array.isArray(raw.risksAndQuestions)
      ? raw.risksAndQuestions
          .filter(
            (entry): entry is Record<string, unknown> =>
              Boolean(entry) && typeof entry === "object",
          )
          .map((entry, index) => ({
            id:
              typeof entry.id === "string" && entry.id
                ? entry.id
                : `risk-${index}`,
            title: typeof entry.title === "string" ? entry.title : "",
            summary: typeof entry.summary === "string" ? entry.summary : "",
            ...(typeof entry.followUpQuestion === "string"
              ? { followUpQuestion: entry.followUpQuestion }
              : {}),
          }))
      : [];

  const transcript: MeetingTranscriptLine[] = Array.isArray(raw.transcript)
    ? raw.transcript
        .filter(
          (entry): entry is Record<string, unknown> =>
            Boolean(entry) && typeof entry === "object",
        )
        .map((entry, index) => ({
          id:
            typeof entry.id === "string" && entry.id
              ? entry.id
              : `line-${index}`,
          speaker: typeof entry.speaker === "string" ? entry.speaker : "",
          text: typeof entry.text === "string" ? entry.text : "",
          timestampMs:
            typeof entry.timestampMs === "number" &&
            Number.isFinite(entry.timestampMs)
              ? entry.timestampMs
              : 0,
        }))
    : [];

  return {
    recapId: raw.recapId,
    captureId: typeof raw.captureId === "string" ? raw.captureId : raw.recapId,
    tenantId: raw.tenantId,
    title: raw.title,
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : "",
    endedAt: typeof raw.endedAt === "string" ? raw.endedAt : "",
    durationMs:
      typeof raw.durationMs === "number" &&
      Number.isFinite(raw.durationMs) &&
      raw.durationMs >= 0
        ? raw.durationMs
        : 0,
    audioSourceMode:
      raw.audioSourceMode === "mic-and-system" ||
      raw.audioSourceMode === "system-only"
        ? raw.audioSourceMode
        : "mic-only",
    participants,
    keyPoints,
    risksAndQuestions,
    actionItems,
    transcript,
    markdown: typeof raw.markdown === "string" ? raw.markdown : "",
    ...(typeof raw.livePageDocumentId === "string"
      ? { livePageDocumentId: raw.livePageDocumentId }
      : {}),
  };
}

function readFromStorage(): MeetingCompanionRecapRecord[] {
  try {
    const raw = localStorage.getItem(MEETING_COMPANION_RECAP_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((entry) => normalizeMeetingCompanionRecapRecord(entry))
      .filter((entry): entry is MeetingCompanionRecapRecord => entry !== null);
  } catch {
    return [];
  }
}

export function reloadMeetingCompanionRecapsFromStorage(): void {
  cache = readFromStorage();
  tenantSnapshotCache.clear();
  for (const listener of listeners) listener();
}

function commit(next: MeetingCompanionRecapRecord[]): void {
  cache = next.slice(0, MAX_RECAPS);
  tenantSnapshotCache.clear();
  try {
    if (cache.length === 0) {
      localStorage.removeItem(MEETING_COMPANION_RECAP_STORAGE_KEY);
    } else {
      localStorage.setItem(
        MEETING_COMPANION_RECAP_STORAGE_KEY,
        JSON.stringify(cache),
      );
    }
  } catch {
    // Keep recaps in memory when browser storage is full or disabled.
  }
  for (const listener of listeners) listener();
}

export function subscribeMeetingCompanionRecaps(
  listener: () => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getTenantMeetingCompanionRecaps(
  tenantId: string,
): readonly MeetingCompanionRecapRecord[] {
  const cached = tenantSnapshotCache.get(tenantId);
  if (cached) return cached;
  const filtered = cache.filter((item) => item.tenantId === tenantId);
  const result = filtered.length > 0 ? filtered : EMPTY_RECAPS;
  tenantSnapshotCache.set(tenantId, result);
  return result;
}

export function recordMeetingCompanionRecap(
  recap: MeetingCompanionRecapRecord,
): void {
  const normalized = normalizeMeetingCompanionRecapRecord(recap);
  if (!normalized) return;
  const deduped = cache.filter(
    (entry) =>
      entry.recapId !== normalized.recapId &&
      entry.captureId !== normalized.captureId,
  );
  commit([normalized, ...deduped]);
}

export function toggleMeetingRecapActionItem(
  recapId: string,
  actionItemId: string,
): void {
  let changed = false;
  const next = cache.map((entry) => {
    if (entry.recapId !== recapId) return entry;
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

export function attachMeetingRecapLivePage(
  recapId: string,
  documentId: string,
): void {
  let changed = false;
  const next = cache.map((entry) => {
    if (entry.recapId !== recapId) return entry;
    changed = true;
    return { ...entry, livePageDocumentId: documentId };
  });
  if (changed) commit(next);
}

export function dismissMeetingCompanionRecap(recapId: string): void {
  const next = cache.filter((entry) => entry.recapId !== recapId);
  if (next.length !== cache.length) commit(next);
}

export function clearAllMeetingCompanionRecaps(): void {
  commit([]);
}

export function useTenantMeetingCompanionRecaps(
  tenantId: string,
): readonly MeetingCompanionRecapRecord[] {
  return useSyncExternalStore(
    subscribeMeetingCompanionRecaps,
    () => getTenantMeetingCompanionRecaps(tenantId),
    () => EMPTY_RECAPS,
  );
}
