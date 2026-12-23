import {
  Cancel01Icon,
  Clock01Icon,
  Delete02Icon,
  PauseIcon,
  PencilEdit02Icon,
  PlayIcon,
  SentIcon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import {
  type KeyboardEvent,
  type MutableRefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";

import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useAirgap } from "@/features/airgap/airgap-context";
import {
  getLocalQueueAuthEpoch,
  subscribeCommittedIdempotencyKeys,
} from "@/features/rooms/room-drafts";
import { markdownPlainText } from "@/features/teamhub/markdown-plain-text";
import { isLocalClient } from "@/features/teamhub/network-observation";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
} from "@/features/teamhub/teamhub-types";
import { useT } from "@/i18n/use-translation";
import { isImeComposition } from "@/lib/ime";

import type { MessageComposition } from "../message-composer";
import {
  clearLocalQueueScope,
  enqueueLocalQueueItem,
  getLocalQueueRuntimeState,
  getLocalQueueSnapshot,
  type LocalQueueDispatchAttemptRecord,
  type LocalQueueDispatchPriorAttempt,
  type LocalQueuedPromptItem,
  type LocalQueueObservedRunRef,
  type LocalQueueScope,
  type LocalQueueWriteErrorReason,
  localQueueStorageKey,
  reconcileCommittedLocalQueueItem,
  reconcileLocalQueueOwner,
  setLocalQueuePauseReason,
  subscribeLocalQueue,
  type TrackedDispatchedTurn,
  tryRemoveLocalQueueItem,
  updateLocalQueueItem,
  updateLocalQueueRuntimeState,
} from "./local-queue-storage";
import {
  isForegroundRun,
  resolveQueueBlockingRunState,
} from "./model-recovery-classifier";
import { modelRecoveryLingerxMessages as m } from "./model-recovery-lingerx.messages";
import {
  getModelSwitchEpoch,
  isModelSwitchInFlight,
  subscribeModelRecoveryTurnStore,
} from "./model-recovery-turn-store";

export type LocalQueueEnqueueFn = (
  composition: MessageComposition,
) =>
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: LocalQueueWriteErrorReason };

export type LocalQueueSendResult =
  | boolean
  | "blocked_high_risk"
  | "committed"
  | void;

export interface LocalQueueSendOptions {
  readonly bypassLocalQueueRouting?: boolean;
  readonly confirmStillValid?: () => boolean;
}

export interface LocalQueueBarProps {
  readonly agentWorking: boolean;
  readonly canCompose: boolean;
  readonly client?: TeamHubClient;
  readonly directAgentId?: string;
  readonly enqueueRef?: MutableRefObject<LocalQueueEnqueueFn | null>;
  readonly eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly onHasItemsChange?: (hasItems: boolean) => void;
  readonly onSendMessage: (
    composition: MessageComposition,
    options?: LocalQueueSendOptions,
  ) => Promise<LocalQueueSendResult> | LocalQueueSendResult;
  readonly outgoingInFlightKeys?: ReadonlySet<string>;
  readonly roomId?: string;
  readonly roomStatus?: string;
  readonly runStatuses: readonly TeamHubRunStatus[];
  /** True only after the full initial run-status snapshot has loaded (not partial SSE). */
  readonly runStatusesSynchronized?: boolean;
  readonly scope: LocalQueueScope;
  readonly sharedUpdateInFlightRef?: MutableRefObject<boolean>;
  readonly targetIsLocal?: boolean;
  readonly targetModelIdentity?: string;
}

function summarizeQueueBody(body: string): string {
  return markdownPlainText(body).replace(/\s+/g, " ").trim() || body.trim();
}

function subscribeBrowserOnline(listener: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
  };
}

function getBrowserOfflineSnapshot(): boolean {
  if (typeof navigator === "undefined") return false;
  return navigator.onLine === false;
}

const STALE_POST_DISPATCH_RUN_CLOCK_SKEW_MS = 5_000;
/** Same-server TeamHub timestamp truncation tolerance (server-vs-server ONLY). */
const SERVER_CAUSAL_FLOOR_TOLERANCE_MS = 100;

function collectForegroundRunRefs(
  runStatuses: readonly TeamHubRunStatus[],
  agentId: string | undefined,
  roomId: string | undefined,
): readonly LocalQueueObservedRunRef[] {
  const refs: LocalQueueObservedRunRef[] = [];
  for (const run of runStatuses) {
    if (!run || !isForegroundRun(run, roomId)) continue;
    if (agentId && run.agent.id !== agentId) continue;
    const createdAtMs = Date.parse(run.created_at);
    refs.push({
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : Number.NaN,
      runId: run.run_id,
    });
  }
  return refs;
}

/**
 * Fallback baseline for key-only outbox receipts that arrive without a prior
 * recorded attempt: excludes ONLY already-terminal runs so an active run for A
 * whose SSE arrived before the receipt is NEVER excluded as a pre-A baseline.
 */
function collectTerminalForegroundRunIds(
  runStatuses: readonly TeamHubRunStatus[],
  agentId: string | undefined,
  roomId: string | undefined,
): readonly string[] {
  const ids: string[] = [];
  for (const run of runStatuses) {
    if (!run || !isForegroundRun(run, roomId)) continue;
    if (agentId && run.agent.id !== agentId) continue;
    if (run.status === "active") continue;
    ids.push(run.run_id);
  }
  return ids;
}

function findLatestActiveForegroundRun(
  runStatuses: readonly TeamHubRunStatus[],
  agentId: string | undefined,
  roomId: string | undefined,
  excludeRunIds: readonly string[],
): TeamHubRunStatus | undefined {
  const excluded = new Set(excludeRunIds);
  for (let i = runStatuses.length - 1; i >= 0; i -= 1) {
    const run = runStatuses[i];
    if (!run || !isForegroundRun(run, roomId)) continue;
    if (agentId && run.agent.id !== agentId) continue;
    if (excluded.has(run.run_id)) continue;
    if (run.status === "active") return run;
  }
  return undefined;
}

function shouldClearTrackedTurnOnFailure(
  currentTurn: TrackedDispatchedTurn | null,
  failedRunId: string,
): boolean {
  if (!currentTurn) return false;
  if (currentTurn.kind === "existing_active_run") {
    // Never clear a warm-path tracker for run X because of a residual older
    // aborted run (`run_id !== targetRunId`).
    return (
      currentTurn.targetRunId === null ||
      currentTurn.targetRunId === failedRunId
    );
  }
  return (
    currentTurn.observedNewRunId !== null &&
    currentTurn.observedNewRunId === failedRunId
  );
}

function omitDispatchAttemptKey(
  attempts: Readonly<Record<string, LocalQueueDispatchAttemptRecord>>,
  keyToOmit: string,
) {
  if (!(keyToOmit in attempts)) return attempts;
  const next = { ...attempts };
  delete next[keyToOmit];
  return next;
}

function stopObservingDispatchAttempt(
  attempts: Readonly<Record<string, LocalQueueDispatchAttemptRecord>>,
  keyToStop: string,
) {
  const existing = attempts[keyToStop];
  if (!existing || !existing.observingActiveSend) return attempts;
  return {
    ...attempts,
    [keyToStop]: {
      ...existing,
      observingActiveSend: false,
    },
  };
}

function buildNextDispatchAttempt(
  existing: LocalQueueDispatchAttemptRecord | undefined,
  nowMs: number,
  visibleRuns: readonly LocalQueueObservedRunRef[],
): LocalQueueDispatchAttemptRecord {
  let priorAttempt: LocalQueueDispatchPriorAttempt | null = null;
  if (existing) {
    if (existing.priorAttempt) {
      // Preserve the earliest pre-first-attempt baseline across chained
      // retries while upgrading `observedNewRunId` if a later uncertain try
      // latched one.
      priorAttempt =
        existing.priorAttempt.observedNewRunId !== null
          ? existing.priorAttempt
          : existing.observedNewRunId !== null
            ? {
                attemptStartedAtMs: existing.priorAttempt.attemptStartedAtMs,
                baselineRunIds: existing.priorAttempt.baselineRunIds,
                observedNewRunCreatedAtMs: existing.observedNewRunCreatedAtMs,
                observedNewRunId: existing.observedNewRunId,
              }
            : existing.priorAttempt;
    } else {
      // Unconditionally preserve Attempt 1's pre-first-attempt baseline even
      // when `existing.observedNewRunId === null` (e.g. A reached TeamHub
      // before response dropped and its run first appeared during pause).
      priorAttempt = {
        attemptStartedAtMs: existing.attemptStartedAtMs,
        baselineRunIds: existing.baselineRunIds,
        observedNewRunCreatedAtMs: existing.observedNewRunCreatedAtMs,
        observedNewRunId: existing.observedNewRunId,
      };
    }
  }
  return {
    attemptStartedAtMs: nowMs,
    baselineRunIds: visibleRuns.map((run) => run.runId),
    baselineRuns: visibleRuns,
    observedNewRunCreatedAtMs: null,
    observedNewRunId: null,
    observingActiveSend: true,
    priorAttempt,
  };
}

function restoreOrOmitRejectedAttempt(
  attempts: Readonly<Record<string, LocalQueueDispatchAttemptRecord>>,
  key: string,
) {
  const existing = attempts[key];
  if (!existing) return attempts;
  if (existing.priorAttempt) {
    return {
      ...attempts,
      [key]: {
        attemptStartedAtMs: existing.priorAttempt.attemptStartedAtMs,
        baselineRunIds: existing.priorAttempt.baselineRunIds,
        baselineRuns: [],
        observedNewRunCreatedAtMs:
          existing.priorAttempt.observedNewRunCreatedAtMs,
        observedNewRunId: existing.priorAttempt.observedNewRunId,
        observingActiveSend: false,
        priorAttempt: null,
      },
    };
  }
  return omitDispatchAttemptKey(attempts, key);
}

function isRunCausallyValidForServerMessage(
  runCreatedAtMs: number | null,
  serverCausalFloorMs: number,
): boolean {
  return (
    runCreatedAtMs !== null &&
    Number.isFinite(runCreatedAtMs) &&
    runCreatedAtMs >= serverCausalFloorMs
  );
}

function findCausalLiveRunId(
  runStatuses: readonly TeamHubRunStatus[],
  agentId: string | undefined,
  roomId: string | undefined,
  excludeRunIds: readonly string[],
  serverCausalFloorMs: number,
): string | null {
  const excluded = new Set(excludeRunIds);
  let activeCandidate: {
    readonly createdAtMs: number;
    readonly id: string;
  } | null = null;
  let earliestCandidate: {
    readonly createdAtMs: number;
    readonly id: string;
  } | null = null;
  for (const run of runStatuses) {
    if (!run || !isForegroundRun(run, roomId)) continue;
    if (agentId && run.agent.id !== agentId) continue;
    if (excluded.has(run.run_id)) continue;
    const createdAtMs = Date.parse(run.created_at);
    if (!isRunCausallyValidForServerMessage(createdAtMs, serverCausalFloorMs)) {
      continue;
    }
    if (
      run.status === "active" &&
      (!activeCandidate || createdAtMs >= activeCandidate.createdAtMs)
    ) {
      activeCandidate = { createdAtMs, id: run.run_id };
    }
    if (!earliestCandidate || createdAtMs < earliestCandidate.createdAtMs) {
      earliestCandidate = { createdAtMs, id: run.run_id };
    }
  }
  return activeCandidate?.id ?? earliestCandidate?.id ?? null;
}

function findEarliestCausalBaselineRunId(
  baselineRuns: readonly LocalQueueObservedRunRef[],
  preFirstBaselineIds: readonly string[],
  serverCausalFloorMs: number,
): string | null {
  const preFirst = new Set(preFirstBaselineIds);
  let earliest: LocalQueueObservedRunRef | null = null;
  for (const run of baselineRuns) {
    if (preFirst.has(run.runId)) continue;
    if (
      !isRunCausallyValidForServerMessage(run.createdAtMs, serverCausalFloorMs)
    ) {
      continue;
    }
    if (!earliest || run.createdAtMs < earliest.createdAtMs) {
      earliest = run;
    }
  }
  return earliest?.runId ?? null;
}

/**
 * Resolves the authoritative post-commit run tracker using pure TeamHub
 * server-vs-server causality whenever `committedCreatedAt` is present (never
 * comparing server `message.created_at` against browser `Date.now()`):
 *
 * 1. Causal floor (`serverCausalFloorMs = committedCreatedMs - 100`): any run
 *    attributed to this message MUST have `run.created_at >= serverCausalFloorMs`.
 *    Immune to arbitrary browser-vs-server clock skew (e.g. 2s or 2h skew).
 * 2. Pure server-vs-server replay vs fresh-create disambiguation: if any run
 *    that already existed BEFORE this retry started (in `baselineRuns \ preFirst`
 *    or `priorAttempt.observedNewRunId`) has `created_at >= serverCausalFloorMs`,
 *    then the returned message predates a pre-retry run on the SAME server clock
 *    -> mathematically proves TeamHub deduplicated by idempotencyKey and returned
 *    the original Attempt 1 message. Adopt `priorAttempt.baselineRunIds` and
 *    lock the causally valid run (including runs that first appeared while
 *    paused, or fast 900ms replays). Otherwise the retry created a brand-new
 *    message -> discard `priorAttempt` and track only post-retry runs.
 */
function resolveCommittedAttemptTracker(input: {
  readonly committedCreatedAt?: string;
  readonly committedMessageId: string | null;
  readonly directAgentId: string | undefined;
  readonly effectiveRoomId: string | undefined;
  readonly liveRunStatuses: readonly TeamHubRunStatus[];
  readonly savedAttempt: LocalQueueDispatchAttemptRecord | undefined;
}): TrackedDispatchedTurn {
  const {
    committedCreatedAt,
    committedMessageId,
    directAgentId,
    effectiveRoomId,
    liveRunStatuses,
    savedAttempt,
  } = input;
  const committedCreatedMs =
    typeof committedCreatedAt === "string"
      ? Date.parse(committedCreatedAt)
      : Number.NaN;
  const hasServerCreatedAt = Number.isFinite(committedCreatedMs);
  const serverCausalFloorMs = hasServerCreatedAt
    ? committedCreatedMs - SERVER_CAUSAL_FLOOR_TOLERANCE_MS
    : null;
  const prior = savedAttempt?.priorAttempt ?? null;

  if (savedAttempt && prior) {
    if (serverCausalFloorMs !== null) {
      const preFirstSet = new Set(prior.baselineRunIds);
      const priorObservedCausal =
        prior.observedNewRunId !== null &&
        !preFirstSet.has(prior.observedNewRunId) &&
        isRunCausallyValidForServerMessage(
          prior.observedNewRunCreatedAtMs,
          serverCausalFloorMs,
        );
      const causalPreRetryBaselineRunId = findEarliestCausalBaselineRunId(
        savedAttempt.baselineRuns,
        prior.baselineRunIds,
        serverCausalFloorMs,
      );
      if (priorObservedCausal || causalPreRetryBaselineRunId !== null) {
        const observedNewRunId = priorObservedCausal
          ? prior.observedNewRunId
          : (findCausalLiveRunId(
              liveRunStatuses,
              directAgentId,
              effectiveRoomId,
              prior.baselineRunIds,
              serverCausalFloorMs,
            ) ?? causalPreRetryBaselineRunId);
        return {
          baselineRunIds: prior.baselineRunIds,
          committedMessageId,
          dispatchedAtMs: committedCreatedMs,
          kind: "dispatched_item",
          observedNewRunId,
          serverCausalFloorMs,
        };
      }
    } else if (
      prior.observedNewRunId !== null &&
      savedAttempt.observedNewRunId === null
    ) {
      // Fallback ONLY when server `created_at` is absent (synthetic 1-arg mocks).
      return {
        baselineRunIds: prior.baselineRunIds,
        committedMessageId,
        dispatchedAtMs: prior.attemptStartedAtMs,
        kind: "dispatched_item",
        observedNewRunId: prior.observedNewRunId,
        serverCausalFloorMs: null,
      };
    }
  }

  const isActiveOrLatchedAttempt = Boolean(
    savedAttempt &&
    (savedAttempt.observingActiveSend ||
      savedAttempt.observedNewRunId !== null),
  );

  if (isActiveOrLatchedAttempt && savedAttempt) {
    const currentObservedValid =
      savedAttempt.observedNewRunId !== null &&
      (serverCausalFloorMs === null ||
        isRunCausallyValidForServerMessage(
          savedAttempt.observedNewRunCreatedAtMs,
          serverCausalFloorMs,
        ));
    let observedNewRunId: string | null;
    if (currentObservedValid) {
      observedNewRunId = savedAttempt.observedNewRunId;
    } else if (serverCausalFloorMs !== null) {
      observedNewRunId = findCausalLiveRunId(
        liveRunStatuses,
        directAgentId,
        effectiveRoomId,
        savedAttempt.baselineRunIds,
        serverCausalFloorMs,
      );
    } else {
      const liveActiveRun = findLatestActiveForegroundRun(
        liveRunStatuses,
        directAgentId,
        effectiveRoomId,
        savedAttempt.baselineRunIds,
      );
      observedNewRunId = liveActiveRun ? liveActiveRun.run_id : null;
    }
    return {
      baselineRunIds: savedAttempt.baselineRunIds,
      committedMessageId,
      dispatchedAtMs: hasServerCreatedAt
        ? committedCreatedMs
        : savedAttempt.attemptStartedAtMs,
      kind: "dispatched_item",
      observedNewRunId,
      serverCausalFloorMs,
    };
  }

  // Delayed key-only receipt with no active observation and no latched run:
  // when server `created_at` is available, use pure server causality so a run
  // created after `message.created_at` is never dropped; otherwise exclude
  // currently terminal runs (like pause-period U) and lock any live active run.
  if (serverCausalFloorMs !== null) {
    const preBaseline = savedAttempt?.baselineRunIds ?? [];
    const olderTerminalIds: string[] = [];
    for (const run of liveRunStatuses) {
      if (!run || !isForegroundRun(run, effectiveRoomId)) continue;
      if (directAgentId && run.agent.id !== directAgentId) continue;
      if (run.status === "active") continue;
      const runCreatedMs = Date.parse(run.created_at);
      if (
        !isRunCausallyValidForServerMessage(runCreatedMs, serverCausalFloorMs)
      ) {
        olderTerminalIds.push(run.run_id);
      }
    }
    const baselineRunIds = Array.from(
      new Set([...preBaseline, ...olderTerminalIds]),
    );
    const observedNewRunId = findCausalLiveRunId(
      liveRunStatuses,
      directAgentId,
      effectiveRoomId,
      baselineRunIds,
      serverCausalFloorMs,
    );
    return {
      baselineRunIds,
      committedMessageId,
      dispatchedAtMs: committedCreatedMs,
      kind: "dispatched_item",
      observedNewRunId,
      serverCausalFloorMs,
    };
  }

  const baselineRunIds = Array.from(
    new Set([
      ...(savedAttempt?.baselineRunIds ?? []),
      ...collectTerminalForegroundRunIds(
        liveRunStatuses,
        directAgentId,
        effectiveRoomId,
      ),
    ]),
  );
  const liveActiveRun = findLatestActiveForegroundRun(
    liveRunStatuses,
    directAgentId,
    effectiveRoomId,
    baselineRunIds,
  );
  const liveActiveCreatedMs = liveActiveRun
    ? Date.parse(liveActiveRun.created_at)
    : Number.NaN;
  const dispatchedAtMs = Number.isFinite(liveActiveCreatedMs)
    ? Math.min(Date.now(), liveActiveCreatedMs)
    : Date.now();
  return {
    baselineRunIds,
    committedMessageId,
    dispatchedAtMs,
    kind: "dispatched_item",
    observedNewRunId: liveActiveRun ? liveActiveRun.run_id : null,
    serverCausalFloorMs: null,
  };
}

/**
 * Client-held follow-up queue capsule with five safety invariants:
 * 1. Positive-Allowlist Fail-Safe Pause (decoupled from ModelRecoveryStrip):
 *    only explicitly completed + replied runs release the next queued item;
 *    active/replied, aborted/replied, interrupted/resumable, detail-less
 *    stopped, and transient empty run lists all hold or pause.
 * 2. Wait While Editing & Remount Safety: inline editing draft, in-flight
 *    dispatch tracking, and re-confirm pause live in a scope-keyed module store
 *    so route switches / remounts never lose edits or blind-send.
 * 3. Persistent Idempotency Key & Strict Server Confirmation: every logical
 *    item owns a stable idempotency key (rotated only on body edit); abort or
 *    unconfirmed resolves NEVER drop item A, and outbox retries reconcile cleanly.
 * 4. Versioned High-Risk Confirmation & Live Air-Gap/Offline Recheck: stale
 *    non-modal privacy confirmations self-invalidate on edit/model/scope change,
 *    and offline / remote Air-Gap states block dispatch, Resume, and Steer.
 * 5. Recovery Switch Interlock: auto-dispatch, Resume, and Steer stay locked
 *    while any model switch PATCH is in flight.
 */
export function LocalQueueBar({
  agentWorking,
  canCompose,
  client,
  directAgentId,
  enqueueRef,
  eventsByRunStatusId,
  onHasItemsChange,
  onSendMessage,
  outgoingInFlightKeys,
  roomId,
  roomStatus,
  runStatuses,
  runStatusesSynchronized = true,
  scope,
  sharedUpdateInFlightRef,
  targetIsLocal,
  targetModelIdentity = "",
}: LocalQueueBarProps) {
  const t = useT();
  const airgap = useAirgap();
  const browserOffline = useSyncExternalStore(
    subscribeBrowserOnline,
    getBrowserOfflineSnapshot,
    () => false,
  );
  const scopeKey = localQueueStorageKey(scope);
  const effectiveRoomId = roomId ?? scope.sideChatId ?? scope.roomId;

  // Belt-and-suspenders owner sync on prop changes (ensureHydrated already
  // runs synchronous owner validation + corrupt-owner scrub before render read).
  useEffect(() => {
    reconcileLocalQueueOwner(scope.accountId, scope.tenantId);
  }, [scope.accountId, scope.tenantId]);

  const subscribeQueue = useCallback(
    (listener: () => void) => subscribeLocalQueue(scope, listener),
    [scope],
  );
  const getSnapshot = useCallback(() => getLocalQueueSnapshot(scope), [scope]);
  const snapshot = useSyncExternalStore(
    subscribeQueue,
    getSnapshot,
    getSnapshot,
  );

  const getRuntimeSnapshot = useCallback(
    () => getLocalQueueRuntimeState(scope),
    [scope],
  );
  const runtimeState = useSyncExternalStore(
    subscribeQueue,
    getRuntimeSnapshot,
    getRuntimeSnapshot,
  );

  const getSwitchLockedSnapshot = useCallback(
    () => isModelSwitchInFlight(scopeKey),
    [scopeKey],
  );
  const modelSwitchLocked = useSyncExternalStore(
    subscribeModelRecoveryTurnStore,
    getSwitchLockedSnapshot,
    getSwitchLockedSnapshot,
  );

  const { items, pauseReason } = snapshot;

  const [queueError, setQueueError] = useState<{
    readonly message: string;
    readonly scopeKey: string;
  } | null>(null);

  const dispatchInFlightRef = useRef(false);
  const activeScopeRef = useRef(scope);
  const activeScopeKeyRef = useRef(scopeKey);
  const activeAuthEpochRef = useRef(getLocalQueueAuthEpoch());
  const itemsCountRef = useRef(items.length);
  const pauseReasonRef = useRef(pauseReason);
  const mountedRef = useRef(true);
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const liveAirgapRef = useRef(airgap.enabled);
  const liveRoomStatusRef = useRef(roomStatus);
  const liveTargetIsLocalRef = useRef(targetIsLocal);
  const liveTargetModelIdentityRef = useRef(targetModelIdentity);
  const liveOutgoingKeysRef = useRef(outgoingInFlightKeys);
  const liveRunStatusesRef = useRef(runStatuses);

  useLayoutEffect(() => {
    activeScopeRef.current = scope;
    activeScopeKeyRef.current = scopeKey;
    activeAuthEpochRef.current = getLocalQueueAuthEpoch();
    itemsCountRef.current = items.length;
    pauseReasonRef.current = pauseReason;
    liveAirgapRef.current = airgap.enabled;
    liveRoomStatusRef.current = roomStatus;
    liveTargetIsLocalRef.current = targetIsLocal;
    liveTargetModelIdentityRef.current = targetModelIdentity;
    liveOutgoingKeysRef.current = outgoingInFlightKeys;
    liveRunStatusesRef.current = runStatuses;
  }, [
    airgap.enabled,
    items.length,
    outgoingInFlightKeys,
    pauseReason,
    roomStatus,
    runStatuses,
    scope,
    scopeKey,
    targetIsLocal,
    targetModelIdentity,
  ]);

  const checkQueueTransportAllowed = useCallback(():
    | { readonly ok: true }
    | { readonly ok: false; readonly message: string } => {
    const liveBrowserOffline = getBrowserOfflineSnapshot();
    const liveRoomOffline = liveRoomStatusRef.current === "offline";
    const liveAirgap = liveAirgapRef.current;
    const liveClientIsLocal = client ? isLocalClient(client.api) : true;
    const liveTargetIsLocal = liveTargetIsLocalRef.current;

    if (liveAirgap && (!liveClientIsLocal || liveTargetIsLocal === false)) {
      return { message: t(m.airgapCloudBlockedError), ok: false };
    }
    if (
      liveRoomOffline ||
      (liveBrowserOffline &&
        (!liveClientIsLocal || liveTargetIsLocal === false))
    ) {
      return { message: t(m.offlineActionBlockedError), ok: false };
    }
    return { ok: true };
  }, [client, t]);

  // Preserve remount safety: if the user navigates away while queued items
  // remain armed, pause them so returning requires explicit confirmation and
  // never surprises them with an immediate blind-send on mount. Guarded by
  // `activeAuthEpochRef` so unmounting after logout/account switch never writes
  // under a stale account owner.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const expectedEpoch = activeAuthEpochRef.current;
      if (getLocalQueueAuthEpoch() !== expectedEpoch) return;
      if (itemsCountRef.current > 0 && pauseReasonRef.current === null) {
        setLocalQueuePauseReason(
          activeScopeRef.current,
          "restored_after_reload",
          expectedEpoch,
        );
      }
    };
  }, []);

  // Reconcile outbox visibility/background retries that commit a queued item's
  // persistent idempotency key without the original dispatch closure. Guarded
  // by `authEpoch` (cross-account isolation) and `reconcileCommittedLocalQueueItem`
  // (preserves active unsaved inline edit drafts like "A revised").
  useEffect(() => {
    const subscribedAuthEpoch = getLocalQueueAuthEpoch();
    const subscribedScope = scope;
    const subscribedScopeKey = scopeKey;
    return subscribeCommittedIdempotencyKeys((event) => {
      if (getLocalQueueAuthEpoch() !== subscribedAuthEpoch) return;
      if (event.roomId !== effectiveRoomId) return;
      if (event.kind === "retry_ended") {
        updateLocalQueueRuntimeState(
          subscribedScope,
          (current) => ({
            ...current,
            dispatchAttemptsByKey: stopObservingDispatchAttempt(
              current.dispatchAttemptsByKey,
              event.idempotencyKey,
            ),
          }),
          subscribedAuthEpoch,
        );
        return;
      }
      const snap = getLocalQueueSnapshot(subscribedScope, subscribedAuthEpoch);
      const matched = snap.items.find(
        (item) => item.idempotencyKey === event.idempotencyKey,
      );
      if (!matched) return;
      if (event.kind === "retry_started") {
        const visibleRuns = collectForegroundRunRefs(
          liveRunStatusesRef.current,
          directAgentId,
          effectiveRoomId,
        );
        const retryStartedAtMs = Date.now();
        updateLocalQueueRuntimeState(
          subscribedScope,
          (current) => ({
            ...current,
            dispatchAttemptsByKey: {
              ...current.dispatchAttemptsByKey,
              [event.idempotencyKey]: buildNextDispatchAttempt(
                current.dispatchAttemptsByKey[event.idempotencyKey],
                retryStartedAtMs,
                visibleRuns,
              ),
            },
          }),
          subscribedAuthEpoch,
        );
        return;
      }
      const reconciled = reconcileCommittedLocalQueueItem(
        subscribedScope,
        matched.id,
        {
          expectedAuthEpoch: subscribedAuthEpoch,
          expectedIdempotencyKey: event.idempotencyKey,
        },
      );
      if (!reconciled.ok) {
        if (reconciled.reason === "storage_error") {
          setLocalQueuePauseReason(
            subscribedScope,
            "send_failed",
            subscribedAuthEpoch,
          );
          if (
            mountedRef.current &&
            activeScopeKeyRef.current === subscribedScopeKey
          ) {
            setQueueError({
              message: t(m.queueStorageError),
              scopeKey: subscribedScopeKey,
            });
          }
        }
        return;
      }
      const savedAttempt =
        getLocalQueueRuntimeState(subscribedScope).dispatchAttemptsByKey[
          event.idempotencyKey
        ];
      const nextTrackedTurn = resolveCommittedAttemptTracker({
        committedCreatedAt: event.createdAt,
        committedMessageId: event.messageId ?? null,
        directAgentId,
        effectiveRoomId,
        liveRunStatuses: liveRunStatusesRef.current,
        savedAttempt,
      });
      updateLocalQueueRuntimeState(
        subscribedScope,
        (current) => ({
          ...current,
          dispatchAttemptsByKey: omitDispatchAttemptKey(
            current.dispatchAttemptsByKey,
            event.idempotencyKey,
          ),
          inFlightItemId:
            current.inFlightItemId === matched.id
              ? null
              : current.inFlightItemId,
          inFlightTrackingKey:
            current.inFlightTrackingKey === matched.idempotencyKey
              ? null
              : current.inFlightTrackingKey,
          trackedDispatchedTurn: nextTrackedTurn,
        }),
        subscribedAuthEpoch,
      );
    });
  }, [directAgentId, effectiveRoomId, scope, scopeKey, t]);

  useEffect(() => {
    onHasItemsChange?.(items.length > 0);
  }, [items.length, onHasItemsChange]);

  const editingItemId =
    runtimeState.editingItemId &&
    items.some((item) => item.id === runtimeState.editingItemId)
      ? runtimeState.editingItemId
      : null;
  const editingDraft = editingItemId ? runtimeState.editingDraft : "";
  const isEditing = editingItemId !== null;
  const dispatchingItemId = runtimeState.inFlightItemId;
  const trackedTurn = runtimeState.trackedDispatchedTurn;

  useEffect(() => {
    if (editingItemId && editTextareaRef.current) {
      const el = editTextareaRef.current;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editingItemId]);

  const blockingRunState = useMemo(
    () =>
      resolveQueueBlockingRunState({
        agentId: directAgentId,
        eventsByRunStatusId,
        roomId: effectiveRoomId,
        runStatuses,
      }),
    [directAgentId, effectiveRoomId, eventsByRunStatusId, runStatuses],
  );

  // When we have just dispatched item A, ignore pre-A baseline failures while
  // waiting for A's brand-new run to appear so A is never falsely re-paused.
  const isPreDispatchBaselineFailure = Boolean(
    trackedTurn?.kind === "dispatched_item" &&
    blockingRunState.kind === "failed_or_unconfirmed" &&
    trackedTurn.baselineRunIds.includes(blockingRunState.runId),
  );

  const hasUnacknowledgedFailure = Boolean(
    blockingRunState.kind === "failed_or_unconfirmed" &&
    blockingRunState.runKey !== runtimeState.acknowledgedRunKey &&
    !isPreDispatchBaselineFailure,
  );

  // Register synchronous enqueue callback for RoomChatComposerSection.
  useEffect(() => {
    if (!enqueueRef) return;
    enqueueRef.current = (composition) => {
      setQueueError(null);
      const initialTrackedTurn: TrackedDispatchedTurn | null =
        agentWorking || blockingRunState.kind === "working"
          ? {
              kind: "existing_active_run",
              targetRunId:
                blockingRunState.kind === "working"
                  ? blockingRunState.runId
                  : null,
            }
          : null;
      const result = enqueueLocalQueueItem(scope, {
        body: composition.body,
        documentReferences: composition.documentReferences,
        initialTrackedTurn,
        mentionTokens: composition.mentionTokens,
        mentions: composition.mentions,
        skillReferences: composition.skillReferences,
      });
      if (!result.ok) {
        if (result.reason === "limit_exceeded") {
          setQueueError({
            message: t(m.queueFullError),
            scopeKey,
          });
        } else if (result.reason === "storage_error") {
          setQueueError({
            message: t(m.queueStorageError),
            scopeKey,
          });
        }
        return result;
      }
      return { ok: true };
    };
    return () => {
      enqueueRef.current = null;
    };
  }, [agentWorking, blockingRunState, enqueueRef, scope, scopeKey, t]);

  // Fail-Safe Pause: ANY unacknowledged non-succeeded foreground terminal run
  // (failure, aborted/replied, interrupted/resumable, detail-less stopped, or
  // late-arriving failure) immediately pauses the queue.
  useEffect(() => {
    if (items.length === 0) {
      if (
        blockingRunState.kind === "failed_or_unconfirmed" &&
        blockingRunState.runKey !== runtimeState.acknowledgedRunKey
      ) {
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          acknowledgedRunKey: blockingRunState.runKey,
          trackedDispatchedTurn: null,
        }));
      }
      return;
    }
    if (
      hasUnacknowledgedFailure &&
      blockingRunState.kind === "failed_or_unconfirmed"
    ) {
      if (pauseReason !== "reply_failed") {
        setLocalQueuePauseReason(scope, "reply_failed");
      }
      if (
        shouldClearTrackedTurnOnFailure(
          runtimeState.trackedDispatchedTurn,
          blockingRunState.runId,
        )
      ) {
        updateLocalQueueRuntimeState(scope, (current) =>
          shouldClearTrackedTurnOnFailure(
            current.trackedDispatchedTurn,
            blockingRunState.runId,
          )
            ? {
                ...current,
                trackedDispatchedTurn: null,
              }
            : current,
        );
      }
    }
  }, [
    blockingRunState,
    hasUnacknowledgedFailure,
    items.length,
    pauseReason,
    runtimeState.acknowledgedRunKey,
    runtimeState.trackedDispatchedTurn,
    scope,
  ]);

  // Pre-receipt active run lock (P1-6a): if an active foreground run for a
  // pending dispatch attempt arrives BEFORE the HTTP/outbox commit receipt,
  // lock `attempt.observedNewRunId` immediately so a transient empty gap
  // when the commit receipt arrives cannot fall back to an older reply.
  useEffect(() => {
    const attempts = runtimeState.dispatchAttemptsByKey;
    const pendingKeys = Object.keys(attempts);
    if (pendingKeys.length === 0 || runStatuses.length === 0) return;

    let updatedAttempts: Record<
      string,
      LocalQueueDispatchAttemptRecord
    > | null = null;

    for (const key of pendingKeys) {
      const attempt = attempts[key];
      // Latch ONLY while this attempt's explicit send call is actively in
      // flight; never latch unrelated runs from other devices while paused.
      if (
        !attempt ||
        !attempt.observingActiveSend ||
        attempt.observedNewRunId !== null
      ) {
        continue;
      }
      const baselineSet = new Set(attempt.baselineRunIds);
      const minCreatedAtMs =
        attempt.attemptStartedAtMs - STALE_POST_DISPATCH_RUN_CLOCK_SKEW_MS;
      for (let i = runStatuses.length - 1; i >= 0; i -= 1) {
        const candidate = runStatuses[i];
        if (!candidate || !isForegroundRun(candidate, effectiveRoomId))
          continue;
        if (directAgentId && candidate.agent.id !== directAgentId) continue;
        if (candidate.status !== "active") continue;
        if (baselineSet.has(candidate.run_id)) continue;
        const createdAtMs = Date.parse(candidate.created_at);
        if (!Number.isFinite(createdAtMs) || createdAtMs < minCreatedAtMs) {
          continue;
        }
        updatedAttempts ??= { ...attempts };
        updatedAttempts[key] = {
          ...attempt,
          observedNewRunCreatedAtMs: createdAtMs,
          observedNewRunId: candidate.run_id,
        };
        break;
      }
    }

    if (updatedAttempts) {
      const nextLocked = updatedAttempts;
      updateLocalQueueRuntimeState(
        scope,
        (current) => {
          let merged: Record<string, LocalQueueDispatchAttemptRecord> | null =
            null;
          for (const [k, locked] of Object.entries(nextLocked)) {
            const existing = current.dispatchAttemptsByKey[k];
            if (
              existing &&
              existing.observingActiveSend &&
              existing.observedNewRunId === null
            ) {
              merged ??= { ...current.dispatchAttemptsByKey };
              merged[k] = {
                ...existing,
                observedNewRunCreatedAtMs: locked.observedNewRunCreatedAtMs,
                observedNewRunId: locked.observedNewRunId,
              };
            }
          }
          return merged
            ? { ...current, dispatchAttemptsByKey: merged }
            : current;
        },
        activeAuthEpochRef.current,
      );
    }
  }, [
    directAgentId,
    effectiveRoomId,
    runStatuses,
    runtimeState.dispatchAttemptsByKey,
    scope,
  ]);

  // Strict positive-allowlist progression for tracked turns:
  // - Never releases on empty/missing run lists (active -> empty -> late aborted stays held).
  // - Never mistakes pre-A replies or acknowledged pre-A failures for A's outcome.
  // - Advances cleanly on terminal-only post-A completed+replied arrivals (no deadlock).
  useEffect(() => {
    if (!trackedTurn) return;

    if (trackedTurn.kind === "existing_active_run") {
      if (trackedTurn.targetRunId !== null) {
        let targetRun: TeamHubRunStatus | undefined;
        for (let i = runStatuses.length - 1; i >= 0; i -= 1) {
          const candidate = runStatuses[i];
          if (
            candidate &&
            candidate.run_id === trackedTurn.targetRunId &&
            isForegroundRun(candidate, effectiveRoomId) &&
            (!directAgentId || candidate.agent.id === directAgentId)
          ) {
            targetRun = candidate;
            break;
          }
        }
        // Strict targetRunId matching: if run X is absent from runStatuses
        // (empty list OR only older completed runs remain), STAY HELD!
        if (!targetRun) return;
        const targetState = resolveQueueBlockingRunState({
          agentId: directAgentId,
          eventsByRunStatusId,
          roomId: effectiveRoomId,
          runStatuses: [targetRun],
        });
        if (targetState.kind === "working") return;
        if (targetState.kind === "failed_or_unconfirmed") {
          setLocalQueuePauseReason(scope, "reply_failed");
          updateLocalQueueRuntimeState(scope, (current) => ({
            ...current,
            trackedDispatchedTurn: null,
          }));
          return;
        }
        if (targetState.kind === "user_canceled") {
          if (items.length > 0 && pauseReason === null) {
            setLocalQueuePauseReason(scope, "reply_failed");
          }
          updateLocalQueueRuntimeState(scope, (current) => ({
            ...current,
            trackedDispatchedTurn: null,
          }));
          return;
        }
        if (targetState.kind === "succeeded") {
          updateLocalQueueRuntimeState(scope, (current) => ({
            ...current,
            trackedDispatchedTurn: null,
          }));
        }
        return;
      }

      if (agentWorking || blockingRunState.kind === "working") {
        if (blockingRunState.kind === "working") {
          updateLocalQueueRuntimeState(scope, (current) =>
            current.trackedDispatchedTurn?.kind === "existing_active_run"
              ? {
                  ...current,
                  trackedDispatchedTurn: {
                    kind: "existing_active_run",
                    targetRunId: blockingRunState.runId,
                  },
                }
              : current,
          );
        }
        return;
      }
      if (blockingRunState.kind === "failed_or_unconfirmed") {
        setLocalQueuePauseReason(scope, "reply_failed");
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          trackedDispatchedTurn: null,
        }));
        return;
      }
      if (blockingRunState.kind === "user_canceled") {
        if (items.length > 0 && pauseReason === null) {
          setLocalQueuePauseReason(scope, "reply_failed");
        }
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          trackedDispatchedTurn: null,
        }));
        return;
      }
      if (blockingRunState.kind === "succeeded") {
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          trackedDispatchedTurn: null,
        }));
      }
      // `blockingRunState.kind === "none"` stays held (never release on empty).
      return;
    }

    // `trackedTurn.kind === "dispatched_item"`:
    // - Once `observedNewRunId` is locked onto A's real run, NEVER fall back
    //   to matching any other `run_id` across empty gaps or historical merges!
    // - Before `observedNewRunId` is locked, inspect ONLY foreground runs
    //   strictly not in `baselineRunIds` and created at/after `dispatchedAtMs - 5_000`.
    const baselineSet = new Set(trackedTurn.baselineRunIds);
    let postDispatchRun: TeamHubRunStatus | undefined;
    if (trackedTurn.observedNewRunId) {
      for (let i = runStatuses.length - 1; i >= 0; i -= 1) {
        const candidate = runStatuses[i];
        if (
          candidate &&
          candidate.run_id === trackedTurn.observedNewRunId &&
          isForegroundRun(candidate, effectiveRoomId) &&
          (!directAgentId || candidate.agent.id === directAgentId)
        ) {
          postDispatchRun = candidate;
          break;
        }
      }
      // Locked onto observedNewRunId: stay held if transiently absent.
      if (!postDispatchRun) return;
    } else {
      const minCreatedAtMs =
        trackedTurn.serverCausalFloorMs ??
        trackedTurn.dispatchedAtMs - STALE_POST_DISPATCH_RUN_CLOCK_SKEW_MS;
      for (let i = runStatuses.length - 1; i >= 0; i -= 1) {
        const candidate = runStatuses[i];
        if (!candidate || !isForegroundRun(candidate, effectiveRoomId))
          continue;
        if (directAgentId && candidate.agent.id !== directAgentId) continue;
        if (baselineSet.has(candidate.run_id)) continue;
        const createdAtMs = Date.parse(candidate.created_at);
        if (!Number.isFinite(createdAtMs) || createdAtMs < minCreatedAtMs) {
          continue;
        }
        postDispatchRun = candidate;
        break;
      }
    }

    // No post-A run observed yet (or run list transiently empty) -> stay held.
    if (!postDispatchRun) return;

    const postRunState = resolveQueueBlockingRunState({
      agentId: directAgentId,
      eventsByRunStatusId,
      roomId: effectiveRoomId,
      runStatuses: [postDispatchRun],
    });

    if (postRunState.kind === "working") {
      if (trackedTurn.observedNewRunId !== postDispatchRun.run_id) {
        updateLocalQueueRuntimeState(scope, (current) =>
          current.trackedDispatchedTurn?.kind === "dispatched_item"
            ? {
                ...current,
                trackedDispatchedTurn: {
                  ...current.trackedDispatchedTurn,
                  observedNewRunId: postDispatchRun.run_id,
                },
              }
            : current,
        );
      }
      return;
    }

    if (postRunState.kind === "failed_or_unconfirmed") {
      setLocalQueuePauseReason(scope, "reply_failed");
      updateLocalQueueRuntimeState(scope, (current) => ({
        ...current,
        trackedDispatchedTurn: null,
      }));
      return;
    }

    if (postRunState.kind === "user_canceled") {
      if (items.length > 0 && pauseReason === null) {
        setLocalQueuePauseReason(scope, "reply_failed");
      }
      updateLocalQueueRuntimeState(scope, (current) => ({
        ...current,
        trackedDispatchedTurn: null,
      }));
      return;
    }

    if (postRunState.kind === "succeeded") {
      updateLocalQueueRuntimeState(scope, (current) => ({
        ...current,
        trackedDispatchedTurn: null,
      }));
    }
  }, [
    agentWorking,
    blockingRunState,
    directAgentId,
    effectiveRoomId,
    eventsByRunStatusId,
    items.length,
    pauseReason,
    runStatuses,
    scope,
    trackedTurn,
  ]);

  const dispatchItem = useCallback(
    async (
      item: LocalQueuedPromptItem,
      mode: "normal" | "steer",
    ): Promise<boolean> => {
      if (
        dispatchInFlightRef.current ||
        !canCompose ||
        modelSwitchLocked ||
        sharedUpdateInFlightRef?.current
      ) {
        return false;
      }

      // Live Air-Gap / offline transport guard before dispatch or Steer.
      const transportCheck = checkQueueTransportAllowed();
      if (!transportCheck.ok) {
        setLocalQueuePauseReason(scope, "send_failed");
        setQueueError({ message: transportCheck.message, scopeKey });
        return false;
      }

      const existingRuntime = getLocalQueueRuntimeState(scope);
      if (existingRuntime.inFlightItemId !== null) {
        return false;
      }
      // Avoid firing a duplicate request if this item's persistent idempotency
      // key is already actively sending in the Room message outbox.
      if (liveOutgoingKeysRef.current?.has(item.idempotencyKey)) {
        return false;
      }

      dispatchInFlightRef.current = true;
      const capturedScopeKey = scopeKey;
      const capturedItemId = item.id;
      const capturedUpdatedAt = item.updatedAt;
      const capturedBody = item.body;
      const capturedIdempotencyKey = item.idempotencyKey;
      const capturedSwitchEpoch = getModelSwitchEpoch(scopeKey);
      const capturedAuthEpoch = getLocalQueueAuthEpoch();
      const capturedTargetModel = liveTargetModelIdentityRef.current;
      const nextAttempt = buildNextDispatchAttempt(
        existingRuntime.dispatchAttemptsByKey[capturedIdempotencyKey],
        Date.now(),
        collectForegroundRunRefs(
          liveRunStatusesRef.current,
          directAgentId,
          effectiveRoomId,
        ),
      );

      updateLocalQueueRuntimeState(
        scope,
        (current) => ({
          ...current,
          dispatchAttemptsByKey: {
            ...current.dispatchAttemptsByKey,
            [capturedIdempotencyKey]: nextAttempt,
          },
          inFlightItemId: capturedItemId,
          inFlightTrackingKey: capturedIdempotencyKey,
        }),
        capturedAuthEpoch,
      );
      setQueueError(null);

      let confirmedByServer = false;

      const isItemVersionStillValid = (): boolean => {
        if (getLocalQueueAuthEpoch() !== capturedAuthEpoch) return false;
        if (activeScopeKeyRef.current !== capturedScopeKey) return false;
        if (getModelSwitchEpoch(capturedScopeKey) !== capturedSwitchEpoch) {
          return false;
        }
        if (liveTargetModelIdentityRef.current !== capturedTargetModel) {
          return false;
        }
        if (
          isModelSwitchInFlight(capturedScopeKey) ||
          sharedUpdateInFlightRef?.current
        ) {
          return false;
        }
        if (!checkQueueTransportAllowed().ok) return false;
        const currentRuntime = getLocalQueueRuntimeState(scope);
        if (currentRuntime.editingItemId === capturedItemId) return false;
        const liveItem = getLocalQueueSnapshot(scope).items.find(
          (entry) => entry.id === capturedItemId,
        );
        return Boolean(
          liveItem &&
          liveItem.updatedAt === capturedUpdatedAt &&
          liveItem.body === capturedBody,
        );
      };

      const commitRemovalAndTrack = (
        messageId: string | null,
        createdAt?: string,
      ) => {
        confirmedByServer = true;
        // Cross-account guard: if user logged out or switched accounts while
        // dispatch was in flight, discard without touching storage or new owner.
        if (getLocalQueueAuthEpoch() !== capturedAuthEpoch) {
          return;
        }
        // Reconcile item atomically: verifies version match AND preserves any
        // active unsaved inline edit draft ("A revised") instead of wiping it.
        const reconciled = reconcileCommittedLocalQueueItem(
          scope,
          capturedItemId,
          {
            expectedAuthEpoch: capturedAuthEpoch,
            expectedBody: capturedBody,
            expectedIdempotencyKey: capturedIdempotencyKey,
            expectedUpdatedAt: capturedUpdatedAt,
          },
        );
        if (!reconciled.ok && reconciled.reason === "storage_error") {
          setLocalQueuePauseReason(scope, "send_failed", capturedAuthEpoch);
          if (
            mountedRef.current &&
            activeScopeKeyRef.current === capturedScopeKey
          ) {
            setQueueError({
              message: t(m.queueStorageError),
              scopeKey: capturedScopeKey,
            });
          }
        }
        const liveAttempt =
          getLocalQueueRuntimeState(scope).dispatchAttemptsByKey[
            capturedIdempotencyKey
          ] ?? nextAttempt;
        const nextTrackedTurn =
          mode === "normal"
            ? resolveCommittedAttemptTracker({
                committedCreatedAt: createdAt,
                committedMessageId: messageId,
                directAgentId,
                effectiveRoomId,
                liveRunStatuses: liveRunStatusesRef.current,
                savedAttempt: liveAttempt,
              })
            : null;
        updateLocalQueueRuntimeState(
          scope,
          (current) => ({
            ...current,
            dispatchAttemptsByKey: omitDispatchAttemptKey(
              current.dispatchAttemptsByKey,
              capturedIdempotencyKey,
            ),
            trackedDispatchedTurn:
              nextTrackedTurn ?? current.trackedDispatchedTurn,
          }),
          capturedAuthEpoch,
        );
      };

      try {
        const outcome = await onSendMessage(
          {
            body: capturedBody,
            contextMessages: [],
            ...(mode === "steer" ? { deliveryMode: "steer" as const } : {}),
            documentContexts: [],
            ...(item.documentReferences.length > 0
              ? { documentReferences: [...item.documentReferences] }
              : {}),
            files: [],
            mentions: [...item.mentions],
            ...(item.mentionTokens
              ? { mentionTokens: { ...item.mentionTokens } }
              : {}),
            messageIdempotencyKey: capturedIdempotencyKey,
            onCommitted: (messageId, createdAt) => {
              commitRemovalAndTrack(messageId, createdAt);
            },
            ...(item.skillReferences.length > 0
              ? { skillReferences: [...item.skillReferences] }
              : {}),
          },
          {
            bypassLocalQueueRouting: true,
            confirmStillValid: isItemVersionStillValid,
          },
        );

        // Cross-account guard before touching any storage or runtime state on settle.
        if (getLocalQueueAuthEpoch() !== capturedAuthEpoch) {
          return false;
        }

        if (outcome === "blocked_high_risk") {
          setLocalQueuePauseReason(
            scope,
            "high_risk_blocked",
            capturedAuthEpoch,
          );
          updateLocalQueueRuntimeState(
            scope,
            (current) => ({
              ...current,
              dispatchAttemptsByKey: restoreOrOmitRejectedAttempt(
                current.dispatchAttemptsByKey,
                capturedIdempotencyKey,
              ),
              inFlightItemId: null,
              inFlightTrackingKey: null,
              trackedDispatchedTurn: null,
            }),
            capturedAuthEpoch,
          );
          return false;
        }

        if (outcome === "committed" && !confirmedByServer) {
          commitRemovalAndTrack(null);
          return true;
        }

        // Strict confirmation receipt: if the send resolved without invoking
        // onCommitted (e.g., aborted transport or unconfirmed response), NEVER
        // drop item A — retain it and pause the queue immediately. Clear or
        // restore prior attempt when explicitly rejected pre-network
        // (`outcome === false`); otherwise stop active observation while
        // preserving any run ID already latched during the send window.
        if (!confirmedByServer) {
          setLocalQueuePauseReason(scope, "send_failed", capturedAuthEpoch);
          updateLocalQueueRuntimeState(
            scope,
            (current) => ({
              ...current,
              dispatchAttemptsByKey:
                outcome === false
                  ? restoreOrOmitRejectedAttempt(
                      current.dispatchAttemptsByKey,
                      capturedIdempotencyKey,
                    )
                  : stopObservingDispatchAttempt(
                      current.dispatchAttemptsByKey,
                      capturedIdempotencyKey,
                    ),
              inFlightItemId: null,
              inFlightTrackingKey: null,
              trackedDispatchedTurn: null,
            }),
            capturedAuthEpoch,
          );
          if (
            outcome !== false &&
            mountedRef.current &&
            activeScopeKeyRef.current === capturedScopeKey
          ) {
            setQueueError({
              message: t(m.queueSendError),
              scopeKey: capturedScopeKey,
            });
          }
          return false;
        }

        return true;
      } catch {
        if (getLocalQueueAuthEpoch() !== capturedAuthEpoch) {
          return false;
        }
        if (confirmedByServer) {
          return true;
        }
        setLocalQueuePauseReason(scope, "send_failed", capturedAuthEpoch);
        updateLocalQueueRuntimeState(
          scope,
          (current) => ({
            ...current,
            dispatchAttemptsByKey: stopObservingDispatchAttempt(
              current.dispatchAttemptsByKey,
              capturedIdempotencyKey,
            ),
            inFlightItemId: null,
            inFlightTrackingKey: null,
            trackedDispatchedTurn: null,
          }),
          capturedAuthEpoch,
        );
        if (
          mountedRef.current &&
          activeScopeKeyRef.current === capturedScopeKey
        ) {
          setQueueError({
            message: t(m.queueSendError),
            scopeKey: capturedScopeKey,
          });
        }
        return false;
      } finally {
        dispatchInFlightRef.current = false;
        if (getLocalQueueAuthEpoch() === capturedAuthEpoch) {
          updateLocalQueueRuntimeState(
            scope,
            (current) =>
              current.inFlightItemId === capturedItemId ||
              current.inFlightTrackingKey === capturedIdempotencyKey
                ? {
                    ...current,
                    inFlightItemId:
                      current.inFlightItemId === capturedItemId
                        ? null
                        : current.inFlightItemId,
                    inFlightTrackingKey:
                      current.inFlightTrackingKey === capturedIdempotencyKey
                        ? null
                        : current.inFlightTrackingKey,
                  }
                : current,
            capturedAuthEpoch,
          );
        }
      }
    },
    [
      canCompose,
      checkQueueTransportAllowed,
      directAgentId,
      effectiveRoomId,
      modelSwitchLocked,
      onSendMessage,
      scope,
      scopeKey,
      sharedUpdateInFlightRef,
      t,
    ],
  );

  // Strict auto-dispatch gate: fires head item ONLY when:
  // - full initial run-status snapshot has loaded (never on partial SSE),
  // - room is not working and tracked previous turn has confirmed completion,
  // - queue is armed (pauseReason === null) and no unacknowledged failure exists,
  // - no item is being edited (Wait While Editing),
  // - no model switch PATCH is in flight (Recovery <-> Queue Interlock),
  // - live Air-Gap / offline transport check allows sending.
  useEffect(() => {
    if (
      !runStatusesSynchronized ||
      !canCompose ||
      agentWorking ||
      blockingRunState.kind === "working" ||
      items.length === 0 ||
      pauseReason !== null ||
      isEditing ||
      hasUnacknowledgedFailure ||
      modelSwitchLocked ||
      sharedUpdateInFlightRef?.current ||
      dispatchInFlightRef.current ||
      dispatchingItemId !== null ||
      trackedTurn !== null
    ) {
      return;
    }

    const transportCheck = checkQueueTransportAllowed();
    if (!transportCheck.ok) {
      setLocalQueuePauseReason(scope, "send_failed");
      setQueueError({ message: transportCheck.message, scopeKey });
      return;
    }

    const head = items[0];
    if (!head) return;
    void dispatchItem(head, "normal");
  }, [
    agentWorking,
    airgap.enabled,
    blockingRunState.kind,
    browserOffline,
    canCompose,
    checkQueueTransportAllowed,
    dispatchItem,
    dispatchingItemId,
    hasUnacknowledgedFailure,
    isEditing,
    items,
    modelSwitchLocked,
    pauseReason,
    roomStatus,
    runStatusesSynchronized,
    scope,
    scopeKey,
    sharedUpdateInFlightRef,
    targetIsLocal,
    trackedTurn,
  ]);

  const visibleError =
    queueError?.scopeKey === scopeKey ? queueError.message : null;

  if (items.length === 0 && !visibleError) {
    return null;
  }

  const isPaused = pauseReason !== null || hasUnacknowledgedFailure;
  const effectivePauseReason =
    pauseReason ?? (hasUnacknowledgedFailure ? "reply_failed" : null);

  function startEditing(item: LocalQueuedPromptItem) {
    updateLocalQueueRuntimeState(scope, (current) => ({
      ...current,
      editingDraft: item.body,
      editingItemId: item.id,
    }));
  }

  function cancelEditing() {
    updateLocalQueueRuntimeState(scope, (current) => ({
      ...current,
      editingDraft: "",
      editingItemId: null,
    }));
  }

  function saveEditing() {
    if (!editingItemId) return;
    if (!editingDraft.trim()) return;
    const saved = updateLocalQueueItem(scope, editingItemId, editingDraft);
    if (saved.ok) {
      setQueueError(null);
      updateLocalQueueRuntimeState(scope, (current) => ({
        ...current,
        editingDraft: "",
        editingItemId: null,
      }));
    } else if (saved.reason === "storage_error") {
      setQueueError({ message: t(m.queueStorageError), scopeKey });
    } else if (saved.reason === "limit_exceeded") {
      setQueueError({ message: t(m.queueFullError), scopeKey });
    }
  }

  function handleEditKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (isImeComposition(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelEditing();
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      saveEditing();
    }
  }

  function handleResume() {
    if (
      isEditing ||
      modelSwitchLocked ||
      sharedUpdateInFlightRef?.current ||
      dispatchInFlightRef.current ||
      dispatchingItemId !== null ||
      items.length === 0
    ) {
      return;
    }
    const transportCheck = checkQueueTransportAllowed();
    if (!transportCheck.ok) {
      setQueueError({ message: transportCheck.message, scopeKey });
      return;
    }
    setQueueError(null);
    const ackKey =
      blockingRunState.kind === "failed_or_unconfirmed"
        ? blockingRunState.runKey
        : runtimeState.acknowledgedRunKey;
    const activeTrackedTurn =
      getLocalQueueRuntimeState(scope).trackedDispatchedTurn;
    const unpaused = setLocalQueuePauseReason(scope, null);
    if (!unpaused) {
      setQueueError({ message: t(m.queueStorageError), scopeKey });
      return;
    }
    updateLocalQueueRuntimeState(scope, (current) => ({
      ...current,
      acknowledgedRunKey: ackKey,
      // Never drop an active tracker for an already-committed item A when
      // unpausing — arm the queue so B waits cleanly for A's run to complete.
      trackedDispatchedTurn:
        current.trackedDispatchedTurn ??
        (agentWorking || blockingRunState.kind === "working"
          ? {
              kind: "existing_active_run",
              targetRunId:
                blockingRunState.kind === "working"
                  ? blockingRunState.runId
                  : null,
            }
          : null),
    }));
    if (
      activeTrackedTurn !== null ||
      agentWorking ||
      blockingRunState.kind === "working" ||
      !runStatusesSynchronized
    ) {
      return;
    }
    const head = items[0];
    if (head) {
      void dispatchItem(head, "normal");
    }
  }

  function handleClearAll() {
    if (dispatchInFlightRef.current || dispatchingItemId !== null) return;
    if (!clearLocalQueueScope(scope)) {
      setQueueError({ message: t(m.queueStorageError), scopeKey });
      return;
    }
    setQueueError(null);
  }

  function handleRemoveItem(itemId: string) {
    if (dispatchingItemId === itemId) return;
    const removed = tryRemoveLocalQueueItem(scope, itemId);
    if (!removed.ok && removed.reason === "storage_error") {
      setQueueError({ message: t(m.queueStorageError), scopeKey });
    }
  }

  const pauseNoticeText = isEditing
    ? t(m.queueEditingNotice)
    : effectivePauseReason === "restored_after_reload"
      ? t(m.queuePausedReloadNotice, { count: items.length })
      : effectivePauseReason === "high_risk_blocked"
        ? t(m.queueHighRiskPausedNotice)
        : effectivePauseReason === "send_failed"
          ? t(m.queueSendError)
          : effectivePauseReason === "reply_failed"
            ? t(m.queuePausedFailureNotice)
            : null;

  const resumeDisabled =
    isEditing || modelSwitchLocked || Boolean(dispatchingItemId) || !canCompose;

  const resumeTitle = isEditing
    ? t(m.queueResumeDisabledEditingTitle)
    : modelSwitchLocked
      ? t(m.queueResumeDisabledSwitchingTitle)
      : t(m.queueResumeAction);

  return (
    <section
      aria-label={t(m.queueRegionAria)}
      className="room-readable mb-1.5"
      data-queue-editing={isEditing ? "true" : "false"}
      data-queue-pause-reason={effectivePauseReason ?? "none"}
      data-queue-paused={isPaused ? "true" : "false"}
      data-testid="local-queue-bar"
    >
      <div
        className={
          isPaused || isEditing
            ? "rounded-xl border border-(--app-status-warning-border) bg-(--app-status-warning-surface) px-2.5 py-2 text-xs text-app-ink"
            : "rounded-xl border border-border bg-app-surface-soft/75 px-2.5 py-1.5 text-xs text-app-ink"
        }
        data-queue-paused={isPaused || isEditing ? "true" : "false"}
      >
        {items.length > 0 ? (
          <>
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <div className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-app-muted">
                <Icon
                  aria-hidden="true"
                  className={
                    isPaused || isEditing
                      ? "text-(--app-status-warning-text)"
                      : undefined
                  }
                  icon={isPaused ? PauseIcon : Clock01Icon}
                  size={12}
                />
                <span>{t(m.queueCountHeader, { count: items.length })}</span>
                {isPaused ? (
                  <span
                    className="rounded-md border border-(--app-status-warning-border) bg-card/85 px-1.5 py-0.5 text-[10px] font-medium text-(--app-status-warning-text)"
                    data-testid="local-queue-paused-badge"
                  >
                    {t(m.queuePausedBadge)}
                  </span>
                ) : null}
                {isEditing ? (
                  <span
                    className="rounded-md border border-border/80 bg-card/85 px-1.5 py-0.5 text-[10px] font-medium text-app-ink"
                    data-testid="local-queue-editing-badge"
                  >
                    {t(m.queueEditingBadge)}
                  </span>
                ) : null}
              </div>

              {isPaused || isEditing ? (
                <div className="flex shrink-0 flex-wrap items-center gap-1">
                  {isPaused ? (
                    <Button
                      className="h-6 gap-1 px-2 text-[11px]"
                      data-testid="local-queue-resume"
                      data-voice-risk="never"
                      disabled={resumeDisabled}
                      onClick={handleResume}
                      size="compact"
                      title={resumeTitle}
                      tone="primary"
                      type="button"
                    >
                      <Icon aria-hidden="true" icon={PlayIcon} size={11} />
                      <span>{t(m.queueResumeAction)}</span>
                    </Button>
                  ) : null}
                  {!isEditing && items[0] ? (
                    <Button
                      className="h-6 gap-1 px-2 text-[11px]"
                      data-testid="local-queue-edit-first"
                      disabled={Boolean(dispatchingItemId)}
                      onClick={() => {
                        if (items[0]) startEditing(items[0]);
                      }}
                      size="compact"
                      tone="secondary"
                      type="button"
                    >
                      <Icon
                        aria-hidden="true"
                        icon={PencilEdit02Icon}
                        size={11}
                      />
                      <span>{t(m.queueEditNextAction)}</span>
                    </Button>
                  ) : null}
                  <Button
                    className="h-6 px-2 text-[11px] text-app-muted hover:text-app-ink"
                    data-testid="local-queue-clear"
                    data-voice-risk="never"
                    disabled={Boolean(dispatchingItemId)}
                    onClick={handleClearAll}
                    size="compact"
                    tone="ghost"
                    type="button"
                  >
                    {t(m.queueClearAction)}
                  </Button>
                </div>
              ) : null}
            </div>

            {pauseNoticeText ? (
              <p
                className="mb-1.5 text-[11px] leading-4 text-app-muted [overflow-wrap:anywhere]"
                data-testid="local-queue-pause-notice"
                role="status"
              >
                {pauseNoticeText}
              </p>
            ) : null}

            <ul className="max-h-36 space-y-1 overflow-y-auto">
              {items.map((item, index) => {
                const isThisEditing = editingItemId === item.id;
                const isThisDispatching = dispatchingItemId === item.id;
                const preview = summarizeQueueBody(item.body);

                if (isThisEditing) {
                  const canSave = editingDraft.trim().length > 0;
                  return (
                    <li
                      className="rounded-lg bg-card/90 p-2"
                      data-local-queued-id={item.id}
                      data-testid={`local-queue-item-editing-${item.id}`}
                      key={item.id}
                    >
                      <textarea
                        aria-label={t(m.queueEditTextareaAria)}
                        className="w-full min-h-14 resize-y rounded-lg border border-border bg-card px-2 py-1.5 text-xs leading-5 text-app-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                        data-testid="local-queue-edit-textarea"
                        onChange={(event) =>
                          updateLocalQueueRuntimeState(scope, (current) => ({
                            ...current,
                            editingDraft: event.target.value,
                            editingItemId: item.id,
                          }))
                        }
                        onKeyDown={handleEditKeyDown}
                        ref={editTextareaRef}
                        rows={2}
                        value={editingDraft}
                      />
                      <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                        {!canSave ? (
                          <span className="text-[11px] text-app-muted">
                            {t(m.queueEditEmptyHint)}
                          </span>
                        ) : (
                          <span />
                        )}
                        <div className="flex shrink-0 items-center gap-1">
                          <Button
                            className="h-6 px-2 text-[11px]"
                            data-testid="local-queue-edit-cancel"
                            onClick={cancelEditing}
                            size="compact"
                            tone="ghost"
                            type="button"
                          >
                            {t(m.queueCancelEditAction)}
                          </Button>
                          <Button
                            className="h-6 gap-1 px-2 text-[11px]"
                            data-testid="local-queue-edit-save"
                            disabled={!canSave}
                            onClick={saveEditing}
                            size="compact"
                            tone="primary"
                            type="button"
                          >
                            <Icon
                              aria-hidden="true"
                              icon={Tick02Icon}
                              size={11}
                            />
                            <span>{t(m.queueSaveEditAction)}</span>
                          </Button>
                        </div>
                      </div>
                    </li>
                  );
                }

                return (
                  <li
                    className="flex min-w-0 items-center gap-1.5 rounded-lg bg-card/85 px-2 py-1"
                    data-local-queued-id={item.id}
                    data-testid={`local-queue-item-${item.id}`}
                    key={item.id}
                  >
                    <span className="shrink-0 font-mono text-[10px] text-app-muted">
                      #{index + 1}
                    </span>
                    <span
                      className="min-w-0 flex-1 truncate text-app-body"
                      title={preview}
                    >
                      {preview}
                    </span>
                    <div className="flex shrink-0 items-center gap-1">
                      {!isPaused && !isEditing && agentWorking && canCompose ? (
                        <Button
                          className="h-6 gap-1 px-1.5 text-[11px]"
                          data-testid={`local-queue-steer-${item.id}`}
                          data-voice-risk="never"
                          disabled={
                            Boolean(dispatchingItemId) || modelSwitchLocked
                          }
                          onClick={() => void dispatchItem(item, "steer")}
                          size="compact"
                          title={t(m.queueSteerNowTitle)}
                          tone="secondary"
                          type="button"
                        >
                          <Icon aria-hidden="true" icon={SentIcon} size={11} />
                          <span>{t(m.queueSteerNowAction)}</span>
                        </Button>
                      ) : null}
                      <Button
                        aria-label={t(m.queueEditItemAria)}
                        className="size-6 text-app-muted hover:text-app-ink"
                        data-testid={`local-queue-edit-${item.id}`}
                        disabled={isThisDispatching}
                        onClick={() => startEditing(item)}
                        size="compactIcon"
                        title={t(m.queueEditItemAction)}
                        tone="ghost"
                        type="button"
                      >
                        <Icon
                          aria-hidden="true"
                          icon={PencilEdit02Icon}
                          size={12}
                        />
                      </Button>
                      <Button
                        aria-label={t(m.queueRemoveItemAria)}
                        className="size-6 text-app-muted hover:text-app-ink"
                        data-testid={`local-queue-remove-${item.id}`}
                        data-voice-risk="never"
                        disabled={isThisDispatching}
                        onClick={() => handleRemoveItem(item.id)}
                        size="compactIcon"
                        title={t(m.queueRemoveItemAria)}
                        tone="ghost"
                        type="button"
                      >
                        <Icon
                          aria-hidden="true"
                          icon={Delete02Icon}
                          size={12}
                        />
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ul>
          </>
        ) : null}

        {visibleError ? (
          <div
            className="mt-1.5 flex items-center justify-between gap-2 text-[11px] text-app-danger"
            data-testid="local-queue-error"
            role="alert"
          >
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
              {visibleError}
            </span>
            <button
              aria-label={t(m.queueCancelEditAction)}
              className="shrink-0 rounded p-0.5 text-app-muted hover:text-app-ink"
              onClick={() => setQueueError(null)}
              type="button"
            >
              <Icon aria-hidden="true" icon={Cancel01Icon} size={11} />
            </button>
          </div>
        ) : null}
      </div>
    </section>
  );
}
