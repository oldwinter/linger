import { useSyncExternalStore } from "react";

import type {
  EntityCategory,
  PrivacyPolicyMode,
} from "@/features/privacy-router/api";

import type { AirlockRedactionPreview } from "./redaction-preview";

const MAX_VOLATILE_RECORDS = 48;

export interface VolatileAirlockMessageRecord {
  readonly messageId: string;
  readonly roomId: string;
  readonly policyMode: PrivacyPolicyMode;
  readonly originalText: string;
  readonly redactedText: string;
  readonly totalMasked: number;
  readonly blockedCount: number;
  readonly entityCounts: Readonly<Partial<Record<EntityCategory, number>>>;
  readonly recordedAt: string;
}

const records = new Map<string, VolatileAirlockMessageRecord>();
const listeners = new Set<() => void>();
let snapshotVersion = 0;
let cachedList: readonly VolatileAirlockMessageRecord[] = [];
let cachedVersion = -1;

function notify(): void {
  snapshotVersion += 1;
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Stores a volatile, in-RAM-only redaction snapshot for a sent Room message so
 * the sender can hover or toggle between original and Airlock-masked cloud
 * views during this tab session. Never persisted to storage or transmitted.
 */
export function recordVolatileAirlockMessage(input: {
  readonly messageId: string;
  readonly roomId: string;
  readonly originalText: string;
  readonly preview: AirlockRedactionPreview;
}): void {
  if (!input.messageId || input.preview.totalMasked <= 0) return;
  if (records.has(input.messageId)) {
    records.delete(input.messageId);
  }
  records.set(input.messageId, {
    messageId: input.messageId,
    roomId: input.roomId,
    policyMode: input.preview.policyMode,
    originalText: input.originalText,
    redactedText: input.preview.redactedText,
    totalMasked: input.preview.totalMasked,
    blockedCount: input.preview.blockedCount,
    entityCounts: input.preview.entityCounts,
    recordedAt: new Date().toISOString(),
  });
  while (records.size > MAX_VOLATILE_RECORDS) {
    const oldestKey = records.keys().next().value;
    if (oldestKey === undefined) break;
    records.delete(oldestKey);
  }
  notify();
}

/** Clears every volatile redaction snapshot (invoked on vault purge or tests). */
export function purgeVolatileAirlockMessages(roomId?: string): void {
  if (!roomId) {
    if (records.size === 0) return;
    records.clear();
    notify();
    return;
  }
  let removed = false;
  for (const [key, value] of records.entries()) {
    if (value.roomId === roomId) {
      records.delete(key);
      removed = true;
    }
  }
  if (removed) notify();
}

function getAllSnapshot(): readonly VolatileAirlockMessageRecord[] {
  if (cachedVersion !== snapshotVersion) {
    cachedList = [...records.values()].reverse();
    cachedVersion = snapshotVersion;
  }
  return cachedList;
}

export function useVolatileAirlockMessage(
  messageId: string,
): VolatileAirlockMessageRecord | undefined {
  return useSyncExternalStore(
    subscribe,
    () => records.get(messageId),
    () => undefined,
  );
}

export function useRoomVolatileAirlockMessages(
  roomId: string,
): readonly VolatileAirlockMessageRecord[] {
  const all = useSyncExternalStore(
    subscribe,
    getAllSnapshot,
    () => [] as readonly VolatileAirlockMessageRecord[],
  );
  return all.filter((entry) => entry.roomId === roomId);
}
