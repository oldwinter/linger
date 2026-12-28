import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { compareActiveRunStatusPriority } from "@/features/teamhub/run-status";
import { idempotencyHeader, teamHubData } from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import { TeamHubError } from "@/features/teamhub/teamhub-error";
import { createTeamHubMessageContent } from "@/features/teamhub/teamhub-message-content";
import type {
  TeamHubActorRef,
  TeamHubGoalStateStatus,
  TeamHubMessageCreateInput,
  TeamHubRoomRunCancelResult,
  TeamHubRunStatus,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";

import type { Audience } from "../../privacy-hold-lingerx/membership";
import { runtimeSlashMessages as m } from "./runtime-slash.messages";

export const DEFAULT_FORCE_STOP_ESCALATE_MS = 15_000;

export interface ActiveGoalRecord {
  readonly agentActorId: string;
  readonly agentName: string;
  readonly objective: string;
  readonly runId: string;
  readonly startedAtMs: number;
  readonly status: TeamHubGoalStateStatus;
}

export interface UseActiveGoalStateInput {
  readonly cancelRoomRun?: (
    runId: string,
    requestId: string,
  ) => Promise<TeamHubRoomRunCancelResult>;
  readonly client: Pick<TeamHubClient, "api">;
  readonly expectedMembership?: Audience;
  /** Delay before highlighting the Force stop escape button while wrapping up. */
  readonly forceStopEscalateMs?: number;
  readonly roomId: string;
  readonly roomKind: "direct" | "room" | "thread";
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly tenantId: string;
  /** Optional thread root ID so thread switches also invalidate async scopes. */
  readonly threadRootMessageId?: string;
}

export interface UseActiveGoalStateResult {
  readonly activeGoal: ActiveGoalRecord | null;
  readonly dismissErrorNotice: () => void;
  readonly dismissTerminalState: () => void;
  readonly errorNotice: string | null;
  readonly forceStopEscalated: boolean;
  readonly forceStopPending: boolean;
  readonly requestForceStop: () => void;
  readonly requestSoftCancel: () => void;
  readonly showForceStop: boolean;
  readonly softCancelPending: boolean;
}

interface ScopedSoftCancelState {
  readonly escalated: boolean;
  readonly failed: boolean;
  readonly pending: boolean;
  readonly requestedAtMs: number;
  readonly runId: string;
  readonly scopeKey: string;
}

interface ScopedForceStopState {
  readonly runId: string;
  readonly scopeKey: string;
}

interface ScopedErrorNotice {
  readonly message: string;
  readonly scopeKey: string;
}

interface ScopedTerminalGoal extends ActiveGoalRecord {
  readonly scopeKey: string;
}

/**
 * Parses `goal_state.started_at`, falling back to `run.created_at` and then
 * `nowMs` when missing or malformed.
 */
export function parseGoalStartedAtMs(
  startedAt: string | undefined,
  fallbackCreatedAt: string | undefined,
  nowMs: number = Date.now(),
): number {
  if (typeof startedAt === "string" && startedAt.trim().length > 0) {
    const parsed = Date.parse(startedAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  if (
    typeof fallbackCreatedAt === "string" &&
    fallbackCreatedAt.trim().length > 0
  ) {
    const parsed = Date.parse(fallbackCreatedAt);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return nowMs;
}

/**
 * Computes elapsed seconds since `startedAtMs`, strictly clamped `>= 0` so
 * client/server clock skew or malformed timestamps never produce negative times.
 */
export function computeElapsedGoalSeconds(
  startedAtMs: number,
  nowMs: number,
): number {
  if (!Number.isFinite(startedAtMs) || !Number.isFinite(nowMs)) {
    return 0;
  }
  return Math.max(0, Math.floor((nowMs - startedAtMs) / 1_000));
}

/**
 * Formats an elapsed goal duration for compact monospace `tabular-nums` display:
 * `00m 42s`, `12m 08s`, or `1h 04m 12s`.
 */
export function formatGoalElapsedDuration(elapsedSeconds: number): string {
  const safeSeconds = Number.isFinite(elapsedSeconds)
    ? Math.max(0, Math.floor(elapsedSeconds))
    : 0;
  const hours = Math.floor(safeSeconds / 3_600);
  const minutes = Math.floor((safeSeconds % 3_600) / 60);
  const seconds = safeSeconds % 60;
  const pad2 = (value: number) => String(value).padStart(2, "0");
  if (hours > 0) {
    return `${hours}h ${pad2(minutes)}m ${pad2(seconds)}s`;
  }
  return `${pad2(minutes)}m ${pad2(seconds)}s`;
}

/**
 * Builds the `POST /v0/rooms/{roomId}/messages` request body for soft-cancelling
 * an active Goal Run.
 *
 * Wire contract invariant: `cancel_goal: true` MUST accompany `delivery_mode: "steer"`
 * and MUST STRICTLY OMIT `runtime_directives` so the runner never bypasses
 * `onSoftCancelGoal`.
 */
export function buildSoftCancelGoalRequestBody(input: {
  readonly agentActorId: string;
  readonly agentName: string;
  readonly expectedMembership?: Audience;
  readonly instructionText: string;
  readonly roomKind: "direct" | "room" | "thread";
  readonly tenantId: string;
}): TeamHubMessageCreateInput {
  const requiresMention =
    input.roomKind === "room" || input.roomKind === "thread";
  const mentionPrefix = `@${input.agentName}`;
  const trimmedInstruction = input.instructionText.trim();
  const bodyText = requiresMention
    ? `${mentionPrefix} ${trimmedInstruction}`
    : trimmedInstruction;
  const mentions: TeamHubActorRef[] = requiresMention
    ? [
        {
          display_name: input.agentName,
          id: input.agentActorId,
          kind: "agent",
          tenant_id: input.tenantId,
        },
      ]
    : [];
  const content = createTeamHubMessageContent({
    files: [],
    mentions,
    text: bodyText,
  });

  // Intentionally omit `runtime_directives` so it is never present on the wire.
  return {
    ...content,
    cancel_goal: true,
    delivery_mode: "steer",
    ...(input.expectedMembership
      ? { expected_membership: input.expectedMembership }
      : {}),
  };
}

function selectActiveGoalRun(
  runStatuses: readonly TeamHubRunStatus[],
): TeamHubRunStatus | null {
  const activeGoalRuns = (runStatuses ?? []).filter(
    (run) =>
      run != null &&
      typeof run === "object" &&
      run.status === "active" &&
      run.goal_state?.status === "active",
  );
  if (activeGoalRuns.length === 0) return null;
  if (activeGoalRuns.length === 1) return activeGoalRuns[0]!;
  return (
    [...activeGoalRuns].sort(compareActiveRunStatusPriority).at(-1) ?? null
  );
}

export function toActiveGoalRecord(
  run: TeamHubRunStatus,
  fallbackNowMs: number,
): ActiveGoalRecord {
  const agent =
    run?.agent != null && typeof run.agent === "object" ? run.agent : undefined;
  const goalState =
    run?.goal_state != null && typeof run.goal_state === "object"
      ? run.goal_state
      : undefined;
  return {
    agentActorId: typeof agent?.id === "string" ? agent.id : "",
    agentName:
      typeof agent?.display_name === "string" ? agent.display_name : "",
    objective:
      typeof goalState?.objective === "string"
        ? goalState.objective.trim()
        : "",
    runId: typeof run?.run_id === "string" ? run.run_id : "",
    startedAtMs: parseGoalStartedAtMs(
      goalState?.started_at,
      run?.created_at,
      fallbackNowMs,
    ),
    status: "active",
  };
}

/**
 * Tracks live Antigravity Goal Mode state for a Room or Thread from
 * `GET /v0/rooms/{roomId}/run-statuses` and `agent_run.status_changed` updates,
 * and coordinates two-tier cancellation (soft-cancel steer + force-stop fallback)
 * with strict mount and `[tenantId, roomId, threadRootMessageId]` epoch guards.
 */
export function useActiveGoalState({
  cancelRoomRun,
  client,
  expectedMembership,
  forceStopEscalateMs = DEFAULT_FORCE_STOP_ESCALATE_MS,
  roomId,
  roomKind,
  runStatuses,
  tenantId,
  threadRootMessageId,
}: UseActiveGoalStateInput): UseActiveGoalStateResult {
  const t = useT();
  const scopeKey = `${tenantId}\0${roomId}\0${threadRootMessageId ?? ""}`;

  const mountedRef = useRef(true);
  const scopeEpochRef = useRef(0);
  const activeScopeKeyRef = useRef(scopeKey);
  const softCancelInFlightRef = useRef(false);
  const forceStopInFlightRef = useRef(false);
  const observedActiveGoalsRef = useRef<Map<string, ActiveGoalRecord>>(
    new Map(),
  );
  const cancelRequestedRunIdsRef = useRef<Set<string>>(new Set());

  const [softCancelState, setSoftCancelState] =
    useState<ScopedSoftCancelState | null>(null);
  const [forceStopState, setForceStopState] =
    useState<ScopedForceStopState | null>(null);
  const [errorNotice, setErrorNotice] = useState<ScopedErrorNotice | null>(
    null,
  );
  const [terminalGoal, setTerminalGoal] = useState<ScopedTerminalGoal | null>(
    null,
  );
  const [dismissedTerminal, setDismissedTerminal] = useState<{
    readonly runId: string;
    readonly scopeKey: string;
  } | null>(null);

  const liveActiveRun = useMemo(
    () => selectActiveGoalRun(runStatuses),
    [runStatuses],
  );
  const fallbackNowRef = useRef<number>(Date.now());
  const liveActiveGoal = useMemo<ActiveGoalRecord | null>(() => {
    if (!liveActiveRun) return null;
    return toActiveGoalRecord(liveActiveRun, fallbackNowRef.current);
  }, [liveActiveRun]);

  // Track mount lifecycle (StrictMode-safe) and invalidate in-flight mutations on unmount.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scopeEpochRef.current += 1;
      softCancelInFlightRef.current = false;
      forceStopInFlightRef.current = false;
    };
  }, []);

  // Reset scope epoch, in-flight guards, observed goals, and notices on room/tenant/thread change.
  useEffect(() => {
    if (activeScopeKeyRef.current !== scopeKey) {
      activeScopeKeyRef.current = scopeKey;
      scopeEpochRef.current += 1;
      softCancelInFlightRef.current = false;
      forceStopInFlightRef.current = false;
      observedActiveGoalsRef.current.clear();
      cancelRequestedRunIdsRef.current.clear();
      setSoftCancelState(null);
      setForceStopState(null);
      setErrorNotice(null);
      setTerminalGoal(null);
      setDismissedTerminal(null);
    }
  }, [scopeKey]);

  // Observe live active goals and detect live transitions from active -> completed | cancelled.
  // Never surfaces historical terminal goals that were already finished on initial load.
  useEffect(() => {
    if (activeScopeKeyRef.current !== scopeKey) return;

    if (liveActiveGoal) {
      observedActiveGoalsRef.current.set(liveActiveGoal.runId, liveActiveGoal);
      setTerminalGoal((current) =>
        current && current.scopeKey === scopeKey ? null : current,
      );
      return;
    }

    if (observedActiveGoalsRef.current.size === 0) return;

    const runsById = new Map<string, TeamHubRunStatus>();
    for (const run of runStatuses ?? []) {
      if (run && typeof run === "object" && typeof run.run_id === "string") {
        runsById.set(run.run_id, run);
      }
    }
    let nextTerminal: ScopedTerminalGoal | null = null;

    for (const [runId, prevRecord] of observedActiveGoalsRef.current) {
      const currentRun = runsById.get(runId);
      if (
        currentRun &&
        currentRun.status === "active" &&
        currentRun.goal_state?.status === "active"
      ) {
        continue;
      }

      let nextStatus: "completed" | "cancelled";
      if (currentRun?.goal_state?.status === "completed") {
        nextStatus = "completed";
      } else if (currentRun?.goal_state?.status === "cancelled") {
        nextStatus = "cancelled";
      } else if (currentRun?.status === "aborted") {
        nextStatus = "cancelled";
      } else if (cancelRequestedRunIdsRef.current.has(runId)) {
        nextStatus = "cancelled";
      } else {
        nextStatus = "completed";
      }

      const nextObjective =
        typeof currentRun?.goal_state?.objective === "string"
          ? currentRun.goal_state.objective.trim()
          : "";
      nextTerminal = {
        ...prevRecord,
        objective: nextObjective || prevRecord.objective,
        scopeKey,
        status: nextStatus,
      };
      observedActiveGoalsRef.current.delete(runId);
      cancelRequestedRunIdsRef.current.delete(runId);
    }

    if (nextTerminal) {
      setTerminalGoal(nextTerminal);
      setSoftCancelState((current) =>
        current && current.runId === nextTerminal.runId ? null : current,
      );
      setForceStopState((current) =>
        current && current.runId === nextTerminal.runId ? null : current,
      );
      setErrorNotice((current) =>
        current && current.scopeKey === scopeKey ? null : current,
      );
    }
  }, [liveActiveGoal, runStatuses, scopeKey]);

  const effectiveSoftCancel =
    softCancelState &&
    softCancelState.scopeKey === scopeKey &&
    liveActiveGoal &&
    softCancelState.runId === liveActiveGoal.runId
      ? softCancelState
      : null;

  const effectiveForceStopPending =
    forceStopState !== null &&
    forceStopState.scopeKey === scopeKey &&
    liveActiveGoal !== null &&
    forceStopState.runId === liveActiveGoal.runId;

  const effectiveErrorNotice =
    errorNotice && errorNotice.scopeKey === scopeKey
      ? errorNotice.message
      : null;

  const effectiveTerminalGoal =
    !liveActiveGoal &&
    terminalGoal &&
    terminalGoal.scopeKey === scopeKey &&
    !(
      dismissedTerminal &&
      dismissedTerminal.scopeKey === scopeKey &&
      dismissedTerminal.runId === terminalGoal.runId
    )
      ? terminalGoal
      : null;

  const activeGoal: ActiveGoalRecord | null =
    liveActiveGoal ?? effectiveTerminalGoal;

  // Escalate Force stop highlight after 15s if the run is still wrapping up.
  useEffect(() => {
    if (
      !effectiveSoftCancel ||
      !effectiveSoftCancel.pending ||
      effectiveSoftCancel.escalated
    ) {
      return;
    }
    const targetRunId = effectiveSoftCancel.runId;
    const targetScopeKey = effectiveSoftCancel.scopeKey;
    const remainingMs = Math.max(
      0,
      forceStopEscalateMs - (Date.now() - effectiveSoftCancel.requestedAtMs),
    );
    const timer = setTimeout(() => {
      if (!mountedRef.current || activeScopeKeyRef.current !== targetScopeKey) {
        return;
      }
      setSoftCancelState((current) =>
        current &&
        current.scopeKey === targetScopeKey &&
        current.runId === targetRunId &&
        current.pending
          ? { ...current, escalated: true }
          : current,
      );
    }, remainingMs);
    return () => {
      clearTimeout(timer);
    };
  }, [effectiveSoftCancel, forceStopEscalateMs]);

  const dismissTerminalState = useCallback(() => {
    if (!effectiveTerminalGoal) return;
    setDismissedTerminal({
      runId: effectiveTerminalGoal.runId,
      scopeKey,
    });
    setTerminalGoal(null);
  }, [effectiveTerminalGoal, scopeKey]);

  const dismissErrorNotice = useCallback(() => {
    setErrorNotice(null);
  }, []);

  const requestSoftCancel = useCallback(() => {
    if (
      !roomId ||
      !liveActiveGoal ||
      softCancelInFlightRef.current ||
      effectiveSoftCancel?.pending
    ) {
      return;
    }

    const originScopeKey = scopeKey;
    const originEpoch = scopeEpochRef.current;
    const targetGoal = liveActiveGoal;
    const isScopeCurrent = () =>
      mountedRef.current &&
      scopeEpochRef.current === originEpoch &&
      activeScopeKeyRef.current === originScopeKey;

    softCancelInFlightRef.current = true;
    cancelRequestedRunIdsRef.current.add(targetGoal.runId);
    setErrorNotice(null);
    setSoftCancelState({
      escalated: false,
      failed: false,
      pending: true,
      requestedAtMs: Date.now(),
      runId: targetGoal.runId,
      scopeKey: originScopeKey,
    });

    const requestBody = buildSoftCancelGoalRequestBody({
      agentActorId: targetGoal.agentActorId,
      agentName: targetGoal.agentName,
      expectedMembership,
      instructionText: t(m.goalSoftCancelInstruction),
      roomKind,
      tenantId,
    });

    void teamHubData(
      client.api.POST("/v0/rooms/{roomId}/messages", {
        params: {
          header: idempotencyHeader(createTeamHubIdempotencyKey()),
          path: { roomId },
        },
        body: requestBody,
      }),
    )
      .catch((error: unknown) => {
        if (!isScopeCurrent()) return;
        const message =
          error instanceof TeamHubError && error.message.trim()
            ? error.message
            : t(m.goalSoftCancelFailed);
        setSoftCancelState((current) =>
          current &&
          current.scopeKey === originScopeKey &&
          current.runId === targetGoal.runId
            ? {
                ...current,
                escalated: true,
                failed: true,
                pending: false,
              }
            : current,
        );
        setErrorNotice({ message, scopeKey: originScopeKey });
      })
      .finally(() => {
        if (scopeEpochRef.current === originEpoch) {
          softCancelInFlightRef.current = false;
        }
      });
  }, [
    client,
    effectiveSoftCancel?.pending,
    expectedMembership,
    liveActiveGoal,
    roomId,
    roomKind,
    scopeKey,
    t,
    tenantId,
  ]);

  const requestForceStop = useCallback(() => {
    if (
      !roomId ||
      !liveActiveGoal ||
      forceStopInFlightRef.current ||
      effectiveForceStopPending
    ) {
      return;
    }

    const originScopeKey = scopeKey;
    const originEpoch = scopeEpochRef.current;
    const targetRunId = liveActiveGoal.runId;
    const requestId = createTeamHubIdempotencyKey();
    const isScopeCurrent = () =>
      mountedRef.current &&
      scopeEpochRef.current === originEpoch &&
      activeScopeKeyRef.current === originScopeKey;

    forceStopInFlightRef.current = true;
    cancelRequestedRunIdsRef.current.add(targetRunId);
    setErrorNotice(null);
    setForceStopState({
      runId: targetRunId,
      scopeKey: originScopeKey,
    });

    const cancelPromise = cancelRoomRun
      ? cancelRoomRun(targetRunId, requestId)
      : teamHubData(
          client.api.POST("/v0/rooms/{roomId}/runs/{runId}/cancel", {
            params: { path: { roomId, runId: targetRunId } },
            body: { request_id: requestId },
          }),
        );

    void cancelPromise
      .catch((error: unknown) => {
        if (!isScopeCurrent()) return;
        const message =
          error instanceof TeamHubError && error.message.trim()
            ? error.message
            : t(m.goalForceStopFailed);
        setForceStopState((current) =>
          current &&
          current.scopeKey === originScopeKey &&
          current.runId === targetRunId
            ? null
            : current,
        );
        setErrorNotice({ message, scopeKey: originScopeKey });
      })
      .finally(() => {
        if (scopeEpochRef.current === originEpoch) {
          forceStopInFlightRef.current = false;
        }
      });
  }, [
    cancelRoomRun,
    client,
    effectiveForceStopPending,
    liveActiveGoal,
    roomId,
    scopeKey,
    t,
  ]);

  return {
    activeGoal,
    dismissErrorNotice,
    dismissTerminalState,
    errorNotice: effectiveErrorNotice,
    forceStopEscalated: Boolean(effectiveSoftCancel?.escalated),
    forceStopPending: effectiveForceStopPending,
    requestForceStop,
    requestSoftCancel,
    showForceStop: Boolean(
      effectiveSoftCancel &&
      (effectiveSoftCancel.pending || effectiveSoftCancel.failed),
    ),
    softCancelPending: Boolean(effectiveSoftCancel?.pending),
  };
}
