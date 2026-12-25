import { QueryClientContext } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { createTeamHubIdempotencyKey } from "@/features/teamhub/teamhub-client";
import type { TeamHubRoomRunCancelResult } from "@/features/teamhub/teamhub-types";

import {
  beginRunStop,
  INITIAL_RUN_STOP_RETRY_STATE,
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
  inFlightRequestId: string | null;
}

const DEFAULT_STORE_OWNER: object = {};
const storesByOwner = new WeakMap<object, Map<string, PersistedStopEntry>>();

function getStore(owner: object): Map<string, PersistedStopEntry> {
  let store = storesByOwner.get(owner);
  if (!store) {
    store = new Map();
    storesByOwner.set(owner, store);
  }
  return store;
}

function storeSlotKey(roomKey: string, controlKey: string): string {
  return `${roomKey}\u0000${controlKey}`;
}

function getOrCreateSlot(
  store: Map<string, PersistedStopEntry>,
  slotKey: string,
): PersistedStopEntry {
  let entry = store.get(slotKey);
  if (!entry) {
    entry = {
      state: INITIAL_RUN_STOP_RETRY_STATE,
      listeners: new Set(),
      timeoutHandle: null,
      inFlightRequestId: null,
    };
    store.set(slotKey, entry);
  }
  return entry;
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

function setSlotState(entry: PersistedStopEntry, next: RunStopRetryState) {
  if (entry.state === next) return;
  entry.state = next;
  if (next.phase !== "stopping") {
    clearSlotTimeout(entry);
    entry.inFlightRequestId = null;
  }
  emitSlot(entry);
}

/** Test-only helper to clear the fallback store outside a QueryClientProvider. */
export function resetRunStopRetryStoreForTests() {
  const store = storesByOwner.get(DEFAULT_STORE_OWNER);
  if (!store) return;
  for (const entry of store.values()) {
    clearSlotTimeout(entry);
    entry.listeners.clear();
  }
  store.clear();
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
  const store = getStore(storeOwner);
  const roomKey =
    scopeKey.length > 0 ? scopeKey.join("\u001f") : "__default_scope__";
  const slotKey = storeSlotKey(roomKey, controlKey);
  const [, setVersion] = useState(0);
  const cancelRef = useRef(cancel);
  cancelRef.current = cancel;

  const entry = getOrCreateSlot(store, slotKey);

  // Immediately invalidate stale state from a previous runId or roomKey before render.
  const effectiveState = matchesStopRun(entry.state, roomKey, runId)
    ? entry.state
    : INITIAL_RUN_STOP_RETRY_STATE;

  useEffect(() => {
    const activeStore = getStore(storeOwner);
    const slot = getOrCreateSlot(activeStore, slotKey);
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
        activeStore.delete(slotKey);
      }
    };
  }, [roomKey, runId, slotKey, storeOwner]);

  const requestStop = useCallback(() => {
    const activeStore = getStore(storeOwner);
    const slot = getOrCreateSlot(activeStore, slotKey);
    const reconciled = reconcileRunStopActiveRun(slot.state, {
      activeRoomKey: roomKey,
      activeRunId: runId,
    });
    if (reconciled !== slot.state) {
      setSlotState(slot, reconciled);
    }
    if (
      slot.state.phase === "stopping" &&
      matchesStopRun(slot.state, roomKey, runId)
    ) {
      return;
    }
    if (
      slot.state.phase === "stopped" &&
      matchesStopRun(slot.state, roomKey, runId)
    ) {
      return;
    }

    const nowMs = Date.now();
    const started = beginRunStop(slot.state, {
      roomKey,
      runId,
      nowMs,
      createRequestId: createTeamHubIdempotencyKey,
    });
    if (started === slot.state && started.phase === "stopping") {
      return;
    }
    const { requestId } = started;
    // Synchronous guard against same-frame double-click.
    if (
      slot.inFlightRequestId === requestId &&
      slot.state.phase === "stopping" &&
      matchesStopRun(slot.state, roomKey, runId)
    ) {
      return;
    }

    slot.inFlightRequestId = requestId;
    clearSlotTimeout(slot);
    setSlotState(slot, started);

    // Arm the 8-second confirmation watchdog bound to (roomKey, runId, requestId).
    slot.timeoutHandle = setTimeout(() => {
      const current = activeStore.get(slotKey);
      if (!current) return;
      const timedOut = receiveRunStopTimeout(current.state, {
        roomKey,
        runId,
        requestId,
        nowMs: Date.now(),
        timeoutMs,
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
        const current = activeStore.get(slotKey);
        if (!current) return;
        if (!matchesStopRequest(current.state, roomKey, runId, requestId)) {
          return;
        }
        const acked = receiveRunStopAck(current.state, {
          roomKey,
          runId,
          requestId,
          status: result.status,
        });
        if (acked !== current.state) {
          setSlotState(current, acked);
        }
      },
      () => {
        const current = activeStore.get(slotKey);
        if (!current) return;
        if (!matchesStopRequest(current.state, roomKey, runId, requestId)) {
          return;
        }
        const failed = receiveRunStopFailure(current.state, {
          roomKey,
          runId,
          requestId,
          reason: "network_error",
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
