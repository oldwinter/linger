import { useSyncExternalStore } from "react";

import type {
  AirlockAuditEvent,
  PrivacyClassifierEngine,
  PrivacyPolicyMode,
} from "@/features/privacy-router/api";
import {
  ENTITY_CATEGORIES,
  type EntityCategory,
} from "@/features/privacy-router/entity-categories";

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

/**
 * Secret-free backend Airlock protection receipt attributed to an Agent reply
 * message during the current tab session. Counts reflect actual daemon proxy
 * masking and local rehydration (including background tool reads).
 */
export interface VolatileAirlockRunReceipt {
  readonly messageId: string;
  readonly roomId: string;
  readonly totalMasked: number;
  readonly totalRehydrated: number;
  readonly requestCount: number;
  readonly entityCounts: Readonly<Partial<Record<EntityCategory, number>>>;
  readonly routeFrom?: string;
  readonly routeTo?: string;
  readonly engineUsed?: PrivacyClassifierEngine;
  readonly recordedAt: string;
}

const records = new Map<string, VolatileAirlockMessageRecord>();
const runReceipts = new Map<string, VolatileAirlockRunReceipt>();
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

/**
 * Stores or merges a secret-free backend Airlock receipt for an Agent reply
 * message so the Room timeline shows what the local proxy actually hid and
 * restored during that turn (including tool-fetched files/logs).
 */
export function recordVolatileAirlockRunReceipt(input: {
  readonly messageId: string;
  readonly roomId: string;
  readonly totalMasked: number;
  readonly totalRehydrated: number;
  readonly requestCount: number;
  readonly entityCounts: Readonly<Partial<Record<EntityCategory, number>>>;
  readonly routeFrom?: string;
  readonly routeTo?: string;
  readonly engineUsed?: PrivacyClassifierEngine;
}): void {
  if (
    !input.messageId ||
    (input.totalMasked <= 0 && input.totalRehydrated <= 0)
  )
    return;
  const existing = runReceipts.get(input.messageId);
  if (existing) {
    runReceipts.delete(input.messageId);
    const mergedCounts: Partial<Record<EntityCategory, number>> = {
      ...existing.entityCounts,
    };
    for (const cat of ENTITY_CATEGORIES) {
      const value = input.entityCounts[cat];
      if (typeof value === "number" && value > 0) {
        mergedCounts[cat] = (mergedCounts[cat] ?? 0) + value;
      }
    }
    runReceipts.set(input.messageId, {
      messageId: input.messageId,
      roomId: input.roomId,
      totalMasked: existing.totalMasked + input.totalMasked,
      totalRehydrated: existing.totalRehydrated + input.totalRehydrated,
      requestCount: existing.requestCount + input.requestCount,
      entityCounts: mergedCounts,
      routeFrom: input.routeFrom ?? existing.routeFrom,
      routeTo:
        input.routeTo && input.routeTo !== "local"
          ? input.routeTo
          : existing.routeTo,
      engineUsed: input.engineUsed ?? existing.engineUsed,
      recordedAt: new Date().toISOString(),
    });
  } else {
    runReceipts.set(input.messageId, {
      messageId: input.messageId,
      roomId: input.roomId,
      totalMasked: input.totalMasked,
      totalRehydrated: input.totalRehydrated,
      requestCount: Math.max(1, input.requestCount),
      entityCounts: { ...input.entityCounts },
      routeFrom: input.routeFrom,
      routeTo: input.routeTo,
      engineUsed: input.engineUsed,
      recordedAt: new Date().toISOString(),
    });
  }
  while (runReceipts.size > MAX_VOLATILE_RECORDS) {
    const oldestKey = runReceipts.keys().next().value;
    if (oldestKey === undefined) break;
    runReceipts.delete(oldestKey);
  }
  notify();
}

export interface AggregatedAirlockDelta {
  readonly totalMasked: number;
  readonly totalRehydrated: number;
  readonly requestCount: number;
  readonly entityCounts: Readonly<Partial<Record<EntityCategory, number>>>;
  readonly routeFrom?: string;
  readonly routeTo?: string;
  readonly engineUsed?: PrivacyClassifierEngine;
}

/**
 * Aggregates newly observed backend pseudonymization events into a single
 * secret-free turn receipt delta.
 */
export function aggregateAirlockMaskingEvents(
  events: readonly AirlockAuditEvent[],
): AggregatedAirlockDelta | null {
  let totalMasked = 0;
  let totalRehydrated = 0;
  let requestCount = 0;
  let routeFrom: string | undefined;
  let routeTo: string | undefined;
  let engineUsed: PrivacyClassifierEngine | undefined;
  const entityCounts: Partial<Record<EntityCategory, number>> = {};
  for (const event of events) {
    if (event.action !== "pseudonymize") continue;
    if (event.total_masked <= 0 && event.rehydrated_count <= 0) continue;
    totalMasked += event.total_masked;
    totalRehydrated += event.rehydrated_count;
    requestCount += 1;
    if (event.route_from) routeFrom = event.route_from;
    if (event.route_to && event.route_to !== "local") routeTo = event.route_to;
    if (event.engine_used) engineUsed = event.engine_used;
    if (event.entity_counts) {
      for (const cat of ENTITY_CATEGORIES) {
        const count = event.entity_counts[cat];
        if (typeof count === "number" && count > 0) {
          entityCounts[cat] = (entityCounts[cat] ?? 0) + count;
        }
      }
    }
  }
  if (requestCount === 0) return null;
  return {
    totalMasked,
    totalRehydrated,
    requestCount,
    entityCounts,
    ...(routeFrom ? { routeFrom } : {}),
    ...(routeTo ? { routeTo } : {}),
    ...(engineUsed ? { engineUsed } : {}),
  };
}

/** Clears every volatile redaction snapshot and run receipt (invoked on vault purge or tests). */
export function purgeVolatileAirlockMessages(roomId?: string): void {
  if (!roomId) {
    if (records.size === 0 && runReceipts.size === 0) return;
    records.clear();
    runReceipts.clear();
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
  for (const [key, value] of runReceipts.entries()) {
    if (value.roomId === roomId) {
      runReceipts.delete(key);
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

export function useVolatileAirlockRunReceipt(
  messageId: string,
): VolatileAirlockRunReceipt | undefined {
  return useSyncExternalStore(
    subscribe,
    () => runReceipts.get(messageId),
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
