import { QueryClient, QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import type { TeamHubRoomRunCancelResult } from "@/features/teamhub/teamhub-types";

import {
  beginRunStop,
  INITIAL_RUN_STOP_RETRY_STATE,
  matchesStopAttempt,
  matchesStopRequest,
  matchesStopRun,
  receiveRunStopAck,
  receiveRunStopFailure,
  receiveRunStopTimeout,
  reconcileRunStopActiveRun,
  RUN_STOP_TIMEOUT_MS,
  type RunStopRetryState,
} from "./stop-retry-state";

interface PersistedStopEntry {
  state: RunStopRetryState;
  listeners: Set<() => void>;
  timeoutHandle: ReturnType<typeof setTimeout> | null;
  activeAttemptSeq: number;
}

interface OwnerStopStore {
  slots: Map<string, PersistedStopEntry>;
  attemptCounter: number;
  sentinelBound: boolean;
}

const DEFAULT_STORE_OWNER: object = {};
const SENTINEL_QUERY_KEY = ["__lx_stop_retry_session_sentinel__"] as const;
const storesByOwner = new WeakMap<object, OwnerStopStore>();

function normalizeRoomKey(scopeKey: string | readonly string[]): string {
  if (typeof scopeKey === "string") {
    return scopeKey.length > 0 ? scopeKey : "__default_scope__";
  }
  return scopeKey.length > 0 ? scopeKey.join("\u001f") : "__default_scope__";
}

function storeSlotKey(roomKey: string, controlKey: string): string {
  return `${roomKey}\u0000${controlKey}`;
}

function clearSlotTimeout(entry: PersistedStopEntry) {
  if (entry.timeoutHandle !== null) {
    clearTimeout(entry.timeoutHandle);
    entry.timeoutHandle = null;
  }
}

function emitSlot(entry: PersistedStopEntry) {
  for (const listener of entry.listeners) {
    listener();
  }
}

function destroyAllSlots(ownerStore: OwnerStopStore) {
  for (const [key, entry] of ownerStore.slots.entries()) {
    clearSlotTimeout(entry);
    entry.activeAttemptSeq = 0;
    if (entry.state.phase !== "idle") {
      entry.state = INITIAL_RUN_STOP_RETRY_STATE;
      emitSlot(entry);
    }
    if (entry.listeners.size === 0) {
      ownerStore.slots.delete(key);
    }
  }
}

function getOwnerStore(owner: object): OwnerStopStore {
  let ownerStore = storesByOwner.get(owner);
  if (!ownerStore) {
    ownerStore = {
      slots: new Map(),
      attemptCounter: 0,
      sentinelBound: false,
    };
    storesByOwner.set(owner, ownerStore);
  }
  const resolvedStore = ownerStore;
  if (owner instanceof QueryClient) {
    // Seed a sentinel query with `gcTime: Infinity` so default 5-minute QueryClient
    // garbage collection never evicts it while active stops exist, while `queryClient.clear()`
    // (logout / account switch) still removes it immediately and wipes all slots & timers.
    owner.setQueryDefaults(SENTINEL_QUERY_KEY, { gcTime: Infinity });
    if (
      !owner.getQueryCache().find({ queryKey: SENTINEL_QUERY_KEY, exact: true })
    ) {
      const sentinel = owner.getQueryCache().build(owner, {
        queryKey: SENTINEL_QUERY_KEY,
        gcTime: Infinity,
      });
      sentinel.setData(1);
    }
    if (!resolvedStore.sentinelBound) {
      resolvedStore.sentinelBound = true;
      owner.getQueryCache().subscribe((event) => {
        if (
          event.type === "removed" &&
          event.query.queryKey[0] === SENTINEL_QUERY_KEY[0]
        ) {
          destroyAllSlots(resolvedStore);
        }
      });
    }
  }
  return resolvedStore;
}

function getOrCreateSlot(
  ownerStore: OwnerStopStore,
  slotKey: string,
): PersistedStopEntry {
  let entry = ownerStore.slots.get(slotKey);
  if (!entry) {
    entry = {
      state: INITIAL_RUN_STOP_RETRY_STATE,
      listeners: new Set(),
      timeoutHandle: null,
      activeAttemptSeq: 0,
    };
    ownerStore.slots.set(slotKey, entry);
  }
  return entry;
}

function setSlotState(entry: PersistedStopEntry, next: RunStopRetryState) {
  if (entry.state === next) return;
  entry.state = next;
  if (next.phase !== "stopping") {
    clearSlotTimeout(entry);
    entry.activeAttemptSeq = 0;
  }
  emitSlot(entry);
}

/**
 * Purges all stop-retry entries belonging to `scopeKey` (e.g. when leaving a Room
 * or when all active Runs in the Room terminate) so returning later never revives
 * stale `retry_required` or `stopping` state.
 */
export function clearRoomStopRetryState(
  queryClient: QueryClient | undefined,
  scopeKey: string | readonly string[],
) {
  const owner = queryClient ?? DEFAULT_STORE_OWNER;
  const ownerStore = storesByOwner.get(owner);
  if (!ownerStore) return;
  const roomKey = normalizeRoomKey(scopeKey);
  const prefix = `${roomKey}\u0000`;
  for (const [key, entry] of ownerStore.slots.entries()) {
    if (!key.startsWith(prefix)) continue;
    clearSlotTimeout(entry);
    entry.activeAttemptSeq = 0;
    if (entry.state.phase !== "idle") {
      entry.state = INITIAL_RUN_STOP_RETRY_STATE;
      emitSlot(entry);
    }
    if (entry.listeners.size === 0) {
      ownerStore.slots.delete(key);
    }
  }
}

/** Test-only helper to clear the fallback store outside a QueryClientProvider. */
export function resetRunStopRetryStoreForTests() {
  const ownerStore = storesByOwner.get(DEFAULT_STORE_OWNER);
  if (!ownerStore) return;
  destroyAllSlots(ownerStore);
  ownerStore.slots.clear();
}

export function useRunStopRetry({
  cancel,
  controlKey,
  runId,
  scopeKey,
  timeoutMs = RUN_STOP_TIMEOUT_MS,
}: {
  cancel: (requestId: string) => Promise<TeamHubRoomRunCancelResult>;
  controlKey: string;
  runId: string;
  scopeKey: readonly string[];
  timeoutMs?: number;
}) {
  const queryClient = useContext(QueryClientContext);
  const storeOwner = queryClient ?? DEFAULT_STORE_OWNER;
  const ownerStore = getOwnerStore(storeOwner);
  const roomKey = normalizeRoomKey(scopeKey);
  const slotKey = storeSlotKey(roomKey, controlKey);
  const [, setVersion] = useState(0);
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;

  const entry = getOrCreateSlot(ownerStore, slotKey);

  // Immediately invalidate stale state from a previous runId or roomKey before render.
  const effectiveState = matchesStopRun(entry.state, roomKey, runId)
    ? entry.state
    : INITIAL_RUN_STOP_RETRY_STATE;

  useEffect(() => {
    const activeOwnerStore = getOwnerStore(storeOwner);
    // Switching to another room immediately purges stale entries from prior rooms.
    for (const [key, candidate] of activeOwnerStore.slots.entries()) {
      if (
        candidate.state.phase !== "idle" &&
        candidate.state.roomKey !== roomKey &&
        candidate.listeners.size === 0
      ) {
        clearSlotTimeout(candidate);
        candidate.activeAttemptSeq = 0;
        candidate.state = INITIAL_RUN_STOP_RETRY_STATE;
        activeOwnerStore.slots.delete(key);
      }
    }

    const slot = getOrCreateSlot(activeOwnerStore, slotKey);
    const reconciled = reconcileRunStopActiveRun(slot.state, {
      activeRoomKey: roomKey,
      activeRunId: runId,
    });
    if (reconciled !== slot.state) {
      setSlotState(slot, reconciled);
    }

    const notify = () => setVersion((v) => v + 1);
    slot.listeners.add(notify);
    return () => {
      slot.listeners.delete(notify);
      if (slot.listeners.size === 0 && slot.state.phase === "idle") {
        clearSlotTimeout(slot);
        activeOwnerStore.slots.delete(slotKey);
      }
    };
  }, [roomKey, runId, slotKey, storeOwner]);

  const requestStop = useCallback(() => {
    const activeOwnerStore = getOwnerStore(storeOwner);
    const slot = getOrCreateSlot(activeOwnerStore, slotKey);
    const reconciled = reconcileRunStopActiveRun(slot.state, {
      activeRoomKey: roomKey,
      activeRunId: runId,
    });
    if (reconciled !== slot.state) {
      setSlotState(slot, reconciled);
    }
    if (
      (slot.state.phase === "stopping" || slot.state.phase === "stopped") &&
      matchesStopRun(slot.state, roomKey, runId)
    ) {
      return;
    }

    const nowMs = Date.now();
    activeOwnerStore.attemptCounter += 1;
    const allocatedSeq = activeOwnerStore.attemptCounter;
    const started = beginRunStop(slot.state, {
      roomKey,
      runId,
      nowMs,
      createRequestId: createTeamHubIdempotencyKey,
      attemptSeq: allocatedSeq,
    });
    if (started === slot.state && started.phase === "stopping") {
      return;
    }
    const { requestId, attemptSeq } = started;
    if (
      slot.activeAttemptSeq === attemptSeq &&
      slot.state.phase === "stopping"
    ) {
      return;
    }

    slot.activeAttemptSeq = attemptSeq;
    clearSlotTimeout(slot);
    setSlotState(slot, started);

    // Arm the 8-second confirmation watchdog strictly bound to (roomKey, runId, requestId, attemptSeq).
    slot.timeoutHandle = setTimeout(() => {
      const current = activeOwnerStore.slots.get(slotKey);
      if (!current) return;
      const timedOut = receiveRunStopTimeout(current.state, {
        roomKey,
        runId,
        requestId,
        nowMs: Date.now(),
        timeoutMs,
        attemptSeq,
      });
      if (timedOut !== current.state) {
        setSlotState(current, timedOut);
      }
    }, timeoutMs);

    const cancelFn = cancelRef.current;
    let cancelPromise: Promise<TeamHubRoomRunCancelResult>;
    try {
      cancelPromise = Promise.resolve(cancelFn(requestId));
    } catch (error) {
      cancelPromise = Promise.reject(error);
    }

    void cancelPromise.then(
      (result) => {
        const current = activeOwnerStore.slots.get(slotKey);
        if (!current) return;
        const receiptRunId = result?.run_id?.trim() ?? "";
        if (receiptRunId.length > 0 && receiptRunId !== runId) {
          if (
            matchesStopAttempt(
              current.state,
              roomKey,
              runId,
              requestId,
              attemptSeq,
            )
          ) {
            const failed = receiveRunStopFailure(current.state, {
              roomKey,
              runId,
              requestId,
              reason: "server_unconfirmed",
              attemptSeq,
            });
            setSlotState(current, failed);
          }
          return;
        }
        if (!matchesStopRequest(current.state, roomKey, runId, requestId)) {
          return;
        }
        const acked = receiveRunStopAck(current.state, {
          roomKey,
          runId,
          requestId,
          status: result.status,
          attemptSeq,
        });
        if (acked !== current.state) {
          setSlotState(current, acked);
        }
      },
      () => {
        const current = activeOwnerStore.slots.get(slotKey);
        if (!current) return;
        // Only the latest attemptSeq can transition `stopping` -> `retry_required`;
        // late failures from Attempt 1 can never disturb Attempt 2 or downgrade `stopped`.
        if (
          !matchesStopAttempt(
            current.state,
            roomKey,
            runId,
            requestId,
            attemptSeq,
          )
        ) {
          return;
        }
        const failed = receiveRunStopFailure(current.state, {
          roomKey,
          runId,
          requestId,
          reason: "network_error",
          attemptSeq,
        });
        setSlotState(current, failed);
      },
    );
  }, [roomKey, runId, slotKey, storeOwner, timeoutMs]);

  return {
    state: effectiveState,
    requestStop,
  };
}
