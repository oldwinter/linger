import type { TeamHubRoomRunCancelResult } from "@/features/teamhub/teamhub-types";

export const RUN_STOP_TIMEOUT_MS = 8_000;

export type RunStopPhase = "idle" | "stopping" | "retry_required" | "stopped";

export type RunStopFailureReason =
  | "network_error"
  | "server_unconfirmed"
  | "timeout";

/**
 * Pure stop-retry state strictly bound to `(roomKey, runId, requestId)` for wire
 * idempotency AND a monotonic local `attemptSeq` for out-of-order attempt safety.
 *
 * Anti-mis-stop & out-of-order invariants:
 * - Retries for the same `(roomKey, runId)` reuse wire `requestId = K` while
 *   advancing `attemptSeq` so late failures or timeouts from Attempt 1 can never
 *   downgrade Attempt 2 (neither while `stopping` nor after `stopped`).
 * - Switching to a new `runId`, changing room/account scope, or reaching a
 *   terminal run state immediately resets state back to `idle`.
 */
export interface RunStopRetryState {
  readonly roomKey: string;
  readonly runId: string;
  readonly requestId: string;
  readonly attemptSeq: number;
  readonly phase: RunStopPhase;
  readonly attemptCount: number;
  readonly startedAtMs: number | null;
  readonly failureReason: RunStopFailureReason | null;
}

export const INITIAL_RUN_STOP_RETRY_STATE: RunStopRetryState = {
  roomKey: "",
  runId: "",
  requestId: "",
  attemptSeq: 0,
  phase: "idle",
  attemptCount: 0,
  startedAtMs: null,
  failureReason: null,
};

export function matchesStopRun(
  state: RunStopRetryState,
  roomKey: string,
  runId: string,
): boolean {
  return (
    state.phase !== "idle" &&
    roomKey.length > 0 &&
    runId.length > 0 &&
    state.roomKey === roomKey &&
    state.runId === runId
  );
}

export function matchesStopRequest(
  state: RunStopRetryState,
  roomKey: string,
  runId: string,
  requestId: string,
): boolean {
  return (
    matchesStopRun(state, roomKey, runId) &&
    requestId.length > 0 &&
    state.requestId === requestId
  );
}

export function matchesStopAttempt(
  state: RunStopRetryState,
  roomKey: string,
  runId: string,
  requestId: string,
  attemptSeq: number,
): boolean {
  return (
    matchesStopRequest(state, roomKey, runId, requestId) &&
    attemptSeq > 0 &&
    state.attemptSeq === attemptSeq
  );
}

export function beginRunStop(
  state: RunStopRetryState,
  input: {
    readonly roomKey: string;
    readonly runId: string;
    readonly nowMs: number;
    readonly createRequestId: () => string;
    readonly attemptSeq?: number;
  },
): RunStopRetryState {
  const roomKey = input.roomKey.trim();
  const runId = input.runId.trim();
  if (!roomKey || !runId) return state;

  // Deduplicate rapid double-clicks while stopping or already stopped for this (roomKey, runId).
  if (
    (state.phase === "stopping" || state.phase === "stopped") &&
    state.roomKey === roomKey &&
    state.runId === runId
  ) {
    return state;
  }

  // Reuse the idempotent wire request_id when retrying the exact same (roomKey, runId).
  const isRetrySameRun =
    state.roomKey === roomKey &&
    state.runId === runId &&
    state.phase === "retry_required" &&
    state.requestId.length > 0;

  const requestId = isRetrySameRun ? state.requestId : input.createRequestId();
  const attemptCount =
    state.roomKey === roomKey && state.runId === runId
      ? state.attemptCount + 1
      : 1;
  const nextSeq = Math.max(
    input.attemptSeq ?? state.attemptSeq + 1,
    state.attemptSeq + 1,
  );

  return {
    roomKey,
    runId,
    requestId,
    attemptSeq: nextSeq,
    phase: "stopping",
    attemptCount,
    startedAtMs: input.nowMs,
    failureReason: null,
  };
}

export function receiveRunStopAck(
  state: RunStopRetryState,
  input: {
    readonly roomKey: string;
    readonly runId: string;
    readonly requestId: string;
    readonly status: TeamHubRoomRunCancelResult["status"];
    readonly attemptSeq?: number;
  },
): RunStopRetryState {
  if (!matchesStopRequest(state, input.roomKey, input.runId, input.requestId)) {
    return state;
  }
  if (state.phase === "stopped") {
    return state;
  }
  if (input.status === "canceled" || input.status === "already_terminal") {
    return {
      ...state,
      phase: "stopped",
      failureReason: null,
    };
  }
  // `cancel_requested` is only a request receipt; stay in `stopping` so the
  // 8-second confirmation timeout remains active until the run terminates.
  return state;
}

export function receiveRunStopFailure(
  state: RunStopRetryState,
  input: {
    readonly roomKey: string;
    readonly runId: string;
    readonly requestId: string;
    readonly reason?: RunStopFailureReason;
    readonly attemptSeq?: number;
  },
): RunStopRetryState {
  if (state.phase !== "stopping") {
    return state;
  }
  const expectedSeq = input.attemptSeq ?? state.attemptSeq;
  if (
    !matchesStopAttempt(
      state,
      input.roomKey,
      input.runId,
      input.requestId,
      expectedSeq,
    )
  ) {
    return state;
  }
  return {
    ...state,
    phase: "retry_required",
    failureReason: input.reason ?? "network_error",
  };
}

export function receiveRunStopTimeout(
  state: RunStopRetryState,
  input: {
    readonly roomKey: string;
    readonly runId: string;
    readonly requestId: string;
    readonly nowMs: number;
    readonly timeoutMs?: number;
    readonly attemptSeq?: number;
  },
): RunStopRetryState {
  if (state.phase !== "stopping" || state.startedAtMs === null) {
    return state;
  }
  const expectedSeq = input.attemptSeq ?? state.attemptSeq;
  if (
    !matchesStopAttempt(
      state,
      input.roomKey,
      input.runId,
      input.requestId,
      expectedSeq,
    )
  ) {
    return state;
  }
  const threshold = input.timeoutMs ?? RUN_STOP_TIMEOUT_MS;
  if (input.nowMs - state.startedAtMs < threshold) {
    return state;
  }
  return {
    ...state,
    phase: "retry_required",
    failureReason: "timeout",
  };
}

export function reconcileRunStopActiveRun(
  state: RunStopRetryState,
  input: {
    readonly activeRoomKey: string | null | undefined;
    readonly activeRunId: string | null | undefined;
    readonly activeRunIsTerminal?: boolean;
  },
): RunStopRetryState {
  if (state.phase === "idle") return state;
  const activeRoomKey = input.activeRoomKey?.trim() ?? "";
  const activeRunId = input.activeRunId?.trim() ?? "";
  if (
    !activeRoomKey ||
    !activeRunId ||
    input.activeRunIsTerminal ||
    activeRoomKey !== state.roomKey ||
    activeRunId !== state.runId
  ) {
    return INITIAL_RUN_STOP_RETRY_STATE;
  }
  return state;
}
