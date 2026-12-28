/**
 * Lightweight client-side store and 40ms frame batcher for collapsed activity
 * group one-line human summaries.
 *
 * Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
 * ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).
 */

import { registerTeamHubCacheCleaner } from "@/features/rooms/teamhub-cache-cleanup";
import type { TeamHubApi } from "@/features/teamhub/teamhub-api";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import {
  registerActivitySummaryStore,
  type ActivityGroupSummaryRecord,
} from "./activity-summary-bridge";
import type { ActivitySummaryRequestItem } from "./payload-builder";

export type { ActivityGroupSummaryRecord };

interface BatchResponsePayload {
  readonly summaries?: Readonly<Record<string, ActivityGroupSummaryRecord>>;
  readonly pending?: readonly string[];
}

const MAX_SUMMARY_CACHE = 2048;
const MAX_ASKED_KEYS = 4096;
const RETRY_DELAY_MS = 30_000;
const MAX_BATCH_ITEMS = 100;
const MAX_BATCH_BYTES = 256 * 1024;
const MAX_TRACKED_ROOMS = 64;
const BATCH_DEBOUNCE_MS = 40;
const FALLBACK_POLL_DELAYS_MS = [3500, 6000] as const;

function storeKey(roomId: string, segmentKey: string): string {
  return `${roomId}\0${segmentKey}`;
}

function normalizeSummaryRecord(
  value: unknown,
): ActivityGroupSummaryRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const zh = typeof record.zh === "string" ? record.zh.trim() : "";
  const en = typeof record.en === "string" ? record.en.trim() : "";
  if (!zh && !en) {
    return null;
  }
  const model =
    typeof record.model === "string" && record.model.trim()
      ? record.model.trim()
      : undefined;
  return model ? { en, model, zh } : { en, zh };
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
  readonly #retryAfter = new Map<string, number>();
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
        const state = this.#rooms.get(roomId);
        if (
          state &&
          !state.pollTimer &&
          !state.inFlight &&
          state.pendingItems.delete(segmentKey)
        ) {
          this.#cleanupRoomIfIdle(roomId);
        }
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
    if (this.#cache.has(key) || Date.now() < (this.#retryAfter.get(key) ?? 0))
      return;
    this.#markAsked(key);

    const roomState = this.#getOrCreateRoomState(roomId, api);
    roomState.api = api;
    if (roomState.pendingItems.has(item.segment_key)) {
      this.notifyRoomReady(roomId);
      return;
    }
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
    if (!roomState) return;
    if (roomState.pollTimer) {
      clearTimeout(roomState.pollTimer);
      roomState.pollTimer = undefined;
    }
    if (roomState.inFlight) {
      roomState.refetchAfterFlight = true;
      return;
    }
    if (roomState.pendingItems.size) void this.#flushRoomQueue(roomId, true);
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
    this.#retryAfter.delete(key);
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

  /** Discard pending work and cached results when the TeamHub session ends. */
  reset(): void {
    for (const roomState of this.#rooms.values()) {
      if (roomState.batchTimer) clearTimeout(roomState.batchTimer);
      if (roomState.pollTimer) clearTimeout(roomState.pollTimer);
    }
    this.#rooms.clear();
    this.#cache.clear();
    this.#retryAfter.clear();
    this.#endpointDisabled = false;
    for (const key of [...this.#listeners.keys()]) this.#emit(key);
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
    if (this.#retryAfter.size >= MAX_ASKED_KEYS && !this.#retryAfter.has(key)) {
      const oldest = this.#retryAfter.keys().next().value;
      if (oldest !== undefined) this.#retryAfter.delete(oldest);
    }
    this.#retryAfter.set(key, Date.now() + RETRY_DELAY_MS);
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

    if (state.inFlight) {
      if (readOnlyPoll) state.refetchAfterFlight = true;
      return;
    }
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
      // Only the newest batch may enqueue work. Older chunks still
      // receive cache hits without multiplying the generation budget.
      let readOnly = readOnlyPoll;
      for (const items of summaryBatches(batchItems)) {
        const payload = await postActivityGroupSummaryBatch(
          state.api,
          roomId,
          items,
          readOnly,
        );
        if (this.#rooms.get(roomId) !== state) return;
        if (payload === "not_found") {
          this.#endpointDisabled = true;
          for (const roomState of this.#rooms.values()) {
            if (roomState.batchTimer) clearTimeout(roomState.batchTimer);
            if (roomState.pollTimer) clearTimeout(roomState.pollTimer);
          }
          this.#rooms.clear();
          return;
        }
        readOnly = true;
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
          continue;
        }
        const pending = new Set<string>();
        if (Array.isArray(payload.pending)) {
          for (const pendingKey of payload.pending) {
            if (typeof pendingKey === "string" && pendingKey) {
              pending.add(pendingKey);
            }
          }
        }
        const rawSummaries =
          payload.summaries &&
          typeof payload.summaries === "object" &&
          !Array.isArray(payload.summaries)
            ? (payload.summaries as Record<string, unknown>)
            : null;
        for (const item of items) {
          const key = item.segment_key;
          const rawValue =
            rawSummaries &&
            Object.prototype.hasOwnProperty.call(rawSummaries, key)
              ? rawSummaries[key]
              : undefined;
          const normalized = normalizeSummaryRecord(rawValue);
          if (normalized) {
            this.put(roomId, key, normalized);
          }
          if (pending.has(key) && !this.get(roomId, key)) {
            state.pendingItems.set(key, item);
          } else {
            state.pendingItems.delete(key);
          }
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
      if (this.#rooms.get(roomId) === state) {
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
      // A single generation can take 25s, longer than both polls.
      // Visible groups still need their ready hint, with no more timers.
      for (const key of state.pendingItems.keys()) {
        if (!this.#listeners.has(storeKey(roomId, key))) {
          state.pendingItems.delete(key);
        }
      }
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

// Preserve chronological order inside each newest-first chunk. Leave
// space for the request envelope and count separators as UTF-8 bytes.
function* summaryBatches(items: readonly ActivitySummaryRequestItem[]) {
  const encoder = new TextEncoder();
  let end = items.length;
  let bytes = 64;
  for (let i = end - 1; i >= 0; i--) {
    const size = encoder.encode(JSON.stringify(items[i])).length + 1;
    if (
      end > i + 1 &&
      (end - i > MAX_BATCH_ITEMS || bytes + size > MAX_BATCH_BYTES)
    ) {
      yield items.slice(i + 1, end);
      end = i + 1;
      bytes = 64;
    }
    bytes += size;
  }
  yield items.slice(0, end);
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
      return result.error?.error?.code ? null : "not_found";
    }
    if (!result.response.ok || !result.data) {
      return null;
    }
    return result.data;
  } catch (error) {
    // The typed client throws on non-2xx responses. An unregistered
    // route has no error envelope, whereas a missing Room has a code.
    if (error instanceof TeamHubError && error.code === "HTTP_404") {
      return "not_found";
    }
    return null;
  }
}

export const activitySummaryStore = new ActivitySummaryStore();

registerActivitySummaryStore(activitySummaryStore);

// The browser API instance survives sign-out and reauthentication.
registerTeamHubCacheCleaner(() => activitySummaryStore.reset());

/**
 * Triggers an immediate read-only refresh for pending collapsed activity group
 * summaries in `roomId` when TeamHub broadcasts `room-activity-summaries`.
 */
export function notifyRoomActivitySummariesReady(roomId: string): void {
  activitySummaryStore.notifyRoomReady(roomId);
}
