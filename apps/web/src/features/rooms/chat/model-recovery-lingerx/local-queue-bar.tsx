import { PrivacyBanner } from "../../privacy-hold-lingerx/privacy-banner";
import type { usePrivacyHold } from "../../privacy-hold-lingerx/use-privacy-hold";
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
import { uxA11yW2Messages as uxa } from "@/i18n/ux-a11y-w2.messages";
import { compactAriaTarget } from "@/lib/aria-target";
import { isImeComposition } from "@/lib/ime";

import {
  type EditRecoveryScope,
  editRecoveryScopeKey,
} from "../edit-recovery-lingerx/edit-target-recovery-store";
import { useEditTargetLossGuard } from "../edit-recovery-lingerx/use-edit-target-loss-guard";
import type { MessageComposition } from "../message-composer";
import {
  clearLocalQueueScope,
  enqueueLocalQueueItem,
  getLocalQueueRuntimeState,
  getLocalQueueSnapshot,
  isCurrentLocalQueueItem,
  type LocalQueueCompletionCausalGuard,
  type LocalQueueDispatchAttemptRecord,
  type LocalQueueDispatchPriorAttempt,
  type LocalQueuedPromptItem,
  type LocalQueueObservedRunOutcome,
  type LocalQueueObservedRunRef,
  type LocalQueuePauseReason,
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
  readonly privacy?: ReturnType<typeof usePrivacyHold>;
  readonly agentWorking: boolean;
  readonly canCompose: boolean;
  readonly client?: TeamHubClient;
  readonly directAgentId?: string;
  readonly enqueueRef?: MutableRefObject<LocalQueueEnqueueFn | null>;
  readonly eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly onHasItemsChange?: (hasItems: boolean) => void;
  readonly onVisibilityChange?: (state: {
    readonly hasPrivacyReview: boolean;
    readonly hasVisibleContent: boolean;
  }) => void;
  readonly onSendMessage: (
    composition: MessageComposition & {
      readonly validateQueuedSend: () => boolean;
    },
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
  readonly threadId?: string;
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

function classifyObservedRunOutcome(
  run: TeamHubRunStatus,
  agentId: string | undefined,
  roomId: string | undefined,
  eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
): LocalQueueObservedRunOutcome {
  const state = resolveQueueBlockingRunState({
    agentId,
    eventsByRunStatusId,
    roomId,
    runStatuses: [run],
  });
  return state.kind === "none" ? "failed_or_unconfirmed" : state.kind;
}

function compareObservedRunRefs(
  a: LocalQueueObservedRunRef,
  b: LocalQueueObservedRunRef,
): number {
  const aFinite = Number.isFinite(a.createdAtMs);
  const bFinite = Number.isFinite(b.createdAtMs);
  if (aFinite && bFinite && a.createdAtMs !== b.createdAtMs) {
    return a.createdAtMs - b.createdAtMs;
  }
  if (aFinite !== bFinite) {
    return aFinite ? -1 : 1;
  }
  return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
}

function mergeObservedRunRefs(
  existing: readonly LocalQueueObservedRunRef[],
  incoming: readonly LocalQueueObservedRunRef[],
): readonly LocalQueueObservedRunRef[] {
  if (incoming.length === 0) return existing;
  const byId = new Map<string, LocalQueueObservedRunRef>();
  for (const ref of existing) {
    byId.set(ref.runId, ref);
  }
  let changed = false;
  for (const ref of incoming) {
    const prev = byId.get(ref.runId);
    // A terminal `succeeded` runId never legitimately regresses to `working`;
    // seeing `working` after `succeeded` on the same `runId` is always a stale
    // lower-revision snapshot (e.g., query-key switch). Preserve `succeeded`
    // and its provenance.
    if (prev?.outcome === "succeeded" && ref.outcome === "working") {
      continue;
    }
    const nextCreatedAtMs = Number.isFinite(ref.createdAtMs)
      ? ref.createdAtMs
      : (prev?.createdAtMs ?? Number.NaN);
    const nextOutcome = ref.outcome ?? prev?.outcome;
    // Preserve active-send provenance across identical outcomes, but NEVER
    // promote a pause-only outcome transition (e.g. `working -> succeeded`
    // while paused) to `observedDuringActiveSend: true`.
    const nextObservedDuringActiveSend =
      prev && prev.outcome === nextOutcome
        ? Boolean(prev.observedDuringActiveSend || ref.observedDuringActiveSend)
        : Boolean(ref.observedDuringActiveSend);
    if (
      !prev ||
      prev.createdAtMs !== nextCreatedAtMs ||
      prev.outcome !== nextOutcome ||
      Boolean(prev.observedDuringActiveSend) !== nextObservedDuringActiveSend
    ) {
      changed = true;
      byId.set(ref.runId, {
        createdAtMs: nextCreatedAtMs,
        ...(nextObservedDuringActiveSend
          ? { observedDuringActiveSend: true }
          : {}),
        ...(nextOutcome ? { outcome: nextOutcome } : {}),
        runId: ref.runId,
      });
    }
  }
  if (!changed) return existing;
  return Array.from(byId.values()).sort(compareObservedRunRefs);
}

function markObservedDuringActiveSend(
  refs: readonly LocalQueueObservedRunRef[],
  excludeSucceededIds?: ReadonlySet<string>,
): readonly LocalQueueObservedRunRef[] {
  if (refs.length === 0) return refs;
  return refs.map((ref) => {
    if (ref.outcome === "succeeded" && excludeSucceededIds?.has(ref.runId)) {
      return ref.observedDuringActiveSend === false
        ? ref
        : { ...ref, observedDuringActiveSend: false };
    }
    return ref.observedDuringActiveSend === true
      ? ref
      : { ...ref, observedDuringActiveSend: true };
  });
}

/**
 * R13 P1-1 global provenance invariant: identifies runs that were ALREADY
 * observed in terminal `succeeded` state during a pause/pre-retry window
 * (`observedDuringActiveSend !== true`) and were NEVER observed during Attempt 1's
 * active send window (or freshly reaching `succeeded` in an active retry window).
 * Such pause-only terminal runs MUST NEVER be promoted to
 * `observedDuringActiveSend: true` even if they reappear in `attempt.observedRuns`
 * after an empty snapshot (`double-gap`) or remain visible in live `runStatuses`
 * at commit time (`still-visible`).
 */
function collectPauseOnlyTerminalSucceededIds(
  attempt: LocalQueueDispatchAttemptRecord | undefined,
): ReadonlySet<string> {
  const pauseOnlyIds = new Set<string>();
  if (!attempt) return pauseOnlyIds;

  const activeVerifiedIds = new Set<string>();
  const prior = attempt.priorAttempt;
  if (prior) {
    for (const ref of prior.observedRuns) {
      activeVerifiedIds.add(ref.runId);
    }
    for (const ref of prior.seenPostBaselineRuns) {
      if (
        ref.outcome === "succeeded" &&
        ref.observedDuringActiveSend === true
      ) {
        activeVerifiedIds.add(ref.runId);
      }
    }
    for (const ref of prior.seenPostBaselineRuns) {
      if (
        ref.outcome === "succeeded" &&
        ref.observedDuringActiveSend !== true &&
        !activeVerifiedIds.has(ref.runId)
      ) {
        pauseOnlyIds.add(ref.runId);
      }
    }
    for (const ref of attempt.baselineRuns) {
      if (
        ref.outcome === "succeeded" &&
        ref.observedDuringActiveSend !== true &&
        !activeVerifiedIds.has(ref.runId)
      ) {
        pauseOnlyIds.add(ref.runId);
      }
    }
  } else {
    for (const ref of attempt.observedRuns) {
      activeVerifiedIds.add(ref.runId);
    }
  }

  for (const ref of attempt.pauseObservedRuns) {
    if (
      ref.outcome === "succeeded" &&
      ref.observedDuringActiveSend !== true &&
      !activeVerifiedIds.has(ref.runId)
    ) {
      pauseOnlyIds.add(ref.runId);
    }
  }

  return pauseOnlyIds;
}

function collectActiveWindowObservedRefs(
  attempt: LocalQueueDispatchAttemptRecord,
  visibleRunRefs: readonly LocalQueueObservedRunRef[],
): readonly LocalQueueObservedRunRef[] {
  const baselineSet = new Set(attempt.baselineRunIds);
  const pauseOnlyIds = collectPauseOnlyTerminalSucceededIds(attempt);
  return visibleRunRefs.filter(
    (ref) =>
      !baselineSet.has(ref.runId) &&
      !(
        pauseOnlyIds.has(ref.runId) &&
        (ref.outcome === "succeeded" || ref.outcome === "working")
      ),
  );
}

/**
 * R11 P2 + R12 P1-1 + R13 P1-1 + R14 P1: updates replay candidates
 * (`runId ∉ preFirstBaseline`) during an active retry window, stamping
 * `observedDuringActiveSend: true` ONLY when a run is NOT already proven
 * pause-only terminal `succeeded` before this active window (and never
 * letting a stale `working` revision clear that pause-only provenance).
 */
function collectActiveWindowReplayRefs(
  attempt: LocalQueueDispatchAttemptRecord,
  visibleRunRefs: readonly LocalQueueObservedRunRef[],
): readonly LocalQueueObservedRunRef[] {
  const prior = attempt.priorAttempt;
  if (!prior) return [];
  const preFirstSet = new Set(prior.baselineRunIds);
  const pauseOnlyIds = collectPauseOnlyTerminalSucceededIds(attempt);
  const results: LocalQueueObservedRunRef[] = [];
  for (const ref of visibleRunRefs) {
    if (preFirstSet.has(ref.runId)) continue;
    const isPauseOnlyTerminalSucceeded =
      pauseOnlyIds.has(ref.runId) &&
      (ref.outcome === "succeeded" || ref.outcome === "working");
    results.push(
      isPauseOnlyTerminalSucceeded
        ? { ...ref, observedDuringActiveSend: false }
        : { ...ref, observedDuringActiveSend: true },
    );
  }
  return results;
}

function isSameTrackedTurn(
  live: TrackedDispatchedTurn | null,
  expected: TrackedDispatchedTurn,
): boolean {
  if (!live || live.kind !== expected.kind) return false;
  if (expected.kind === "existing_active_run") {
    return (
      live.kind === "existing_active_run" &&
      live.targetRunId === expected.targetRunId
    );
  }
  return (
    live.kind === "dispatched_item" &&
    live.committedMessageId === expected.committedMessageId &&
    live.dispatchedAtMs === expected.dispatchedAtMs &&
    live.observedNewRunId === expected.observedNewRunId &&
    live.serverCausalFloorMs === expected.serverCausalFloorMs &&
    Boolean(live.unverifiedPauseCompletion) ===
      Boolean(expected.unverifiedPauseCompletion)
  );
}

function findEarlierCausalRun(input: {
  readonly agentId: string | undefined;
  readonly baselineRunIds: readonly string[];
  readonly excludeRunId: string | null;
  readonly roomId: string | undefined;
  readonly runStatuses: readonly TeamHubRunStatus[];
  readonly serverCausalFloorMs: number | null | undefined;
  readonly upperBoundCreatedAtMs: number | null | undefined;
}): { readonly createdAtMs: number; readonly run: TeamHubRunStatus } | null {
  const {
    agentId,
    baselineRunIds,
    excludeRunId,
    roomId,
    runStatuses,
    serverCausalFloorMs,
    upperBoundCreatedAtMs,
  } = input;
  if (serverCausalFloorMs == null) return null;
  const baselineSet = new Set(baselineRunIds);
  const upperBoundMs =
    upperBoundCreatedAtMs != null && Number.isFinite(upperBoundCreatedAtMs)
      ? upperBoundCreatedAtMs
      : null;
  const byRunId = new Map<
    string,
    { readonly createdAtMs: number; readonly run: TeamHubRunStatus }
  >();
  for (const candidate of runStatuses) {
    if (!candidate || !isForegroundRun(candidate, roomId)) continue;
    if (agentId && candidate.agent.id !== agentId) continue;
    if (excludeRunId && candidate.run_id === excludeRunId) continue;
    if (baselineSet.has(candidate.run_id)) continue;
    const createdAtMs = Date.parse(candidate.created_at);
    if (!Number.isFinite(createdAtMs) || createdAtMs < serverCausalFloorMs) {
      continue;
    }
    if (upperBoundMs !== null && createdAtMs >= upperBoundMs) {
      continue;
    }
    byRunId.set(candidate.run_id, { createdAtMs, run: candidate });
  }
  let earliest: {
    readonly createdAtMs: number;
    readonly run: TeamHubRunStatus;
  } | null = null;
  for (const entry of byRunId.values()) {
    if (
      !earliest ||
      entry.createdAtMs < earliest.createdAtMs ||
      (entry.createdAtMs === earliest.createdAtMs &&
        entry.run.run_id < earliest.run.run_id)
    ) {
      earliest = entry;
    }
  }
  return earliest;
}

function evaluateCompletionCausalGuard(input: {
  readonly agentId: string | undefined;
  readonly eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly guard: LocalQueueCompletionCausalGuard | null;
  readonly roomId: string | undefined;
  readonly runStatuses: readonly TeamHubRunStatus[];
}):
  | { readonly kind: "clear" }
  | {
      readonly createdAtMs: number;
      readonly kind:
        | "earlier_failed"
        | "earlier_canceled"
        | "earlier_working"
        | "earlier_succeeded";
      readonly runId: string;
    } {
  const { agentId, eventsByRunStatusId, guard, roomId, runStatuses } = input;
  if (!guard) return { kind: "clear" };
  const earlier = findEarlierCausalRun({
    agentId,
    baselineRunIds: guard.baselineRunIds,
    excludeRunId: guard.observedNewRunId,
    roomId,
    runStatuses,
    serverCausalFloorMs: guard.serverCausalFloorMs,
    upperBoundCreatedAtMs: guard.observedNewRunCreatedAtMs,
  });
  if (!earlier) return { kind: "clear" };
  const state = resolveQueueBlockingRunState({
    agentId,
    eventsByRunStatusId,
    roomId,
    runStatuses: [earlier.run],
  });
  if (state.kind === "failed_or_unconfirmed") {
    return {
      createdAtMs: earlier.createdAtMs,
      kind: "earlier_failed",
      runId: earlier.run.run_id,
    };
  }
  if (state.kind === "user_canceled") {
    return {
      createdAtMs: earlier.createdAtMs,
      kind: "earlier_canceled",
      runId: earlier.run.run_id,
    };
  }
  if (state.kind === "working") {
    return {
      createdAtMs: earlier.createdAtMs,
      kind: "earlier_working",
      runId: earlier.run.run_id,
    };
  }
  if (state.kind === "succeeded") {
    return {
      createdAtMs: earlier.createdAtMs,
      kind: "earlier_succeeded",
      runId: earlier.run.run_id,
    };
  }
  return { kind: "clear" };
}

function collectForegroundRunRefs(
  runStatuses: readonly TeamHubRunStatus[],
  agentId: string | undefined,
  roomId: string | undefined,
  eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >,
): readonly LocalQueueObservedRunRef[] {
  const byId = new Map<string, LocalQueueObservedRunRef>();
  for (const run of runStatuses) {
    if (!run || !isForegroundRun(run, roomId)) continue;
    if (agentId && run.agent.id !== agentId) continue;
    const createdAtMs = Date.parse(run.created_at);
    const outcome = classifyObservedRunOutcome(
      run,
      agentId,
      roomId,
      eventsByRunStatusId,
    );
    byId.set(run.run_id, {
      createdAtMs: Number.isFinite(createdAtMs) ? createdAtMs : Number.NaN,
      outcome,
      runId: run.run_id,
    });
  }
  return Array.from(byId.values()).sort(compareObservedRunRefs);
}

/**
 * Fallback baseline for key-only outbox receipts that arrive without a prior
 * recorded attempt or server `created_at`: excludes ONLY already-terminal runs
 * so an active run for A whose SSE arrived before the receipt is NEVER excluded
 * as a pre-A baseline.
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
      // Preserve Attempt 1's earliest pre-first-attempt baseline across
      // chained retries while accumulating all non-baseline runs observed
      // during earlier send windows, uncertain pause windows, or retry baselines.
      const preFirstSet = new Set(existing.priorAttempt.baselineRunIds);
      const existingPauseOnlyIds =
        collectPauseOnlyTerminalSucceededIds(existing);
      const mergedObserved = mergeObservedRunRefs(
        existing.priorAttempt.observedRuns,
        existing.observedRuns.filter(
          (run) =>
            !preFirstSet.has(run.runId) &&
            !(
              run.outcome === "succeeded" && existingPauseOnlyIds.has(run.runId)
            ),
        ),
      );
      const mergedPostBaseline = mergeObservedRunRefs(
        mergeObservedRunRefs(
          existing.baselineRuns.filter((run) => !preFirstSet.has(run.runId)),
          existing.priorAttempt.seenPostBaselineRuns,
        ),
        existing.pauseObservedRuns.filter((run) => !preFirstSet.has(run.runId)),
      );
      const earliestPrior = mergedObserved[0] ?? null;
      priorAttempt = {
        attemptStartedAtMs: existing.priorAttempt.attemptStartedAtMs,
        baselineRunIds: existing.priorAttempt.baselineRunIds,
        observedNewRunCreatedAtMs: earliestPrior
          ? earliestPrior.createdAtMs
          : existing.priorAttempt.observedNewRunCreatedAtMs,
        observedNewRunId: earliestPrior
          ? earliestPrior.runId
          : existing.priorAttempt.observedNewRunId,
        observedRuns: mergedObserved,
        seenPostBaselineRuns: mergedPostBaseline,
      };
    } else {
      // Unconditionally preserve Attempt 1's pre-first-attempt baseline and
      // any runs passively observed during its uncertain pause window even
      // when `existing.observedRuns` is empty or an empty snapshot began right
      // before the visibility retry started.
      const preFirstSet = new Set(existing.baselineRunIds);
      const earliestExisting = existing.observedRuns[0] ?? null;
      priorAttempt = {
        attemptStartedAtMs: existing.attemptStartedAtMs,
        baselineRunIds: existing.baselineRunIds,
        observedNewRunCreatedAtMs: earliestExisting
          ? earliestExisting.createdAtMs
          : existing.observedNewRunCreatedAtMs,
        observedNewRunId: earliestExisting
          ? earliestExisting.runId
          : existing.observedNewRunId,
        observedRuns: existing.observedRuns,
        seenPostBaselineRuns: existing.pauseObservedRuns.filter(
          (run) => !preFirstSet.has(run.runId),
        ),
      };
    }
  }
  return {
    attemptStartedAtMs: nowMs,
    baselineRunIds: visibleRuns.map((run) => run.runId),
    baselineRuns: visibleRuns,
    observedNewRunCreatedAtMs: null,
    observedNewRunId: null,
    observedRuns: [],
    observingActiveSend: true,
    pauseObservedRuns: [],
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
        observedRuns: existing.priorAttempt.observedRuns,
        observingActiveSend: false,
        pauseObservedRuns: existing.priorAttempt.seenPostBaselineRuns,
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

function selectEarliestCausalCandidate(
  candidates: readonly LocalQueueObservedRunRef[],
  excludeRunIds: ReadonlySet<string>,
  minCreatedAtMs: number,
): LocalQueueObservedRunRef | null {
  let earliest: LocalQueueObservedRunRef | null = null;
  for (const candidate of candidates) {
    if (excludeRunIds.has(candidate.runId)) continue;
    if (
      !isRunCausallyValidForServerMessage(candidate.createdAtMs, minCreatedAtMs)
    ) {
      continue;
    }
    if (!earliest || compareObservedRunRefs(candidate, earliest) < 0) {
      earliest = candidate;
    }
  }
  return earliest;
}

interface ResolvedCommittedAttemptTracker {
  readonly alreadySucceeded: boolean;
  readonly completionGuard: LocalQueueCompletionCausalGuard | null;
  readonly pauseReason: LocalQueuePauseReason | null;
  readonly trackedTurn: TrackedDispatchedTurn | null;
}

function finalizeCommittedTracker(input: {
  readonly baselineRunIds: readonly string[];
  readonly chosenCandidate: LocalQueueObservedRunRef | null;
  readonly committedMessageId: string | null;
  readonly dispatchedAtMs: number;
  readonly pauseOnlyTerminalSucceededIds: ReadonlySet<string>;
  readonly serverCausalFloorMs: number | null;
}): ResolvedCommittedAttemptTracker {
  const {
    baselineRunIds,
    chosenCandidate,
    committedMessageId,
    dispatchedAtMs,
    pauseOnlyTerminalSucceededIds,
    serverCausalFloorMs,
  } = input;

  if (
    chosenCandidate &&
    (chosenCandidate.outcome === "failed_or_unconfirmed" ||
      chosenCandidate.outcome === "user_canceled")
  ) {
    // Earliest causal run for this committed message is ALREADY terminal failed
    // or canceled: pause remaining queued items immediately and clear the
    // tracker so a later active or completed unrelated run U can never release B.
    return {
      alreadySucceeded: false,
      completionGuard: null,
      pauseReason: "reply_failed",
      trackedTurn: null,
    };
  }

  if (
    chosenCandidate &&
    chosenCandidate.outcome === "succeeded" &&
    chosenCandidate.observedDuringActiveSend === true
  ) {
    // Exact earliest causal run was positively observed reaching
    // `completed + replied` during an active send window or live commit (never
    // solely passively during pause or pre-retry terminal baseline): release
    // `trackedTurn` while installing the orthogonal `pendingCompletionCausalGuard`
    // until next item B actually dispatches or the queue empties.
    return {
      alreadySucceeded: true,
      completionGuard:
        serverCausalFloorMs !== null
          ? {
              baselineRunIds,
              observedNewRunCreatedAtMs: Number.isFinite(
                chosenCandidate.createdAtMs,
              )
                ? chosenCandidate.createdAtMs
                : null,
              observedNewRunId: chosenCandidate.runId,
              serverCausalFloorMs,
            }
          : null,
      pauseReason: null,
      trackedTurn: null,
    };
  }

  // R14 P2: mark `unverifiedPauseCompletion` ONLY for runs proven pause-only
  // terminal `succeeded` (`pauseOnlyTerminalSucceededIds`) — NEVER for runs
  // already observed in Attempt 1's active send window (`prior.observedRuns`)
  // that later completed during pause and briefly disappeared across a gap.
  const isUnverifiedPauseCompletion = Boolean(
    chosenCandidate &&
    chosenCandidate.outcome === "succeeded" &&
    chosenCandidate.observedDuringActiveSend !== true &&
    pauseOnlyTerminalSucceededIds.has(chosenCandidate.runId),
  );

  return {
    alreadySucceeded: false,
    completionGuard: null,
    pauseReason: null,
    trackedTurn: {
      baselineRunIds,
      committedMessageId,
      dispatchedAtMs,
      kind: "dispatched_item",
      observedNewRunCreatedAtMs:
        chosenCandidate && Number.isFinite(chosenCandidate.createdAtMs)
          ? chosenCandidate.createdAtMs
          : null,
      observedNewRunId: chosenCandidate ? chosenCandidate.runId : null,
      serverCausalFloorMs,
      ...(isUnverifiedPauseCompletion
        ? { unverifiedPauseCompletion: true }
        : {}),
    },
  };
}

/**
 * Resolves the authoritative post-commit run tracker using pure TeamHub
 * server-vs-server causality whenever `committedCreatedAt` is present (never
 * comparing server `message.created_at` against browser `Date.now()`):
 *
 * 1. Strict 0ms server causal floor (`run.created_at >= message.created_at`):
 *    TeamHub inserts the message before creating any run, so even an 80ms
 *    earlier unrelated run U cannot prove replay or be attributed to A.
 * 2. Full-state (active + terminal) earliest-candidate selection: merges saved
 *    replay candidates, `attempt.observedRuns` (collected without browser-clock
 *    filtering), and live `runStatuses` (latest state per `runId` wins), then
 *    picks the earliest causal candidate by `createdAtMs` so an earlier failed
 *    A is never skipped for a later active U, and a saved replay candidate A
 *    is never displaced by a later live completed U during a transient gap.
 */
function resolveCommittedAttemptTracker(input: {
  readonly committedCreatedAt?: string;
  readonly committedMessageId: string | null;
  readonly directAgentId: string | undefined;
  readonly effectiveRoomId: string | undefined;
  readonly eventsByRunStatusId?: Readonly<
    Record<string, readonly TeamHubRuntimePresentationEventRecord[]>
  >;
  readonly liveRunStatuses: readonly TeamHubRunStatus[];
  readonly savedAttempt: LocalQueueDispatchAttemptRecord | undefined;
}): ResolvedCommittedAttemptTracker {
  const {
    committedCreatedAt,
    committedMessageId,
    directAgentId,
    effectiveRoomId,
    eventsByRunStatusId,
    liveRunStatuses,
    savedAttempt,
  } = input;
  const committedCreatedMs =
    typeof committedCreatedAt === "string"
      ? Date.parse(committedCreatedAt)
      : Number.NaN;
  const hasServerCreatedAt = Number.isFinite(committedCreatedMs);
  const serverCausalFloorMs = hasServerCreatedAt ? committedCreatedMs : null;
  const pauseOnlyTerminalSucceededIds =
    collectPauseOnlyTerminalSucceededIds(savedAttempt);
  const liveRunRefs = markObservedDuringActiveSend(
    collectForegroundRunRefs(
      liveRunStatuses,
      directAgentId,
      effectiveRoomId,
      eventsByRunStatusId,
    ),
    pauseOnlyTerminalSucceededIds,
  );
  const prior = savedAttempt?.priorAttempt ?? null;

  if (serverCausalFloorMs !== null) {
    if (savedAttempt && prior) {
      const preFirstSet = new Set(prior.baselineRunIds);
      // Chronological merge: Attempt 1 active window -> retry baseline snapshot ->
      // seenPostBaselineRuns (includes pause-period runs AND R11 P2 active-window
      // updates to retry-baseline replay candidates).
      const preRetrySavedCandidates = mergeObservedRunRefs(
        mergeObservedRunRefs(
          markObservedDuringActiveSend(
            prior.observedRuns,
            pauseOnlyTerminalSucceededIds,
          ),
          savedAttempt.baselineRuns,
        ),
        prior.seenPostBaselineRuns,
      );
      const earliestPreRetryReplayCandidate = selectEarliestCausalCandidate(
        preRetrySavedCandidates,
        preFirstSet,
        serverCausalFloorMs,
      );
      if (earliestPreRetryReplayCandidate !== null) {
        const mergedReplayUnion = mergeObservedRunRefs(
          mergeObservedRunRefs(
            mergeObservedRunRefs(
              preRetrySavedCandidates,
              markObservedDuringActiveSend(
                savedAttempt.observedRuns,
                pauseOnlyTerminalSucceededIds,
              ),
            ),
            savedAttempt.pauseObservedRuns,
          ),
          liveRunRefs,
        );
        const chosenCandidate = selectEarliestCausalCandidate(
          mergedReplayUnion,
          preFirstSet,
          serverCausalFloorMs,
        );
        return finalizeCommittedTracker({
          baselineRunIds: prior.baselineRunIds,
          chosenCandidate,
          committedMessageId,
          dispatchedAtMs: committedCreatedMs,
          pauseOnlyTerminalSucceededIds,
          serverCausalFloorMs,
        });
      }
    }

    const isActiveOrObservedAttempt = Boolean(
      savedAttempt &&
      (savedAttempt.observingActiveSend ||
        savedAttempt.observedRuns.length > 0),
    );
    const baselineRunIds =
      isActiveOrObservedAttempt && savedAttempt
        ? savedAttempt.baselineRunIds
        : Array.from(
            new Set([
              ...(savedAttempt?.baselineRunIds ?? []),
              ...liveRunRefs
                .filter(
                  (ref) =>
                    ref.outcome !== "working" &&
                    !isRunCausallyValidForServerMessage(
                      ref.createdAtMs,
                      serverCausalFloorMs,
                    ),
                )
                .map((ref) => ref.runId),
            ]),
          );
    const baselineSet = new Set(baselineRunIds);
    const mergedUnion = mergeObservedRunRefs(
      mergeObservedRunRefs(
        markObservedDuringActiveSend(
          savedAttempt?.observedRuns ?? [],
          pauseOnlyTerminalSucceededIds,
        ),
        savedAttempt?.pauseObservedRuns ?? [],
      ),
      liveRunRefs,
    );
    const chosenCandidate = selectEarliestCausalCandidate(
      mergedUnion,
      baselineSet,
      serverCausalFloorMs,
    );
    return finalizeCommittedTracker({
      baselineRunIds,
      chosenCandidate,
      committedMessageId,
      dispatchedAtMs: committedCreatedMs,
      pauseOnlyTerminalSucceededIds,
      serverCausalFloorMs,
    });
  }

  // Fallback ONLY when server `created_at` is absent (synthetic 1-arg mocks).
  if (
    savedAttempt &&
    prior &&
    prior.observedRuns.length > 0 &&
    savedAttempt.observedRuns.length === 0
  ) {
    const preFirstSet = new Set(prior.baselineRunIds);
    const minCreatedAtMs =
      prior.attemptStartedAtMs - STALE_POST_DISPATCH_RUN_CLOCK_SKEW_MS;
    const mergedUnion = mergeObservedRunRefs(
      markObservedDuringActiveSend(
        prior.observedRuns,
        pauseOnlyTerminalSucceededIds,
      ),
      liveRunRefs,
    );
    const chosenCandidate = selectEarliestCausalCandidate(
      mergedUnion,
      preFirstSet,
      minCreatedAtMs,
    );
    return finalizeCommittedTracker({
      baselineRunIds: prior.baselineRunIds,
      chosenCandidate,
      committedMessageId,
      dispatchedAtMs: prior.attemptStartedAtMs,
      pauseOnlyTerminalSucceededIds,
      serverCausalFloorMs: null,
    });
  }

  const isActiveOrObservedAttempt = Boolean(
    savedAttempt &&
    (savedAttempt.observingActiveSend || savedAttempt.observedRuns.length > 0),
  );
  if (isActiveOrObservedAttempt && savedAttempt) {
    const baselineSet = new Set(savedAttempt.baselineRunIds);
    const minCreatedAtMs =
      savedAttempt.attemptStartedAtMs - STALE_POST_DISPATCH_RUN_CLOCK_SKEW_MS;
    const mergedUnion = mergeObservedRunRefs(
      markObservedDuringActiveSend(
        savedAttempt.observedRuns,
        pauseOnlyTerminalSucceededIds,
      ),
      liveRunRefs,
    );
    const chosenCandidate = selectEarliestCausalCandidate(
      mergedUnion,
      baselineSet,
      minCreatedAtMs,
    );
    return finalizeCommittedTracker({
      baselineRunIds: savedAttempt.baselineRunIds,
      chosenCandidate,
      committedMessageId,
      dispatchedAtMs: savedAttempt.attemptStartedAtMs,
      pauseOnlyTerminalSucceededIds,
      serverCausalFloorMs: null,
    });
  }

  // Delayed key-only receipt without server `created_at` or active observation:
  // exclude currently terminal runs (like pause-period U) and lock earliest live active run.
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
  const baselineSet = new Set(baselineRunIds);
  const earliestLiveActive =
    liveRunRefs.find(
      (ref) => ref.outcome === "working" && !baselineSet.has(ref.runId),
    ) ?? null;
  const dispatchedAtMs =
    earliestLiveActive && Number.isFinite(earliestLiveActive.createdAtMs)
      ? Math.min(Date.now(), earliestLiveActive.createdAtMs)
      : Date.now();
  return finalizeCommittedTracker({
    baselineRunIds,
    chosenCandidate: earliestLiveActive,
    committedMessageId,
    dispatchedAtMs,
    pauseOnlyTerminalSucceededIds,
    serverCausalFloorMs: null,
  });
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
  onVisibilityChange,
  onSendMessage,
  privacy,
  outgoingInFlightKeys,
  roomId,
  roomStatus,
  runStatuses,
  runStatusesSynchronized = true,
  scope,
  sharedUpdateInFlightRef,
  targetIsLocal,
  targetModelIdentity = "",
  threadId = "",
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

  // An explicit identity switch can purge prior state. Passive reads must
  // leave another tab's owner alone.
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
  const [reviewed, setReviewed] = useState<{
    item: LocalQueuedPromptItem;
    roster: string;
  } | null>(null);
  const roster = JSON.stringify(privacy?.audience);
  const needsReview = useCallback(
    (item: LocalQueuedPromptItem) =>
      Boolean(
        privacy?.audience &&
        (privacy.waiting ||
          (item.reviewedRoster !== roster &&
            !(reviewed?.item === item && reviewed.roster === roster))),
      ),
    [privacy, reviewed, roster],
  );

  const [queueError, setQueueError] = useState<{
    readonly failedItemKey?: string;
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
  const liveEventsByRunStatusIdRef = useRef(eventsByRunStatusId);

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
    liveEventsByRunStatusIdRef.current = eventsByRunStatusId;
  }, [
    airgap.enabled,
    eventsByRunStatusId,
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
          liveEventsByRunStatusIdRef.current,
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
      const resolved = resolveCommittedAttemptTracker({
        committedCreatedAt: event.createdAt,
        committedMessageId: event.messageId ?? null,
        directAgentId,
        effectiveRoomId,
        eventsByRunStatusId: liveEventsByRunStatusIdRef.current,
        liveRunStatuses: liveRunStatusesRef.current,
        savedAttempt,
      });
      if (resolved.pauseReason) {
        setLocalQueuePauseReason(
          subscribedScope,
          resolved.pauseReason,
          subscribedAuthEpoch,
        );
      }
      const hasRemainingItems =
        getLocalQueueSnapshot(subscribedScope, subscribedAuthEpoch).items
          .length > 0;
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
          pendingCompletionCausalGuard: hasRemainingItems
            ? resolved.completionGuard
            : null,
          trackedDispatchedTurn: resolved.trackedTurn,
        }),
        subscribedAuthEpoch,
      );
    });
  }, [directAgentId, effectiveRoomId, scope, scopeKey, t]);

  useEffect(() => {
    onHasItemsChange?.(items.length > 0);
  }, [items.length, onHasItemsChange]);

  const editingItem = runtimeState.editingItemId
    ? (items.find((item) => item.id === runtimeState.editingItemId) ?? null)
    : null;
  const editingItemId = editingItem ? editingItem.id : null;
  const editingSessionId =
    editingItemId && (runtimeState.editingSessionId ?? editingItemId);
  const editingOriginalBody = editingItem ? editingItem.body : "";
  const editingDraft = editingItemId ? runtimeState.editingDraft : "";
  const isEditing = editingItemId !== null;
  const dispatchingItemId = runtimeState.inFlightItemId;
  const trackedTurn = runtimeState.trackedDispatchedTurn;
  const pendingCompletionCausalGuard =
    runtimeState.pendingCompletionCausalGuard;

  const editRecoveryScope = useMemo<EditRecoveryScope>(
    () => ({
      accountId: scope.accountId,
      roomId: effectiveRoomId,
      tenantId: scope.tenantId,
      threadId: threadId.trim(),
    }),
    [effectiveRoomId, scope.accountId, scope.tenantId, threadId],
  );
  const queueScopeByRecoveryKeyRef = useRef(new Map<string, LocalQueueScope>());
  useLayoutEffect(() => {
    queueScopeByRecoveryKeyRef.current.set(
      editRecoveryScopeKey(editRecoveryScope),
      scope,
    );
  }, [editRecoveryScope, scope]);

  const exitEditingRuntime = useCallback(() => {
    updateLocalQueueRuntimeState(scope, (current) =>
      current.editingItemId === null &&
      current.editingDraft === "" &&
      current.editingSessionId === undefined
        ? current
        : {
            ...current,
            editingDraft: "",
            editingItemId: null,
            editingSessionId: undefined,
          },
    );
  }, [scope]);

  const exitOriginScopeEditingRuntime = useCallback(
    (originScope: EditRecoveryScope) => {
      const originQueueScope = queueScopeByRecoveryKeyRef.current.get(
        editRecoveryScopeKey(originScope),
      );
      if (!originQueueScope) return;
      updateLocalQueueRuntimeState(originQueueScope, (current) =>
        current.editingItemId === null &&
        current.editingDraft === "" &&
        current.editingSessionId === undefined
          ? current
          : {
              ...current,
              editingDraft: "",
              editingItemId: null,
              editingSessionId: undefined,
            },
      );
    },
    [],
  );

  const { markIntentionalExit } = useEditTargetLossGuard({
    canCompose,
    editedText: editingDraft,
    isEditing,
    onExitOriginScope: exitOriginScopeEditingRuntime,
    onForceExitEdit: exitEditingRuntime,
    originalText: editingOriginalBody,
    scope: editRecoveryScope,
    targetAvailable: editingItem !== null,
    targetId: editingSessionId,
    targetKind: "queued_message",
  });

  useEffect(() => {
    if (editingSessionId && editTextareaRef.current) {
      const el = editTextareaRef.current;
      el.focus({ preventScroll: true });
      el.setSelectionRange(el.value.length, el.value.length);
    }
  }, [editingSessionId]);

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

  // When we have just dispatched item A (or are holding its orthogonal
  // completion guard), ignore pre-A baseline failures so A is never falsely
  // re-paused by an older pre-dispatch run.
  const isPreDispatchBaselineFailure = Boolean(
    blockingRunState.kind === "failed_or_unconfirmed" &&
    ((trackedTurn?.kind === "dispatched_item" &&
      trackedTurn.baselineRunIds.includes(blockingRunState.runId)) ||
      (pendingCompletionCausalGuard !== null &&
        pendingCompletionCausalGuard.baselineRunIds.includes(
          blockingRunState.runId,
        ))),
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
        expectedMembership: composition.expectedMembership,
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
          pendingCompletionCausalGuard: null,
          trackedDispatchedTurn: null,
        }));
      } else if (runtimeState.pendingCompletionCausalGuard !== null) {
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          pendingCompletionCausalGuard: null,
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
      const shouldClearTurn = shouldClearTrackedTurnOnFailure(
        runtimeState.trackedDispatchedTurn,
        blockingRunState.runId,
      );
      if (shouldClearTurn || runtimeState.pendingCompletionCausalGuard) {
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          pendingCompletionCausalGuard: null,
          trackedDispatchedTurn: shouldClearTrackedTurnOnFailure(
            current.trackedDispatchedTurn,
            blockingRunState.runId,
          )
            ? null
            : current.trackedDispatchedTurn,
        }));
      }
    }
  }, [
    blockingRunState,
    hasUnacknowledgedFailure,
    items.length,
    pauseReason,
    runtimeState.acknowledgedRunKey,
    runtimeState.pendingCompletionCausalGuard,
    runtimeState.trackedDispatchedTurn,
    scope,
  ]);

  // Pre-receipt observation (R9 Rules 2 & 3 + R10 P1-1):
  // - While `observingActiveSend === true`, collect EVERY non-baseline
  //   foreground run (active + terminal) into `attempt.observedRuns` with ZERO
  //   browser-clock filtering, continuously updating each `runId`'s outcome.
  // - While `observingActiveSend === false` (uncertain pause window), passively
  //   record non-preFirst-baseline runs into `attempt.pauseObservedRuns`
  //   WITHOUT touching `observedRuns` or `observedNewRunId`, consumed ONLY when
  //   a commit receipt carries an authoritative server `created_at`.
  useEffect(() => {
    const attempts = runtimeState.dispatchAttemptsByKey;
    const pendingKeys = Object.keys(attempts);
    if (pendingKeys.length === 0 || runStatuses.length === 0) return;

    const visibleRunRefs = collectForegroundRunRefs(
      runStatuses,
      directAgentId,
      effectiveRoomId,
      eventsByRunStatusId,
    );
    if (visibleRunRefs.length === 0) return;

    let hasUpdates = false;
    for (const key of pendingKeys) {
      const attempt = attempts[key];
      if (!attempt) continue;
      if (attempt.observingActiveSend) {
        const activeObservedRefs = collectActiveWindowObservedRefs(
          attempt,
          visibleRunRefs,
        );
        if (
          activeObservedRefs.length > 0 &&
          mergeObservedRunRefs(attempt.observedRuns, activeObservedRefs) !==
            attempt.observedRuns
        ) {
          hasUpdates = true;
          break;
        }
        // R11 P2 + R12 P1-1 + R13 P1-1: when retrying an uncertain prior
        // attempt, keep non-preFirst replay candidates updated while NEVER
        // promoting a run that was ALREADY terminal `succeeded` before this
        // retry started.
        if (attempt.priorAttempt) {
          const replayRefs = collectActiveWindowReplayRefs(
            attempt,
            visibleRunRefs,
          );
          if (
            replayRefs.length > 0 &&
            mergeObservedRunRefs(
              attempt.priorAttempt.seenPostBaselineRuns,
              replayRefs,
            ) !== attempt.priorAttempt.seenPostBaselineRuns
          ) {
            hasUpdates = true;
            break;
          }
        }
      } else {
        const preFirstBaselineSet = new Set(
          attempt.priorAttempt?.baselineRunIds ?? attempt.baselineRunIds,
        );
        const nonPreFirstRefs = visibleRunRefs.filter(
          (ref) => !preFirstBaselineSet.has(ref.runId),
        );
        if (nonPreFirstRefs.length === 0) continue;
        if (
          mergeObservedRunRefs(attempt.pauseObservedRuns, nonPreFirstRefs) !==
          attempt.pauseObservedRuns
        ) {
          hasUpdates = true;
          break;
        }
      }
    }

    if (hasUpdates) {
      updateLocalQueueRuntimeState(
        scope,
        (current) => {
          let merged: Record<string, LocalQueueDispatchAttemptRecord> | null =
            null;
          for (const [k, existing] of Object.entries(
            current.dispatchAttemptsByKey,
          )) {
            if (existing.observingActiveSend) {
              const activeObservedRefs = collectActiveWindowObservedRefs(
                existing,
                visibleRunRefs,
              );
              const nextObserved = mergeObservedRunRefs(
                existing.observedRuns,
                activeObservedRefs,
              );
              let nextPriorAttempt = existing.priorAttempt;
              if (existing.priorAttempt) {
                const replayRefs = collectActiveWindowReplayRefs(
                  existing,
                  visibleRunRefs,
                );
                if (replayRefs.length > 0) {
                  const nextSeenPostBaseline = mergeObservedRunRefs(
                    existing.priorAttempt.seenPostBaselineRuns,
                    replayRefs,
                  );
                  if (
                    nextSeenPostBaseline !==
                    existing.priorAttempt.seenPostBaselineRuns
                  ) {
                    nextPriorAttempt = {
                      ...existing.priorAttempt,
                      seenPostBaselineRuns: nextSeenPostBaseline,
                    };
                  }
                }
              }
              if (
                nextObserved === existing.observedRuns &&
                nextPriorAttempt === existing.priorAttempt
              ) {
                continue;
              }
              const earliest = nextObserved[0] ?? null;
              merged ??= { ...current.dispatchAttemptsByKey };
              merged[k] = {
                ...existing,
                observedNewRunCreatedAtMs: earliest
                  ? earliest.createdAtMs
                  : null,
                observedNewRunId: earliest ? earliest.runId : null,
                observedRuns: nextObserved,
                priorAttempt: nextPriorAttempt,
              };
            } else {
              const preFirstBaselineSet = new Set(
                existing.priorAttempt?.baselineRunIds ??
                  existing.baselineRunIds,
              );
              const nextPauseObserved = mergeObservedRunRefs(
                existing.pauseObservedRuns,
                visibleRunRefs.filter(
                  (ref) => !preFirstBaselineSet.has(ref.runId),
                ),
              );
              if (nextPauseObserved === existing.pauseObservedRuns) continue;
              merged ??= { ...current.dispatchAttemptsByKey };
              merged[k] = {
                ...existing,
                pauseObservedRuns: nextPauseObserved,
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
    eventsByRunStatusId,
    runStatuses,
    runtimeState.dispatchAttemptsByKey,
    scope,
  ]);

  // Unified synchronous check of the orthogonal `pendingCompletionCausalGuard`
  // (R12 P1-2 + P1-3): runs both reactively on every `runStatuses` frame and
  // synchronously inside auto-dispatch, Resume, and immediate dispatch/Steer.
  const reconcilePendingCompletionGuardNow = useCallback(
    (
      mode: "effect" | "normal" | "resume" | "steer",
    ): "blocked_failed" | "blocked_working" | "clear" => {
      const liveRuntime = getLocalQueueRuntimeState(scope);
      const guard = liveRuntime.pendingCompletionCausalGuard;
      if (!guard) return "clear";
      const liveSnapshot = getLocalQueueSnapshot(scope);
      if (liveSnapshot.items.length === 0) {
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          pendingCompletionCausalGuard: null,
        }));
        return "clear";
      }
      const verdict = evaluateCompletionCausalGuard({
        agentId: directAgentId,
        eventsByRunStatusId: liveEventsByRunStatusIdRef.current,
        guard,
        roomId: effectiveRoomId,
        runStatuses: liveRunStatusesRef.current,
      });
      if (verdict.kind === "clear") return "clear";
      if (verdict.kind === "earlier_failed") {
        setLocalQueuePauseReason(scope, "reply_failed");
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          pendingCompletionCausalGuard: null,
        }));
        return "blocked_failed";
      }
      if (verdict.kind === "earlier_canceled") {
        if (liveSnapshot.pauseReason === null) {
          setLocalQueuePauseReason(scope, "reply_failed");
        }
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          pendingCompletionCausalGuard: null,
        }));
        return "blocked_failed";
      }
      if (verdict.kind === "earlier_working") {
        updateLocalQueueRuntimeState(scope, (current) => ({
          ...current,
          pendingCompletionCausalGuard: null,
          trackedDispatchedTurn: {
            baselineRunIds: guard.baselineRunIds,
            committedMessageId: null,
            dispatchedAtMs: guard.serverCausalFloorMs,
            kind: "dispatched_item",
            observedNewRunCreatedAtMs: verdict.createdAtMs,
            observedNewRunId: verdict.runId,
            serverCausalFloorMs: guard.serverCausalFloorMs,
          },
        }));
        return mode === "steer" ? "clear" : "blocked_working";
      }
      if (verdict.kind === "earlier_succeeded") {
        updateLocalQueueRuntimeState(scope, (current) =>
          current.pendingCompletionCausalGuard
            ? {
                ...current,
                pendingCompletionCausalGuard: {
                  ...current.pendingCompletionCausalGuard,
                  observedNewRunCreatedAtMs: verdict.createdAtMs,
                  observedNewRunId: verdict.runId,
                },
              }
            : current,
        );
      }
      return "clear";
    },
    [directAgentId, effectiveRoomId, scope],
  );

  // Orthogonal completion causal guard scanner (R12 P1-3): runs on every
  // `runStatuses` update independently of `trackedDispatchedTurn` (even while
  // `trackedDispatchedTurn` is `existing_active_run(V)` or `null`).
  useEffect(() => {
    if (!pendingCompletionCausalGuard) return;
    reconcilePendingCompletionGuardNow("effect");
  }, [
    eventsByRunStatusId,
    items.length,
    pendingCompletionCausalGuard,
    reconcilePendingCompletionGuardNow,
    runStatuses,
  ]);

  // Strict positive-allowlist progression for tracked turns:
  // - Never releases on empty/missing run lists (active -> empty -> late aborted stays held).
  // - Never mistakes pre-A replies or acknowledged pre-A failures for A's outcome.
  // - Advances cleanly on terminal-only post-A completed+replied arrivals (no deadlock).
  // - R13 P1-2 CAS guard: synchronously verify live `trackedDispatchedTurn` still
  //   matches this render's `trackedTurn` before and inside every state update so
  //   completing `existing_active_run(V)` NEVER wipes a `dispatched_item(A)` that
  //   `pendingCompletionCausalGuard` just installed in the same React commit.
  useEffect(() => {
    if (!trackedTurn) return;
    if (
      !isSameTrackedTurn(
        getLocalQueueRuntimeState(scope).trackedDispatchedTurn,
        trackedTurn,
      )
    ) {
      return;
    }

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
          updateLocalQueueRuntimeState(scope, (current) =>
            isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
              ? { ...current, trackedDispatchedTurn: null }
              : current,
          );
          return;
        }
        if (targetState.kind === "user_canceled") {
          if (items.length > 0 && pauseReason === null) {
            setLocalQueuePauseReason(scope, "reply_failed");
          }
          updateLocalQueueRuntimeState(scope, (current) =>
            isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
              ? { ...current, trackedDispatchedTurn: null }
              : current,
          );
          return;
        }
        if (targetState.kind === "succeeded") {
          updateLocalQueueRuntimeState(scope, (current) =>
            isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
              ? { ...current, trackedDispatchedTurn: null }
              : current,
          );
        }
        return;
      }

      if (agentWorking || blockingRunState.kind === "working") {
        if (blockingRunState.kind === "working") {
          updateLocalQueueRuntimeState(scope, (current) =>
            isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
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
        updateLocalQueueRuntimeState(scope, (current) =>
          isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
            ? { ...current, trackedDispatchedTurn: null }
            : current,
        );
        return;
      }
      if (blockingRunState.kind === "user_canceled") {
        if (items.length > 0 && pauseReason === null) {
          setLocalQueuePauseReason(scope, "reply_failed");
        }
        updateLocalQueueRuntimeState(scope, (current) =>
          isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
            ? { ...current, trackedDispatchedTurn: null }
            : current,
        );
        return;
      }
      if (blockingRunState.kind === "succeeded") {
        updateLocalQueueRuntimeState(scope, (current) =>
          isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
            ? { ...current, trackedDispatchedTurn: null }
            : current,
        );
      }
      // `blockingRunState.kind === "none"` stays held (never release on empty).
      return;
    }

    // `trackedTurn.kind === "dispatched_item"`:
    // - Once `observedNewRunId` is locked onto A's real run, NEVER fall back
    //   to matching a LATER `run_id` across empty gaps or historical merges!
    // - Before honoring completion of a provisionally locked run U, always scan
    //   for an earlier non-baseline run satisfying `>= serverCausalFloorMs`.
    const baselineSet = new Set(trackedTurn.baselineRunIds);
    let postDispatchRun: TeamHubRunStatus | undefined;
    if (trackedTurn.observedNewRunId) {
      const earliestEarlier = findEarlierCausalRun({
        agentId: directAgentId,
        baselineRunIds: trackedTurn.baselineRunIds,
        excludeRunId: trackedTurn.observedNewRunId,
        roomId: effectiveRoomId,
        runStatuses,
        serverCausalFloorMs: trackedTurn.serverCausalFloorMs,
        upperBoundCreatedAtMs: trackedTurn.observedNewRunCreatedAtMs,
      });
      if (earliestEarlier) {
        const earlierRun = earliestEarlier.run;
        const earlierCreatedAtMs = earliestEarlier.createdAtMs;
        const earlierState = resolveQueueBlockingRunState({
          agentId: directAgentId,
          eventsByRunStatusId,
          roomId: effectiveRoomId,
          runStatuses: [earlierRun],
        });
        if (earlierState.kind === "working") {
          updateLocalQueueRuntimeState(scope, (current) =>
            isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn) &&
            current.trackedDispatchedTurn?.kind === "dispatched_item"
              ? {
                  ...current,
                  trackedDispatchedTurn: {
                    baselineRunIds:
                      current.trackedDispatchedTurn.baselineRunIds,
                    committedMessageId:
                      current.trackedDispatchedTurn.committedMessageId,
                    dispatchedAtMs:
                      current.trackedDispatchedTurn.dispatchedAtMs,
                    kind: "dispatched_item",
                    observedNewRunCreatedAtMs: earlierCreatedAtMs,
                    observedNewRunId: earlierRun.run_id,
                    serverCausalFloorMs:
                      current.trackedDispatchedTurn.serverCausalFloorMs,
                  },
                }
              : current,
          );
          return;
        }
        if (earlierState.kind === "failed_or_unconfirmed") {
          setLocalQueuePauseReason(scope, "reply_failed");
          updateLocalQueueRuntimeState(scope, (current) =>
            isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
              ? {
                  ...current,
                  pendingCompletionCausalGuard: null,
                  trackedDispatchedTurn: null,
                }
              : current,
          );
          return;
        }
        if (earlierState.kind === "user_canceled") {
          if (items.length > 0 && pauseReason === null) {
            setLocalQueuePauseReason(scope, "reply_failed");
          }
          updateLocalQueueRuntimeState(scope, (current) =>
            isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
              ? {
                  ...current,
                  pendingCompletionCausalGuard: null,
                  trackedDispatchedTurn: null,
                }
              : current,
          );
          return;
        }
        if (earlierState.kind === "succeeded") {
          const nextGuard: LocalQueueCompletionCausalGuard | null =
            items.length > 0 && trackedTurn.serverCausalFloorMs != null
              ? {
                  baselineRunIds: trackedTurn.baselineRunIds,
                  observedNewRunCreatedAtMs: earlierCreatedAtMs,
                  observedNewRunId: earlierRun.run_id,
                  serverCausalFloorMs: trackedTurn.serverCausalFloorMs,
                }
              : null;
          updateLocalQueueRuntimeState(scope, (current) =>
            isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
              ? {
                  ...current,
                  pendingCompletionCausalGuard: nextGuard,
                  trackedDispatchedTurn: null,
                }
              : current,
          );
          return;
        }
      }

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
      // Pick the EARLIEST causally valid non-baseline foreground run by
      // `created_at` so a post-commit snapshot containing both failed A and
      // later active U never skips A's failure for U.
      const byRunId = new Map<
        string,
        { readonly createdAtMs: number; readonly run: TeamHubRunStatus }
      >();
      for (const candidate of runStatuses) {
        if (!candidate || !isForegroundRun(candidate, effectiveRoomId))
          continue;
        if (directAgentId && candidate.agent.id !== directAgentId) continue;
        if (baselineSet.has(candidate.run_id)) continue;
        const createdAtMs = Date.parse(candidate.created_at);
        if (!Number.isFinite(createdAtMs) || createdAtMs < minCreatedAtMs) {
          continue;
        }
        byRunId.set(candidate.run_id, { createdAtMs, run: candidate });
      }
      let earliestEntry: {
        readonly createdAtMs: number;
        readonly run: TeamHubRunStatus;
      } | null = null;
      for (const entry of byRunId.values()) {
        if (
          !earliestEntry ||
          entry.createdAtMs < earliestEntry.createdAtMs ||
          (entry.createdAtMs === earliestEntry.createdAtMs &&
            entry.run.run_id < earliestEntry.run.run_id)
        ) {
          earliestEntry = entry;
        }
      }
      postDispatchRun = earliestEntry?.run;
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
      const postRunCreatedAtMs = Date.parse(postDispatchRun.created_at);
      const nextObservedCreatedAtMs = Number.isFinite(postRunCreatedAtMs)
        ? postRunCreatedAtMs
        : null;
      // R14 P1: `unverifiedPauseCompletion` is monotonically sticky on the SAME
      // `observedNewRunId` — a query-key flip or stale lower-revision SSE
      // briefly re-exposing that same run as `active` MUST NOT clear it; only
      // preemption by an earlier causal run (`earlierRun.run_id !== U`) resets it.
      const keepUnverifiedPauseCompletion = Boolean(
        trackedTurn.unverifiedPauseCompletion &&
        trackedTurn.observedNewRunId === postDispatchRun.run_id,
      );
      if (
        trackedTurn.observedNewRunId !== postDispatchRun.run_id ||
        trackedTurn.observedNewRunCreatedAtMs !== nextObservedCreatedAtMs ||
        Boolean(trackedTurn.unverifiedPauseCompletion) !==
          keepUnverifiedPauseCompletion
      ) {
        updateLocalQueueRuntimeState(scope, (current) =>
          isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn) &&
          current.trackedDispatchedTurn?.kind === "dispatched_item"
            ? {
                ...current,
                trackedDispatchedTurn: {
                  baselineRunIds: current.trackedDispatchedTurn.baselineRunIds,
                  committedMessageId:
                    current.trackedDispatchedTurn.committedMessageId,
                  dispatchedAtMs: current.trackedDispatchedTurn.dispatchedAtMs,
                  kind: "dispatched_item",
                  observedNewRunCreatedAtMs: nextObservedCreatedAtMs,
                  observedNewRunId: postDispatchRun.run_id,
                  serverCausalFloorMs:
                    current.trackedDispatchedTurn.serverCausalFloorMs,
                  ...(keepUnverifiedPauseCompletion
                    ? { unverifiedPauseCompletion: true }
                    : {}),
                },
              }
            : current,
        );
      }
      return;
    }

    if (postRunState.kind === "failed_or_unconfirmed") {
      setLocalQueuePauseReason(scope, "reply_failed");
      updateLocalQueueRuntimeState(scope, (current) =>
        isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
          ? { ...current, trackedDispatchedTurn: null }
          : current,
      );
      return;
    }

    if (postRunState.kind === "user_canceled") {
      if (items.length > 0 && pauseReason === null) {
        setLocalQueuePauseReason(scope, "reply_failed");
      }
      updateLocalQueueRuntimeState(scope, (current) =>
        isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
          ? { ...current, trackedDispatchedTurn: null }
          : current,
      );
      return;
    }

    if (postRunState.kind === "succeeded") {
      // R13 P1-1 (`still-visible`): if `observedNewRunId` was only seen already
      // terminal `succeeded` during pause without active-window provenance,
      // NEVER let its still-visible terminal snapshot release B — keep waiting
      // for an earlier causal run (e.g. backfilled failed A).
      if (trackedTurn.unverifiedPauseCompletion) {
        return;
      }
      const postRunCreatedAtMs = Date.parse(postDispatchRun.created_at);
      const nextObservedCreatedAtMs = Number.isFinite(postRunCreatedAtMs)
        ? postRunCreatedAtMs
        : (trackedTurn.observedNewRunCreatedAtMs ?? null);
      const nextGuard: LocalQueueCompletionCausalGuard | null =
        items.length > 0 && trackedTurn.serverCausalFloorMs != null
          ? {
              baselineRunIds: trackedTurn.baselineRunIds,
              observedNewRunCreatedAtMs: nextObservedCreatedAtMs,
              observedNewRunId: postDispatchRun.run_id,
              serverCausalFloorMs: trackedTurn.serverCausalFloorMs,
            }
          : null;
      updateLocalQueueRuntimeState(scope, (current) =>
        isSameTrackedTurn(current.trackedDispatchedTurn, trackedTurn)
          ? {
              ...current,
              pendingCompletionCausalGuard: nextGuard,
              trackedDispatchedTurn: null,
            }
          : current,
      );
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
      if (needsReview(item) || (privacy?.audience && !privacy.ready()))
        return false;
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

      // Synchronous module-store re-read (R12 P1-2 + P1-3): never rely on
      // stale React render closures when another effect in the same commit
      // already paused, started editing, or locked the queue.
      const liveSnapshot = getLocalQueueSnapshot(scope);
      if (
        liveSnapshot.pauseReason !== null ||
        !liveSnapshot.items.includes(item)
      ) {
        return false;
      }

      const existingRuntime = getLocalQueueRuntimeState(scope);
      if (
        existingRuntime.editingItemId !== null ||
        existingRuntime.inFlightItemId !== null
      ) {
        return false;
      }
      if (mode === "normal" && existingRuntime.trackedDispatchedTurn !== null) {
        return false;
      }
      // Avoid firing a duplicate request if this item's persistent idempotency
      // key is already actively sending in the Room message outbox.
      if (liveOutgoingKeysRef.current?.has(item.idempotencyKey)) {
        return false;
      }

      // Synchronous pre-dispatch completion-guard check (R12 P1-2 + P1-3):
      // applies across auto-dispatch, Resume, and immediate Steer.
      const guardVerdict = reconcilePendingCompletionGuardNow(mode);
      if (guardVerdict !== "clear") {
        return false;
      }
      if (getLocalQueueSnapshot(scope) !== liveSnapshot) {
        return false;
      }

      const capturedCompletionGuard =
        mode === "normal"
          ? getLocalQueueRuntimeState(scope).pendingCompletionCausalGuard
          : null;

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
          liveEventsByRunStatusIdRef.current,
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
          pendingCompletionCausalGuard:
            mode === "normal" ? null : current.pendingCompletionCausalGuard,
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
        return isCurrentLocalQueueItem(scope, item);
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
        const resolved =
          mode === "normal"
            ? resolveCommittedAttemptTracker({
                committedCreatedAt: createdAt,
                committedMessageId: messageId,
                directAgentId,
                effectiveRoomId,
                eventsByRunStatusId: liveEventsByRunStatusIdRef.current,
                liveRunStatuses: liveRunStatusesRef.current,
                savedAttempt: liveAttempt,
              })
            : null;
        if (resolved?.pauseReason) {
          setLocalQueuePauseReason(
            scope,
            resolved.pauseReason,
            capturedAuthEpoch,
          );
        }
        const hasRemainingItems =
          getLocalQueueSnapshot(scope, capturedAuthEpoch).items.length > 0;
        updateLocalQueueRuntimeState(
          scope,
          (current) => ({
            ...current,
            dispatchAttemptsByKey: omitDispatchAttemptKey(
              current.dispatchAttemptsByKey,
              capturedIdempotencyKey,
            ),
            pendingCompletionCausalGuard:
              resolved !== null
                ? hasRemainingItems
                  ? resolved.completionGuard
                  : null
                : current.pendingCompletionCausalGuard,
            trackedDispatchedTurn:
              resolved !== null
                ? resolved.trackedTurn
                : current.trackedDispatchedTurn,
          }),
          capturedAuthEpoch,
        );
      };

      let rejectedBeforePost = false;
      const settleUnconfirmed = (outcome: LocalQueueSendResult) => {
        const blocked = outcome === "blocked_high_risk";
        const rejected = rejectedBeforePost || blocked || outcome === false;
        const live = getLocalQueueSnapshot(scope, capturedAuthEpoch);
        const currentItem = live.items.includes(item);
        if (currentItem && live.pauseReason === null) {
          setLocalQueuePauseReason(
            scope,
            blocked ? "high_risk_blocked" : "send_failed",
            capturedAuthEpoch,
          );
        }

        // A rejected first POST never consumed the preceding turn's guard.
        // An uncertain POST still needs its observations for an outbox retry.
        updateLocalQueueRuntimeState(
          scope,
          (current) => {
            const attempts = current.dispatchAttemptsByKey;
            // Observations keep the same baseline array. A retry creates a new one.
            if (
              attempts[capturedIdempotencyKey]?.baselineRunIds !==
              nextAttempt.baselineRunIds
            ) {
              return current;
            }
            return {
              ...current,
              dispatchAttemptsByKey: rejected
                ? restoreOrOmitRejectedAttempt(attempts, capturedIdempotencyKey)
                : stopObservingDispatchAttempt(
                    attempts,
                    capturedIdempotencyKey,
                  ),
              pendingCompletionCausalGuard:
                current.pendingCompletionCausalGuard ??
                (rejected ? capturedCompletionGuard : null),
              trackedDispatchedTurn:
                current.trackedDispatchedTurn ===
                existingRuntime.trackedDispatchedTurn
                  ? null
                  : current.trackedDispatchedTurn,
            };
          },
          capturedAuthEpoch,
        );
        if (
          currentItem &&
          !rejected &&
          (live.pauseReason === null || live.pauseReason === "send_failed") &&
          mountedRef.current &&
          activeScopeKeyRef.current === capturedScopeKey
        ) {
          setQueueError({
            failedItemKey: capturedIdempotencyKey,
            message: t(m.queueSendError),
            scopeKey: capturedScopeKey,
          });
        }
        return false;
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
            validateQueuedSend: () => {
              rejectedBeforePost =
                !isItemVersionStillValid() ||
                Boolean(privacy?.audience && !privacy.ready());
              return !rejectedBeforePost;
            },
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

        if (outcome === "committed" && !confirmedByServer) {
          commitRemovalAndTrack(null);
          return true;
        }
        return confirmedByServer || settleUnconfirmed(outcome);
      } catch {
        if (getLocalQueueAuthEpoch() !== capturedAuthEpoch) return false;
        return confirmedByServer || settleUnconfirmed(undefined);
      } finally {
        dispatchInFlightRef.current = false;
        if (getLocalQueueAuthEpoch() === capturedAuthEpoch) {
          updateLocalQueueRuntimeState(
            scope,
            (current) =>
              current.inFlightItemId === capturedItemId &&
              current.inFlightTrackingKey === capturedIdempotencyKey
                ? {
                    ...current,
                    inFlightItemId: null,
                    inFlightTrackingKey: null,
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
      privacy,
      needsReview,
      reconcilePendingCompletionGuardNow,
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

    // Synchronous live module-store re-read (R12 P1-2): if an earlier effect
    // in this SAME React commit already paused the queue, locked a turn, or
    // started editing, abort immediately instead of trusting stale render state.
    const liveSnapshot = getLocalQueueSnapshot(scope);
    if (liveSnapshot.pauseReason !== null || liveSnapshot.items.length === 0) {
      return;
    }
    const liveRuntime = getLocalQueueRuntimeState(scope);
    if (
      liveRuntime.editingItemId !== null ||
      liveRuntime.inFlightItemId !== null ||
      liveRuntime.trackedDispatchedTurn !== null
    ) {
      return;
    }
    if (reconcilePendingCompletionGuardNow("normal") !== "clear") {
      return;
    }
    const postGuardSnapshot = getLocalQueueSnapshot(scope);
    if (
      postGuardSnapshot.pauseReason !== null ||
      postGuardSnapshot.items.length === 0
    ) {
      return;
    }

    const transportCheck = checkQueueTransportAllowed();
    if (!transportCheck.ok) {
      setLocalQueuePauseReason(scope, "send_failed");
      setQueueError({ message: transportCheck.message, scopeKey });
      return;
    }

    const head = postGuardSnapshot.items[0];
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
    reconcilePendingCompletionGuardNow,
    roomStatus,
    runStatusesSynchronized,
    scope,
    scopeKey,
    sharedUpdateInFlightRef,
    targetIsLocal,
    trackedTurn,
  ]);

  const visibleError =
    queueError?.scopeKey === scopeKey &&
    (!queueError.failedItemKey ||
      items.some((item) => item.idempotencyKey === queueError.failedItemKey))
      ? queueError.message
      : null;

  const hasVisibleContent = items.length > 0 || Boolean(visibleError);
  const hasPrivacyReview = Boolean(
    items[0] && needsReview(items[0]) && !isEditing,
  );
  useEffect(() => {
    onVisibilityChange?.({ hasPrivacyReview, hasVisibleContent });
  }, [hasPrivacyReview, hasVisibleContent, onVisibilityChange]);

  if (!hasVisibleContent) {
    return null;
  }

  const isPaused = pauseReason !== null || hasUnacknowledgedFailure;
  const effectivePauseReason =
    pauseReason ?? (hasUnacknowledgedFailure ? "reply_failed" : null);

  function startEditing(item: LocalQueuedPromptItem) {
    if (!canCompose) return;
    updateLocalQueueRuntimeState(scope, (current) => ({
      ...current,
      editingDraft: item.body,
      editingItemId: item.id,
      editingSessionId: item.id,
    }));
  }

  function cancelEditing() {
    markIntentionalExit();
    updateLocalQueueRuntimeState(scope, (current) => ({
      ...current,
      editingDraft: "",
      editingItemId: null,
      editingSessionId: undefined,
    }));
  }

  function saveEditing() {
    if (!editingItemId || getLocalQueueSnapshot(scope) !== snapshot) return;
    if (!editingDraft.trim()) return;
    const saved = updateLocalQueueItem(scope, editingItemId, editingDraft);
    if (saved.ok) {
      markIntentionalExit();
      setQueueError(null);
      updateLocalQueueRuntimeState(scope, (current) => ({
        ...current,
        editingDraft: "",
        editingItemId: null,
        editingSessionId: undefined,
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
      getLocalQueueSnapshot(scope) !== snapshot ||
      isEditing ||
      modelSwitchLocked ||
      sharedUpdateInFlightRef?.current ||
      dispatchInFlightRef.current ||
      dispatchingItemId !== null ||
      items.length === 0
    ) {
      return;
    }
    const liveRuntimeBefore = getLocalQueueRuntimeState(scope);
    if (
      liveRuntimeBefore.editingItemId !== null ||
      liveRuntimeBefore.inFlightItemId !== null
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
        : liveRuntimeBefore.acknowledgedRunKey;
    // Synchronous pre-Resume completion-guard check (R12 P1-2 + P1-3):
    // if an earlier causal failure arrived, pause immediately (`reply_failed`)
    // instead of unpausing and sending B; if an earlier run is still working,
    // unpause into armed mode locked onto that run.
    const guardVerdict = reconcilePendingCompletionGuardNow("resume");
    if (guardVerdict === "blocked_failed") {
      return;
    }
    if (guardVerdict === "blocked_working") {
      const unpausedForWorking = setLocalQueuePauseReason(scope, null);
      if (!unpausedForWorking) {
        setQueueError({ message: t(m.queueStorageError), scopeKey });
        return;
      }
      updateLocalQueueRuntimeState(scope, (current) => ({
        ...current,
        acknowledgedRunKey: ackKey,
      }));
      return;
    }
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
      // unpausing, AND keep orthogonal `pendingCompletionCausalGuard` intact
      // even when installing `existing_active_run(V)` while V is working!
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
    const head = getLocalQueueSnapshot(scope).items[0];
    if (head) {
      void dispatchItem(head, "normal");
    }
  }

  function handleClearAll() {
    if (getLocalQueueSnapshot(scope) !== snapshot) return;
    if (dispatchInFlightRef.current || dispatchingItemId !== null) return;
    if (isEditing) markIntentionalExit();
    if (!clearLocalQueueScope(scope)) {
      setQueueError({ message: t(m.queueStorageError), scopeKey });
      return;
    }
    setQueueError(null);
  }

  function handleRemoveItem(itemId: string) {
    if (getLocalQueueSnapshot(scope) !== snapshot) return;
    if (dispatchingItemId === itemId) return;
    if (editingItemId === itemId) markIntentionalExit();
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
      {items[0] && needsReview(items[0]) && !isEditing ? (
        <PrivacyBanner
          name={privacy?.name}
          preview={items[0].body}
          disabled={privacy?.waiting || resumeDisabled}
          onContinue={() => {
            const item = items[0];
            if (
              item &&
              privacy?.ready() &&
              getLocalQueueSnapshot(scope) === snapshot
            )
              setReviewed({ item, roster });
          }}
          onEdit={() => {
            if (items[0]) startEditing(items[0]);
          }}
          onCancel={() => {
            if (items[0]) handleRemoveItem(items[0].id);
          }}
        />
      ) : null}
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
                      disabled={Boolean(dispatchingItemId) || !canCompose}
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
                      key={editingSessionId}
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
                            editingSessionId:
                              current.editingSessionId ?? item.id,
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
                    <span className="shrink-0 font-mono text-[10px] text-app-muted tabular-nums">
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
                          aria-label={
                            compactAriaTarget(preview)
                              ? t(uxa.steerQueuedMessageTarget, {
                                  preview: compactAriaTarget(preview),
                                })
                              : undefined
                          }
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
                        aria-label={
                          compactAriaTarget(preview)
                            ? t(uxa.editQueuedMessageTarget, {
                                preview: compactAriaTarget(preview),
                              })
                            : t(m.queueEditItemAria)
                        }
                        className="size-6 text-app-muted hover:text-app-ink"
                        data-testid={`local-queue-edit-${item.id}`}
                        disabled={isThisDispatching || !canCompose}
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
                        aria-label={
                          compactAriaTarget(preview)
                            ? t(uxa.removeQueuedMessageTarget, {
                                preview: compactAriaTarget(preview),
                              })
                            : t(m.queueRemoveItemAria)
                        }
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
              aria-label={t(uxa.dismissQueueError)}
              className="shrink-0 rounded p-0.5 text-app-muted hover:text-app-ink"
              data-voice-close=""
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
