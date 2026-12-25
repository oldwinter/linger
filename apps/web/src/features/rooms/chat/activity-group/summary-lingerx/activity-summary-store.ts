/**
 * Lightweight client-side store and 40ms frame batcher for collapsed activity
 * group one-line human summaries.
 *
 * Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
 * ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
 */

import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import type { ActivitySummaryRequestItem } from "./payload-builder";

export interface ActivityGroupSummaryRecord {
  readonly zh: string;
  readonly en: string;
  readonly model?: string;
}

interface BatchResponsePayload {
  readonly summaries?: Readonly<Record<string, ActivityGroupSummaryRecord>>;
  readonly pending?: readonly string[];
}

const MAX_SUMMARY_CACHE = 2048;
const MAX_ASKED_KEYS = 4096;
const MAX_TRACKED_ROOMS = 64;
const BATCH_DEBOUNCE_MS = 40;
const FALLBACK_POLL_DELAYS_MS = [3500, 6000] as const;

function storeKey(roomId: string, segmentKey: string): string {
  return `${roomId}\0${segmentKey}`;
}

interface RoomBatchState {
  api: TeamHubApi;
  queued: Map<string, ActivitySummaryRequestItem>;
  pendingItems: Map<string, ActivitySummaryRequestItem>;
  batchTimer?: ReturnType<typeof setTimeout>;
  pollTimer?: ReturnType<typeof setTimeout>;
  pollAttempt: number;
  inFlight: boolean;
  refetchAfterFlight: boolean;
}

class ActivitySummaryStore {
  readonly #cache = new Map<string, ActivityGroupSummaryRecord>();
  readonly #asked = new Set<string>();
  readonly #listeners = new Map<string, Set<() => void>>();
  readonly #rooms = new Map<string, RoomBatchState>();
  #endpointDisabled = false;

  get(
    roomId: string,
    segmentKey: string,
  ): ActivityGroupSummaryRecord | undefined {
    if (!roomId || !segmentKey) return undefined;
    return this.#cache.get(storeKey(roomId, segmentKey));
  }

  subscribe(
    roomId: string,
    segmentKey: string,
    listener: () => void,
  ): () => void {
    const key = storeKey(roomId, segmentKey);
    let set = this.#listeners.get(key);
    if (!set) {
      set = new Set();
      this.#listeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.#listeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.#listeners.delete(key);
      }
    };
  }

  request(
    api: TeamHubApi,
    roomId: string,
    item: ActivitySummaryRequestItem,
  ): void {
    if (this.#endpointDisabled || !roomId || !item.segment_key) return;
    const key = storeKey(roomId, item.segment_key);
    if (this.#cache.has(key) || this.#asked.has(key)) return;
    this.#markAsked(key);

    const roomState = this.#getOrCreateRoomState(roomId, api);
    roomState.api = api;
    roomState.queued.set(item.segment_key, item);
    if (!roomState.batchTimer) {
      roomState.batchTimer = setTimeout(() => {
        roomState.batchTimer = undefined;
        void this.#flushRoomQueue(roomId, false);
      }, BATCH_DEBOUNCE_MS);
    }
  }

  notifyRoomReady(roomId: string): void {
    if (this.#endpointDisabled || !roomId) return;
    const roomState = this.#rooms.get(roomId);
    if (!roomState || roomState.pendingItems.size === 0) return;
    if (roomState.pollTimer) {
      clearTimeout(roomState.pollTimer);
      roomState.pollTimer = undefined;
    }
    if (roomState.inFlight) {
      roomState.refetchAfterFlight = true;
      return;
    }
    void this.#flushRoomQueue(roomId, true);
  }

  /** Directly seeds a cached summary (used by realtime hydration and tests). */
  put(
    roomId: string,
    segmentKey: string,
    record: ActivityGroupSummaryRecord,
  ): void {
    const key = storeKey(roomId, segmentKey);
    const prev = this.#cache.get(key);
    if (
      prev &&
      prev.zh === record.zh &&
      prev.en === record.en &&
      prev.model === record.model
    ) {
      return;
    }
    if (this.#cache.size >= MAX_SUMMARY_CACHE && !this.#cache.has(key)) {
      const oldest = this.#cache.keys().next().value;
      if (oldest !== undefined) this.#cache.delete(oldest);
    }
    this.#cache.set(key, record);
    const roomState = this.#rooms.get(roomId);
    if (roomState) {
      roomState.pendingItems.delete(segmentKey);
      if (roomState.pendingItems.size === 0 && roomState.pollTimer) {
        clearTimeout(roomState.pollTimer);
        roomState.pollTimer = undefined;
      }
      this.#cleanupRoomIfIdle(roomId);
    }
    this.#emit(key);
  }

  /** Returns the number of currently pending segment keys (all rooms or one). */
  pendingCount(roomId?: string): number {
    if (roomId !== undefined) {
      return this.#rooms.get(roomId)?.pendingItems.size ?? 0;
    }
    let total = 0;
    for (const roomState of this.#rooms.values()) {
      total += roomState.pendingItems.size;
    }
    return total;
  }

  /** Returns the number of rooms currently tracked with active queues/timers. */
  trackedRoomCount(): number {
    return this.#rooms.size;
  }

  /** Clears all cached entries and timers (test helper). */
  reset(): void {
    for (const roomState of this.#rooms.values()) {
      if (roomState.batchTimer) clearTimeout(roomState.batchTimer);
      if (roomState.pollTimer) clearTimeout(roomState.pollTimer);
    }
    this.#rooms.clear();
    this.#cache.clear();
    this.#asked.clear();
    this.#endpointDisabled = false;
  }

  #getOrCreateRoomState(roomId: string, api: TeamHubApi): RoomBatchState {
    let state = this.#rooms.get(roomId);
    if (!state) {
      if (this.#rooms.size >= MAX_TRACKED_ROOMS) {
        this.#evictOldestRoom();
      }
      state = {
        api,
        queued: new Map(),
        pendingItems: new Map(),
        pollAttempt: 0,
        inFlight: false,
        refetchAfterFlight: false,
      };
      this.#rooms.set(roomId, state);
    }
    return state;
  }

  #evictOldestRoom(): void {
    const oldestKey = this.#rooms.keys().next().value;
    if (oldestKey === undefined) return;
    const oldest = this.#rooms.get(oldestKey);
    if (oldest) {
      if (oldest.batchTimer) clearTimeout(oldest.batchTimer);
      if (oldest.pollTimer) clearTimeout(oldest.pollTimer);
      oldest.batchTimer = undefined;
      oldest.pollTimer = undefined;
      oldest.queued.clear();
      oldest.pendingItems.clear();
    }
    this.#rooms.delete(oldestKey);
  }

  #markAsked(key: string): void {
    if (this.#asked.size >= MAX_ASKED_KEYS && !this.#asked.has(key)) {
      const oldest = this.#asked.values().next().value;
      if (oldest !== undefined) this.#asked.delete(oldest);
    }
    this.#asked.add(key);
  }

  #emit(key: string): void {
    const listeners = this.#listeners.get(key);
    if (!listeners) return;
    for (const listener of [...listeners]) {
      listener();
    }
  }

  async #flushRoomQueue(roomId: string, readOnlyPoll: boolean): Promise<void> {
    const state = this.#rooms.get(roomId);
    if (!state || this.#endpointDisabled) return;

    const batchItems: ActivitySummaryRequestItem[] = [];
    if (readOnlyPoll) {
      for (const item of state.pendingItems.values()) {
        if (!this.#cache.has(storeKey(roomId, item.segment_key))) {
          batchItems.push(item);
        }
      }
    } else {
      for (const item of state.queued.values()) {
        if (!this.#cache.has(storeKey(roomId, item.segment_key))) {
          batchItems.push(item);
        }
      }
      state.queued.clear();
    }

    if (batchItems.length === 0) {
      this.#cleanupRoomIfIdle(roomId);
      return;
    }

    state.inFlight = true;
    try {
      const payload = await postActivityGroupSummaryBatch(
        state.api,
        roomId,
        batchItems,
        readOnlyPoll,
      );
      if (payload === "not_found") {
        this.#endpointDisabled = true;
        for (const roomState of this.#rooms.values()) {
          if (roomState.batchTimer) clearTimeout(roomState.batchTimer);
          if (roomState.pollTimer) clearTimeout(roomState.pollTimer);
        }
        this.#rooms.clear();
        return;
      }
      if (!payload) {
        if (readOnlyPoll && state.pendingItems.size > 0) {
          this.#scheduleFallbackPoll(roomId, state);
        }
        return;
      }

      const itemByKey = new Map(
        batchItems.map((item) => [item.segment_key, item] as const),
      );
      if (payload.summaries) {
        for (const [segKey, value] of Object.entries(payload.summaries)) {
          if (value && (value.zh?.trim() || value.en?.trim())) {
            this.put(roomId, segKey, {
              zh: value.zh?.trim() ?? "",
              en: value.en?.trim() ?? "",
              ...(value.model ? { model: value.model } : {}),
            });
          }
        }
      }

      const stillPending = new Set(payload.pending ?? []);
      for (const item of batchItems) {
        const resolved = this.#cache.has(storeKey(roomId, item.segment_key));
        if (!resolved && stillPending.has(item.segment_key)) {
          state.pendingItems.set(item.segment_key, item);
        } else {
          state.pendingItems.delete(item.segment_key);
        }
      }
      for (const segKey of stillPending) {
        if (
          !this.#cache.has(storeKey(roomId, segKey)) &&
          itemByKey.has(segKey)
        ) {
          state.pendingItems.set(segKey, itemByKey.get(segKey)!);
        }
      }

      if (state.pendingItems.size > 0) {
        if (!readOnlyPoll) {
          state.pollAttempt = 0;
        }
        this.#scheduleFallbackPoll(roomId, state);
      } else {
        state.pollAttempt = 0;
        if (state.pollTimer) {
          clearTimeout(state.pollTimer);
          state.pollTimer = undefined;
        }
      }
    } finally {
      state.inFlight = false;
      if (!this.#endpointDisabled) {
        if (state.queued.size > 0) {
          void this.#flushRoomQueue(roomId, false);
        } else if (state.refetchAfterFlight) {
          state.refetchAfterFlight = false;
          void this.#flushRoomQueue(roomId, true);
        } else {
          this.#cleanupRoomIfIdle(roomId);
        }
      }
    }
  }

  #scheduleFallbackPoll(roomId: string, state: RoomBatchState): void {
    if (state.pollTimer) return;
    if (state.pollAttempt >= FALLBACK_POLL_DELAYS_MS.length) {
      // Fallback polling exhausted: release pending state and timer references
      // so abandoned or failed rooms cannot retain memory indefinitely.
      state.pendingItems.clear();
      state.pollAttempt = 0;
      state.refetchAfterFlight = false;
      return;
    }
    const delay = FALLBACK_POLL_DELAYS_MS[state.pollAttempt]!;
    state.pollAttempt += 1;
    state.pollTimer = setTimeout(() => {
      state.pollTimer = undefined;
      void this.#flushRoomQueue(roomId, true);
    }, delay);
  }

  #cleanupRoomIfIdle(roomId: string): void {
    const state = this.#rooms.get(roomId);
    if (
      state &&
      !state.inFlight &&
      !state.batchTimer &&
      !state.pollTimer &&
      state.queued.size === 0 &&
      state.pendingItems.size === 0
    ) {
      this.#rooms.delete(roomId);
    }
  }
}

async function postActivityGroupSummaryBatch(
  api: TeamHubApi,
  roomId: string,
  items: readonly ActivitySummaryRequestItem[],
  readOnly: boolean,
): Promise<BatchResponsePayload | "not_found" | null> {
  try {
    const result = await api.POST(
      "/v0/rooms/{roomId}/activity-group-summaries/batch",
      {
        params: { path: { roomId } },
        body: {
          read_only: readOnly,
          items: items.map((item) => ({
            segment_key: item.segment_key,
            entry_signature: item.entry_signature,
            entries: [...item.entries],
          })),
        },
        cache: "no-store",
      },
    );
    if (result.response.status === 404) {
      return "not_found";
    }
    if (!result.response.ok || !result.data) {
      return null;
    }
    return result.data;
  } catch {
    return null;
  }
}

export const activitySummaryStore = new ActivitySummaryStore();

/**
 * Triggers an immediate read-only refresh for pending collapsed activity group
 * summaries in `roomId` when TeamHub broadcasts `room-activity-summaries`.
 */
export function notifyRoomActivitySummariesReady(roomId: string): void {
  activitySummaryStore.notifyRoomReady(roomId);
}
