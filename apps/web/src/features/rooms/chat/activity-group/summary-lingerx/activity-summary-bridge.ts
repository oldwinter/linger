import type { TeamHubApi } from "@/features/teamhub/teamhub-api";

import type { ActivityEntry } from "../activity-group-model";

export interface ActivityGroupSummaryRecord {
  readonly zh: string;
  readonly en: string;
  readonly model?: string;
}

export interface ActivitySummaryRequestItemLike {
  readonly segment_key: string;
  readonly entry_signature: string;
  readonly entries: readonly unknown[];
}

export interface ActivitySummaryStoreBridge {
  get(
    roomId: string,
    segmentKey: string,
  ): ActivityGroupSummaryRecord | undefined;
  subscribe(
    roomId: string,
    segmentKey: string,
    listener: () => void,
  ): () => void;
  request(
    api: TeamHubApi,
    roomId: string,
    item: ActivitySummaryRequestItemLike,
  ): void;
  notifyRoomReady(roomId: string): void;
}

export type ActivitySummaryRequestBuilder = (
  entries: readonly ActivityEntry[],
  actorDisplayNames: Readonly<Record<string, string>>,
) => ActivitySummaryRequestItemLike | null;

export interface ActivitySummaryRuntimeBridge {
  readonly store: ActivitySummaryStoreBridge;
  readonly buildRequestItem: ActivitySummaryRequestBuilder;
}

let registeredStore: ActivitySummaryStoreBridge | null = null;
let registeredBuilder: ActivitySummaryRequestBuilder | null = null;
let combinedRuntime: ActivitySummaryRuntimeBridge | null = null;
let runtimeLoadPromise: Promise<ActivitySummaryRuntimeBridge | null> | null =
  null;
const runtimeReadyListeners = new Set<() => void>();

function syncCombinedRuntime(): void {
  if (!registeredStore || !registeredBuilder) return;
  if (
    combinedRuntime &&
    combinedRuntime.store === registeredStore &&
    combinedRuntime.buildRequestItem === registeredBuilder
  ) {
    return;
  }
  combinedRuntime = {
    buildRequestItem: registeredBuilder,
    store: registeredStore,
  };
  for (const listener of runtimeReadyListeners) {
    listener();
  }
}

export function registerActivitySummaryStore(
  store: ActivitySummaryStoreBridge,
): void {
  registeredStore = store;
  syncCombinedRuntime();
}

export function registerActivitySummaryBuilder(
  builder: ActivitySummaryRequestBuilder,
): void {
  registeredBuilder = builder;
  syncCombinedRuntime();
}

export function getActivitySummaryRuntime(): ActivitySummaryRuntimeBridge | null {
  return combinedRuntime;
}

export function subscribeActivitySummaryRuntime(
  listener: () => void,
): () => void {
  runtimeReadyListeners.add(listener);
  return () => {
    runtimeReadyListeners.delete(listener);
  };
}

/**
 * Loads the activity-group summary store and payload builder on demand so
 * Rooms without settled collapsed activity groups keep them off the static
 * Room Chat bundle graph.
 */
export function loadActivitySummaryRuntime(): Promise<ActivitySummaryRuntimeBridge | null> {
  if (combinedRuntime) return Promise.resolve(combinedRuntime);
  if (!runtimeLoadPromise) {
    runtimeLoadPromise = import("./activity-summary-runtime")
      .then(() => combinedRuntime)
      .catch((error: unknown) => {
        runtimeLoadPromise = null;
        throw error;
      });
  }
  return runtimeLoadPromise;
}

/**
 * Triggers an immediate read-only refresh for pending collapsed activity group
 * summaries in `roomId` when TeamHub broadcasts `room-activity-summaries`.
 * When the lazy summary store has not loaded yet, no pending summaries exist.
 */
export function notifyRoomActivitySummariesReady(roomId: string): void {
  registeredStore?.notifyRoomReady(roomId);
}
