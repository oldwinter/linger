import { useSyncExternalStore } from "react";

import type { MeetingCompanionRecapRecord } from "./meeting-minutes-builder";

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

function readFromStorage(): MeetingCompanionRecapRecord[] {
  try {
    const raw = localStorage.getItem(MEETING_COMPANION_RECAP_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is MeetingCompanionRecapRecord =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as MeetingCompanionRecapRecord).recapId === "string" &&
        typeof (item as MeetingCompanionRecapRecord).tenantId === "string" &&
        typeof (item as MeetingCompanionRecapRecord).title === "string",
    );
  } catch {
    return [];
  }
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
  const deduped = cache.filter(
    (entry) =>
      entry.recapId !== recap.recapId && entry.captureId !== recap.captureId,
  );
  commit([recap, ...deduped]);
}

export function toggleMeetingRecapActionItem(
  recapId: string,
  actionItemId: string,
): void {
  let changed = false;
  const next = cache.map((entry) => {
    if (entry.recapId !== recapId) return entry;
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
