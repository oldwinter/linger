import type { QueryClient } from "@tanstack/react-query";

import {
  canAdoptRunningJob,
  crewOverviewQueryKey,
  isIncomingOverviewStale,
  isLocalJobId,
  isOlderJobStart,
  isRunningJobStrictlyNewer,
  isTerminalSuggestionStatus,
  markJobSuperseded,
  markTerminalJobConsumed,
  overviewHasCompletedJobSuggestion,
  writeOverviewCacheIfFresh,
  type DiagnosisFreshnessContext,
} from "./crew-diagnosis-freshness";
import {
  normalizeSelectedLifeAreas,
  type CrewActionError,
  type CrewDiagnosisJob,
  type CrewLifeWheelArea,
  type CrewOverview,
  type CrewTemplateLens,
} from "./crew-model";
import {
  classifyCrewDiagnosisJobError,
  type CrewApiAdapter,
} from "./crew-transport";

export type OverviewUpdateSource = "hydrate" | "poll" | "reconcile";

export interface OverviewApplyOutcome {
  readonly accepted: boolean;
  readonly advanced: boolean;
  readonly retryDelayMs: number | undefined;
}

export type SingleFlightOverviewResult =
  | { readonly kind: "aborted"; readonly physicalFlightId?: number }
  | { readonly kind: "busy" }
  | {
      readonly kind: "ok";
      readonly overview: CrewOverview;
      readonly physicalFlightId: number;
    }
  | {
      readonly kind: "error";
      readonly error: unknown;
      readonly physicalFlightId?: number;
    };

export interface DiagnosisCancelOptions {
  readonly accountId: string | undefined;
  readonly adapter: CrewApiAdapter;
  readonly queryClient: QueryClient;
  readonly tenantId: string;
}

export interface PendingCancelIntent {
  readonly baselineJobId: string | null;
  readonly cancelOptions: DiagnosisCancelOptions;
  reconcilingAfterStartError: boolean;
  readonly startAttemptId: number;
  readonly settled: Promise<void>;
  resolveSettled: () => void;
}

export interface PendingStartState {
  readonly attemptId: number;
  readonly baselineJobId: string | null;
  cancelIntent: PendingCancelIntent | null;
  detachedByForeignHydrate: boolean;
  settledFlag: boolean;
  unmountedWhilePending: boolean;
  readonly token: number;
  readonly settled: Promise<void>;
  resolveSettled: () => void;
}

export interface PendingCompletedSyncJob {
  failureSettledTurn: boolean;
  failureTurnSeq: number;
  job: CrewDiagnosisJob;
  readonly jobId: string;
  mountedAttemptInCurrentRound: boolean;
  remountRecoveryEligible: boolean;
  readonly suggestionId: string;
}

export interface DiagnosisScopeStateShape {
  readonly activeFocusAreas: readonly CrewLifeWheelArea[];
  readonly activeLens: CrewTemplateLens;
  readonly cancelling: boolean;
  readonly completedSeq: number;
  readonly completedSuggestionId: string | null;
  readonly dialogOpen: boolean;
  readonly dismissedJobId: string | null;
  readonly error: CrewActionError | null;
  readonly explicitTemplateSelected: boolean;
  readonly job: CrewDiagnosisJob | null;
  readonly minimizedNotice: boolean;
  readonly phase: "idle" | "running" | "ready" | "failed";
  readonly revision: number;
  readonly scopeKey: string;
}

export interface ReconcileScopeRecord extends DiagnosisFreshnessContext {
  state: DiagnosisScopeStateShape;
  runToken: number;
  latestStartAttemptId: number;
  mountEpoch: number;
  consumerMountSettledTurn: boolean;
  consumerMountTurnSeq: number;
  missingJobPolls: number;
  pollingStopped: boolean;
  pendingStart: PendingStartState | null;
  pendingCancelIntent: PendingCancelIntent | null;
  readonly pendingCancelIntentsByAttempt: Map<number, PendingCancelIntent>;
  pendingCompletedSyncJob: PendingCompletedSyncJob | null;
  lastDeliveredSuggestionId: string | null;
  lastChargedSyncFlightId: number | null;
  syncTargetKey: string | null;
  syncAttemptsUsed: number;
  syncNextAllowedAt: number;
  syncRequestSeq: number;
  activeSyncRequestSeq: number | null;
  syncTimer: ReturnType<typeof setTimeout> | null;
  syncTimerTargetKey: string | null;
  readonly cancelledStartAttemptIds: Set<number>;
  unreconciledPendingStart: {
    readonly attempt: PendingStartState;
    readonly attemptId: number;
  } | null;
}

export interface DiagnosisReconcileOps {
  readonly clearNoticeTimer: (rec: ReconcileScopeRecord) => void;
  readonly clearPollTimer: (rec: ReconcileScopeRecord) => void;
  readonly fetchOverviewSingleFlight: (
    rec: ReconcileScopeRecord,
    adapter: CrewApiAdapter,
    tenantId: string,
    expectedToken: number,
    options?: {
      readonly isCancelReconcile?: boolean;
      readonly joinFreshInFlight?: boolean;
      readonly onDispatch?: (physicalFlightId: number) => void;
      readonly shouldContinue?: () => boolean;
      readonly waitForInFlight?: boolean;
    },
  ) => Promise<SingleFlightOverviewResult>;
  readonly hasActiveConsumers: (rec: ReconcileScopeRecord) => boolean;
  readonly invalidateActivePoll: (
    rec: ReconcileScopeRecord,
    options?: { readonly forceCancelReconcile?: boolean },
  ) => void;
  readonly readTrackedSessionJobId: (scopeKey: string) => string | null;
  readonly scheduleNextPoll: (
    scopeKey: string,
    expectedToken: number,
    delayOverrideMs?: number,
  ) => void;
  readonly settleToFailed: (
    rec: ReconcileScopeRecord,
    job: CrewDiagnosisJob | null,
    error: CrewActionError,
  ) => void;
  readonly settleToIdle: (
    rec: ReconcileScopeRecord,
    job: CrewDiagnosisJob | null,
  ) => void;
  readonly shortRetryDelayMs: () => number;
  readonly triggerSyncReconcile: (rec: ReconcileScopeRecord) => void;
  readonly updateRecordState: (
    rec: ReconcileScopeRecord,
    patch: Partial<DiagnosisScopeStateShape>,
  ) => void;
  readonly writeTrackedSessionJobId: (
    scopeKey: string,
    jobId: string | null,
  ) => void;
}

export const MAX_SYNC_ATTEMPTS = 3;
export const SYNC_BACKOFF_BASE_MS = 1_000;
export const MAX_REMOUNT_RECONCILE_ATTEMPTS = MAX_SYNC_ATTEMPTS;
export const REMOUNT_RECONCILE_BACKOFF_MS = SYNC_BACKOFF_BASE_MS;

const MAX_MISSING_JOB_POLLS = 2;

export const SYNC_MISMATCH_ERROR: CrewActionError = {
  code: "CREW_OVERVIEW_SYNC_MISMATCH",
  kind: "network",
  retryable: true,
};

export const CANCEL_UNCONFIRMED_ERROR: CrewActionError = {
  code: "CREW_CANCEL_UNCONFIRMED",
  kind: "network",
  retryable: true,
};

export function unsettledSyncTargetKey(attemptId: number): string {
  return `unsettled:${attemptId}`;
}

export function jobSyncTargetKey(jobId: string): string {
  return `job:${jobId}`;
}

/**
 * Pillar 2 (R7 I3): strict mutual exclusion between periodic polling for
 * genuinely running server jobs (`pollTimer`) and bounded sync reconciliation
 * for unsettled starts / partial completed jobs (`syncTimer`).
 */
export function isPollingEligibleRunningServerJob(
  rec: ReconcileScopeRecord,
): boolean {
  return Boolean(
    rec.state.phase === "running" &&
    rec.state.job !== null &&
    !isLocalJobId(rec.state.job.job_id) &&
    rec.state.job.status === "running" &&
    rec.pendingCompletedSyncJob === null,
  );
}

/**
 * Clears ONLY the pending sync timer handle while strictly preserving
 * `syncNextAllowedAt`, `syncAttemptsUsed`, and `syncTargetKey` across
 * unmount/remount boundaries (Pillar 2 / R7 I2).
 */
export function clearSyncTimer(rec: ReconcileScopeRecord): void {
  if (rec.syncTimer !== null) {
    clearTimeout(rec.syncTimer);
    rec.syncTimer = null;
  }
  rec.syncTimerTargetKey = null;
}

export function clearSyncState(
  rec: ReconcileScopeRecord,
  options?: { readonly resetBackoff?: boolean },
): void {
  clearSyncTimer(rec);
  rec.syncRequestSeq += 1;
  rec.activeSyncRequestSeq = null;
  if (options?.resetBackoff !== false) {
    rec.syncTargetKey = null;
    rec.syncAttemptsUsed = 0;
    rec.syncNextAllowedAt = 0;
    rec.lastChargedSyncFlightId = null;
  }
}

export function beginSyncTarget(
  rec: ReconcileScopeRecord,
  targetKey: string,
): void {
  clearSyncTimer(rec);
  rec.syncRequestSeq += 1;
  rec.activeSyncRequestSeq = null;
  rec.syncTargetKey = targetKey;
  rec.syncAttemptsUsed = 0;
  rec.syncNextAllowedAt = 0;
  rec.lastChargedSyncFlightId = null;
}

export function adoptSyncTargetCarryingBudget(
  rec: ReconcileScopeRecord,
  targetKey: string,
): void {
  clearSyncTimer(rec);
  rec.syncRequestSeq += 1;
  rec.activeSyncRequestSeq = null;
  rec.syncTargetKey = targetKey;
}

function ensureSyncTargetForJob(
  rec: ReconcileScopeRecord,
  targetKey: string,
): void {
  if (rec.syncTargetKey === targetKey) return;
  if (
    rec.syncTargetKey !== null &&
    rec.syncTargetKey.startsWith("unsettled:") &&
    rec.syncAttemptsUsed > 0
  ) {
    adoptSyncTargetCarryingBudget(rec, targetKey);
    return;
  }
  beginSyncTarget(rec, targetKey);
}

/**
 * Charges at most ONE retry attempt per physical HTTP overview GET for the
 * active sync target (Pillar 2 / R7 I2 + I3 + R8 P2-4). Joined callers sharing
 * the same `flightId` are idempotent no-ops on `syncAttemptsUsed` while still
 * stamping the wall-clock backoff deadline (`>= 1000ms`).
 */
export function chargeSyncAttemptOnce(
  rec: ReconcileScopeRecord,
  targetKey: string | null,
  flightId: number | null | undefined,
): number {
  if (
    targetKey !== null &&
    rec.syncTargetKey !== null &&
    rec.syncTargetKey !== targetKey
  ) {
    return stampSyncBackoffFromNow(rec);
  }
  if (flightId != null && rec.lastChargedSyncFlightId === flightId) {
    return stampSyncBackoffFromNow(rec);
  }
  if (flightId != null) {
    rec.lastChargedSyncFlightId = flightId;
  }
  rec.syncAttemptsUsed += 1;
  const backoffMs = SYNC_BACKOFF_BASE_MS * rec.syncAttemptsUsed;
  rec.syncNextAllowedAt = Math.max(
    rec.syncNextAllowedAt,
    Date.now() + backoffMs,
  );
  return backoffMs;
}

export function stampSyncBackoffFromNow(rec: ReconcileScopeRecord): number {
  const attempts = Math.max(1, rec.syncAttemptsUsed);
  const backoffMs = SYNC_BACKOFF_BASE_MS * attempts;
  rec.syncNextAllowedAt = Math.max(
    rec.syncNextAllowedAt,
    Date.now() + backoffMs,
  );
  return backoffMs;
}

export function recordPendingCompletedSyncJob(
  rec: ReconcileScopeRecord,
  job: CrewDiagnosisJob | null | undefined,
  options?: { readonly mountedAttempt?: boolean },
): void {
  if (
    !job ||
    isLocalJobId(job.job_id) ||
    job.status !== "completed" ||
    rec.consumedTerminalJobIds.has(job.job_id) ||
    rec.supersededJobIds.has(job.job_id)
  ) {
    return;
  }
  const suggestionId = job.suggestion_id?.trim();
  if (!suggestionId) return;
  const existing = rec.pendingCompletedSyncJob;
  if (
    existing &&
    existing.jobId === job.job_id &&
    existing.suggestionId === suggestionId
  ) {
    existing.job = job;
    if (options?.mountedAttempt) {
      existing.mountedAttemptInCurrentRound = true;
    }
    return;
  }
  rec.pendingCompletedSyncJob = {
    failureSettledTurn: false,
    failureTurnSeq: 0,
    job,
    jobId: job.job_id,
    mountedAttemptInCurrentRound: Boolean(options?.mountedAttempt),
    remountRecoveryEligible: false,
    suggestionId,
  };
}

/**
 * Transitions an exhausted `pendingCompletedSyncJob` to `failed` while strictly
 * guarding `remountRecoveryEligible` (R9 + R10):
 *  - Marks eligible ONLY when the completed sync cycle ran and exhausted
 *    completely while unmounted (no mounted attempt in this round, no active
 *    consumers at settlement, and not exhausted by a remount/hydrate check).
 *  - Marks `failureSettledTurn = false` for the current synchronous turn so
 *    development `<StrictMode>` mount-effect replay (`retain -> sync failed ->
 *    release -> retain`) cannot treat synchronous cleanup as a genuine unmount.
 *  - Detaches sync request sequence & timer BEFORE `settleToFailed` emits.
 */
export function settlePendingCompletedSyncFailure(
  rec: ReconcileScopeRecord,
  job: CrewDiagnosisJob,
  error: CrewActionError,
  ops: DiagnosisReconcileOps,
  options?: { readonly allowUnmountedExhaustion?: boolean },
): void {
  const pending = rec.pendingCompletedSyncJob;
  if (pending && pending.jobId === job.job_id) {
    pending.remountRecoveryEligible =
      options?.allowUnmountedExhaustion !== false &&
      !pending.mountedAttemptInCurrentRound &&
      !ops.hasActiveConsumers(rec);
    pending.failureTurnSeq += 1;
    const failureSeq = pending.failureTurnSeq;
    pending.failureSettledTurn = false;
    queueMicrotask(() => {
      if (
        rec.pendingCompletedSyncJob === pending &&
        pending.failureTurnSeq === failureSeq &&
        rec.state.phase === "failed"
      ) {
        pending.failureSettledTurn = true;
      }
    });
  }
  clearSyncState(rec, { resetBackoff: false });
  ops.settleToFailed(rec, job, error);
}

/**
 * Detaches active sync flight/timer on full consumer unmount while preserving
 * `syncNextAllowedAt`, `syncAttemptsUsed`, `syncTargetKey`, and
 * `lastChargedSyncFlightId` across remounts (R7 I2 + R8 P2-1 + R9 + R10).
 * Only marks a `pendingCompletedSyncJob` eligible for a fresh post-failure
 * recovery cycle on a genuine release — deferring the grant across the current
 * synchronous turn whenever the scope just mounted or just entered `failed` so
 * React `<StrictMode>` effect replay (`retain -> release -> retain`) never
 * regrants recovery.
 */
export function detachSyncOnConsumerUnmount(
  rec: ReconcileScopeRecord,
  hasActiveConsumers: (target: ReconcileScopeRecord) => boolean,
): void {
  const pending = rec.pendingCompletedSyncJob;
  const wasSettledFailedCompletedSync =
    rec.state.phase === "failed" &&
    pending !== null &&
    rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS &&
    rec.activeSyncRequestSeq === null &&
    rec.syncTimer === null;
  clearSyncState(rec, { resetBackoff: false });
  if (!wasSettledFailedCompletedSync || !pending) {
    return;
  }
  if (pending.failureSettledTurn && rec.consumerMountSettledTurn) {
    pending.remountRecoveryEligible = true;
    return;
  }
  const expectedRunToken = rec.runToken;
  const expectedMountEpoch = rec.mountEpoch;
  const expectedFailureTurnSeq = pending.failureTurnSeq;
  queueMicrotask(() => {
    if (
      rec.runToken === expectedRunToken &&
      rec.mountEpoch === expectedMountEpoch &&
      rec.pendingCompletedSyncJob === pending &&
      pending.failureTurnSeq === expectedFailureTurnSeq &&
      rec.state.phase === "failed" &&
      !hasActiveConsumers(rec) &&
      rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS &&
      rec.activeSyncRequestSeq === null &&
      rec.syncTimer === null
    ) {
      pending.remountRecoveryEligible = true;
    }
  });
}

export function clearPendingCompletedSyncJob(
  rec: ReconcileScopeRecord,
  expectedJobId?: string,
): void {
  if (!rec.pendingCompletedSyncJob) return;
  if (
    expectedJobId !== undefined &&
    rec.pendingCompletedSyncJob.jobId !== expectedJobId
  ) {
    return;
  }
  rec.pendingCompletedSyncJob = null;
}

/**
 * Pillar 1 (R7 I1): strict intent-bound cancellation settlement. Passing `null`
 * or `undefined` is ALWAYS a pure no-op — NEVER falls back to settling another
 * attempt's `rec.pendingCancelIntent`.
 */
export function clearPendingCancelIntentForIntent(
  rec: ReconcileScopeRecord,
  intent: PendingCancelIntent | null | undefined,
): void {
  if (!intent) return;
  intent.reconcilingAfterStartError = false;
  if (rec.pendingCancelIntentsByAttempt.get(intent.startAttemptId) === intent) {
    rec.pendingCancelIntentsByAttempt.delete(intent.startAttemptId);
  }
  if (rec.pendingCancelIntent === intent) {
    rec.pendingCancelIntent = null;
  }
  intent.resolveSettled();
}

/**
 * Synchronously detaches and settles all prior attempts' stale cancel intents
 * when `startCrewDiagnosis` advances `latestStartAttemptId` or when a scope
 * record is torn down (Pillar 1 / R7 I1).
 */
export function clearAllPendingCancelIntents(rec: ReconcileScopeRecord): void {
  const intents = new Set<PendingCancelIntent>(
    rec.pendingCancelIntentsByAttempt.values(),
  );
  if (rec.pendingCancelIntent) {
    intents.add(rec.pendingCancelIntent);
  }
  rec.pendingCancelIntentsByAttempt.clear();
  rec.pendingCancelIntent = null;
  for (const intent of intents) {
    intent.reconcilingAfterStartError = false;
    intent.resolveSettled();
  }
}

export function clearCancellingFlagIfSet(
  rec: ReconcileScopeRecord,
  ops: DiagnosisReconcileOps,
): void {
  if (rec.state.cancelling) {
    ops.updateRecordState(rec, { cancelling: false });
  }
}

/**
 * Pillar 3 (R7 P2 #5): single atomic delivery & retirement helper invoked on
 * EVERY code path that delivers a completed diagnosis suggestion `S1` (whether
 * full `diagnosis_job + active_suggestion` or pruned `active_suggestion`,
 * whether dialog is open or closed). Guarantees `completedSeq` increments
 * EXACTLY ONCE and clears all pending sync/unreconciled markers atomically.
 */
export function retireDeliveredCompletedJob(
  rec: ReconcileScopeRecord,
  input: {
    readonly adoptJobMeta?: boolean;
    readonly job: CrewDiagnosisJob;
    readonly onAcceptWriteCache?: () => void;
    readonly suggestionId: string;
  },
  ops: DiagnosisReconcileOps,
): boolean {
  const { adoptJobMeta = false, job, onAcceptWriteCache, suggestionId } = input;
  const current = rec.state;
  const jobId = !isLocalJobId(job.job_id) ? job.job_id : null;

  const alreadyDelivered =
    (jobId !== null && rec.consumedTerminalJobIds.has(jobId)) ||
    (rec.lastDeliveredSuggestionId === suggestionId &&
      (current.phase === "ready" ||
        current.completedSuggestionId === suggestionId));

  ops.clearPollTimer(rec);
  clearSyncState(rec, { resetBackoff: true });
  rec.missingJobPolls = 0;
  rec.pendingCompletedSyncJob = null;
  if (rec.unreconciledPendingStart) {
    rec.unreconciledPendingStart.attempt.detachedByForeignHydrate = true;
    rec.unreconciledPendingStart = null;
  }
  onAcceptWriteCache?.();
  if (jobId !== null) {
    markTerminalJobConsumed(rec, job);
  }
  ops.writeTrackedSessionJobId(current.scopeKey, null);

  if (alreadyDelivered) {
    return false;
  }

  rec.lastDeliveredSuggestionId = suggestionId;
  const lens = adoptJobMeta ? job.template_lens : current.activeLens;
  const focusAreas = adoptJobMeta
    ? normalizeSelectedLifeAreas(job.focus_areas)
    : current.activeFocusAreas;
  ops.updateRecordState(rec, {
    activeFocusAreas: focusAreas,
    activeLens: lens,
    cancelling: false,
    completedSeq: current.completedSeq + 1,
    completedSuggestionId: suggestionId,
    error: null,
    explicitTemplateSelected: adoptJobMeta
      ? lens !== "auto"
      : current.explicitTemplateSelected,
    job,
    minimizedNotice: false,
    phase: current.dialogOpen ? "idle" : "ready",
  });
  return true;
}

/**
 * Single atomic retirement helper when `overview.recent_suggestions` already
 * confirms a completed job's suggestion reached a terminal status (applied /
 * snoozed / dismissed / expired / superseded).
 */
export function retireTerminalSuggestionHandled(
  rec: ReconcileScopeRecord,
  input: {
    readonly job: CrewDiagnosisJob;
    readonly onAcceptWriteCache?: () => void;
  },
  ops: DiagnosisReconcileOps,
): void {
  const { job, onAcceptWriteCache } = input;
  ops.clearPollTimer(rec);
  clearSyncState(rec, { resetBackoff: true });
  rec.missingJobPolls = 0;
  rec.pendingCompletedSyncJob = null;
  if (rec.unreconciledPendingStart) {
    rec.unreconciledPendingStart.attempt.detachedByForeignHydrate = true;
    rec.unreconciledPendingStart = null;
  }
  onAcceptWriteCache?.();
  markTerminalJobConsumed(rec, job);
  ops.settleToIdle(rec, job);
}

/**
 * Applies an overview snapshot's `diagnosis_job` state to the per-scope record.
 * Enforces monotonic freshness before cache writes (F1), cross-tab replacement
 * adoption (F2), per-response missing-job counting (F1), real server job
 * supersession over hanging `local_*` placeholders (F6), unified bounded
 * sync-mismatch retries (Pillar 2 / R7 I3), exact-once suggestion delivery
 * retirement (Pillar 3 / R7 P2 #5), and never consuming an undelivered
 * `completed` job (Pillar 3 / R7 I4).
 */
export function applyOverviewJobUpdate(
  rec: ReconcileScopeRecord,
  overview: CrewOverview,
  options: {
    readonly expectedToken?: number;
    readonly flightId?: number | null;
    readonly onAcceptWriteCache?: () => void;
    readonly promoteFromUnreconciledStart?: boolean;
    readonly source: OverviewUpdateSource;
    readonly syncAttemptAlreadyCounted?: boolean;
    readonly unreconciledStartBaselineJobId?: string | null;
  },
  ops: DiagnosisReconcileOps,
): OverviewApplyOutcome {
  const {
    expectedToken,
    flightId = null,
    onAcceptWriteCache,
    promoteFromUnreconciledStart = false,
    source,
    syncAttemptAlreadyCounted = false,
    unreconciledStartBaselineJobId = null,
  } = options;
  if (expectedToken !== undefined && rec.runToken !== expectedToken) {
    return { accepted: false, advanced: false, retryDelayMs: undefined };
  }

  // Invariant (P2-3): while reconciling a pending cancel after a dropped 202,
  // focus/cache hydrations (whether empty or running) must NEVER clear the
  // cancel intent, flip back to idle, or abort the live reconcile GET.
  if (
    source === "hydrate" &&
    rec.pendingCancelIntent?.reconcilingAfterStartError
  ) {
    return { accepted: false, advanced: false, retryDelayMs: undefined };
  }

  const job = overview.diagnosis_job;
  const current = rec.state;
  const trackedJobId = ops.readTrackedSessionJobId(current.scopeKey);

  if (!job) {
    const activePendingCompleted =
      rec.pendingCompletedSyncJob &&
      !rec.consumedTerminalJobIds.has(rec.pendingCompletedSyncJob.jobId) &&
      !rec.supersededJobIds.has(rec.pendingCompletedSyncJob.jobId)
        ? rec.pendingCompletedSyncJob
        : current.phase === "running" &&
            current.job &&
            !isLocalJobId(current.job.job_id) &&
            current.job.status === "completed" &&
            current.job.suggestion_id?.trim() &&
            !rec.consumedTerminalJobIds.has(current.job.job_id) &&
            !rec.supersededJobIds.has(current.job.job_id)
          ? {
              job: current.job,
              jobId: current.job.job_id,
              suggestionId: current.job.suggestion_id.trim(),
            }
          : null;

    if (activePendingCompleted) {
      if (
        overview.active_suggestion?.id === activePendingCompleted.suggestionId
      ) {
        retireDeliveredCompletedJob(
          rec,
          {
            adoptJobMeta: current.phase !== "running",
            job: activePendingCompleted.job,
            onAcceptWriteCache,
            suggestionId: activePendingCompleted.suggestionId,
          },
          ops,
        );
        return { accepted: true, advanced: true, retryDelayMs: undefined };
      }
      if (
        overview.recent_suggestions.some(
          (s) =>
            s.id === activePendingCompleted.suggestionId &&
            isTerminalSuggestionStatus(s.status),
        )
      ) {
        retireTerminalSuggestionHandled(
          rec,
          {
            job: activePendingCompleted.job,
            onAcceptWriteCache,
          },
          ops,
        );
        return { accepted: true, advanced: true, retryDelayMs: undefined };
      }
      if (source === "hydrate") {
        return { accepted: false, advanced: false, retryDelayMs: undefined };
      }
    }

    if (current.phase === "running" && current.job) {
      if (isLocalJobId(current.job.job_id)) {
        if (rec.pendingStart === null && rec.pendingCancelIntent === null) {
          rec.missingJobPolls = 0;
          onAcceptWriteCache?.();
          ops.settleToIdle(rec, null);
          return { accepted: true, advanced: true, retryDelayMs: undefined };
        }
        return { accepted: false, advanced: false, retryDelayMs: undefined };
      }

      // Partial completed jobs are owned exclusively by the unified sync engine
      // (Pillar 2 / R7 I3), never by poll missing-job handling.
      if (source !== "poll" || current.job.status === "completed") {
        return { accepted: false, advanced: false, retryDelayMs: undefined };
      }

      rec.missingJobPolls += 1;
      if (rec.missingJobPolls >= MAX_MISSING_JOB_POLLS) {
        rec.missingJobPolls = 0;
        onAcceptWriteCache?.();
        ops.settleToIdle(rec, null);
        return { accepted: true, advanced: true, retryDelayMs: undefined };
      }
      onAcceptWriteCache?.();
      return {
        accepted: true,
        advanced: false,
        retryDelayMs: ops.shortRetryDelayMs(),
      };
    }

    onAcceptWriteCache?.();
    return { accepted: true, advanced: false, retryDelayMs: undefined };
  }

  if (
    rec.supersededJobIds.has(job.job_id) ||
    rec.consumedTerminalJobIds.has(job.job_id)
  ) {
    return { accepted: false, advanced: false, retryDelayMs: undefined };
  }

  // Invariant (F6 + R4-P1): a real server diagnosis_job supersedes a hanging
  // local_* placeholder (unless it is the exact pre-start baseline job).
  // NEVER guess-cancel a hydrated server job from overview parameters: detach
  // the pendingStart and scope-level cancel lock so the real server job runs
  // cleanly, while keeping `pending.attemptId` in `cancelledStartAttemptIds`
  // so a delayed J1 202 still cancels ONLY its own confirmed job_id.
  if (
    source === "hydrate" &&
    rec.pendingStart !== null &&
    current.phase === "running" &&
    isLocalJobId(current.job?.job_id)
  ) {
    if (job.job_id === rec.pendingStart.baselineJobId) {
      return { accepted: false, advanced: false, retryDelayMs: undefined };
    }
    const pending = rec.pendingStart;
    const cancelIntent = pending.cancelIntent;
    rec.pendingStart = null;
    rec.runToken += 1;
    pending.detachedByForeignHydrate = true;
    if (cancelIntent !== null && rec.pendingCancelIntent === cancelIntent) {
      rec.pendingCancelIntent = null;
    }
    pending.resolveSettled();
  }

  const currentServerJob =
    current.job && !isLocalJobId(current.job.job_id) ? current.job : null;

  // Invariant (F2): single slot per (tenant, owner) on server. Drop strictly
  // older jobs, but adopt any newer replacement J2 (running or terminal).
  let adoptedReplacement = false;
  if (currentServerJob && job.job_id !== currentServerJob.job_id) {
    if (isOlderJobStart(job, currentServerJob)) {
      return { accepted: false, advanced: false, retryDelayMs: undefined };
    }
    if (current.phase === "running") {
      markJobSuperseded(rec, currentServerJob.job_id);
      adoptedReplacement = true;
    }
  }

  if (job.status === "running") {
    if (!canAdoptRunningJob(rec, job)) {
      return { accepted: false, advanced: false, retryDelayMs: undefined };
    }
    const strictlyAdvanced =
      current.phase !== "running" ||
      !currentServerJob ||
      adoptedReplacement ||
      isRunningJobStrictlyNewer(currentServerJob, job);

    rec.missingJobPolls = 0;
    clearPendingCompletedSyncJob(rec);
    clearSyncState(rec, { resetBackoff: true });
    onAcceptWriteCache?.();
    const sameActiveJob =
      current.phase === "running" && currentServerJob?.job_id === job.job_id;
    ops.writeTrackedSessionJobId(current.scopeKey, job.job_id);
    const lens = job.template_lens;
    ops.updateRecordState(rec, {
      activeFocusAreas: normalizeSelectedLifeAreas(job.focus_areas),
      activeLens: lens,
      cancelling: sameActiveJob ? current.cancelling : false,
      completedSuggestionId: null,
      dismissedJobId:
        current.dismissedJobId === job.job_id ? null : current.dismissedJobId,
      error: sameActiveJob ? current.error : null,
      explicitTemplateSelected: lens !== "auto",
      job,
      phase: "running",
    });
    return {
      accepted: true,
      advanced: strictlyAdvanced,
      retryDelayMs: undefined,
    };
  }

  rec.missingJobPolls = 0;

  const matchingPendingCompleted =
    rec.pendingCompletedSyncJob &&
    rec.pendingCompletedSyncJob.jobId === job.job_id &&
    !rec.consumedTerminalJobIds.has(job.job_id) &&
    !rec.supersededJobIds.has(job.job_id)
      ? rec.pendingCompletedSyncJob
      : null;

  const isPendingSyncRecovery =
    matchingPendingCompleted !== null ||
    (current.phase === "failed" &&
      current.error?.code === "CREW_OVERVIEW_SYNC_MISMATCH" &&
      currentServerJob?.job_id === job.job_id);

  const wasTracking =
    (current.phase === "running" &&
      (!currentServerJob ||
        currentServerJob.job_id === job.job_id ||
        adoptedReplacement)) ||
    trackedJobId === job.job_id ||
    (promoteFromUnreconciledStart &&
      job.job_id !== unreconciledStartBaselineJobId) ||
    isPendingSyncRecovery;

  // Pillar 3 (R7 I4 + P2 #5): NEVER mark a `completed` job consumed unless its
  // suggestion was actually delivered (or confirmed terminal in recent_suggestions),
  // and NEVER wipe `pendingCompletedSyncJob` on an overview omitting suggestion_id.
  if (job.status === "completed") {
    const expectedSuggestionId = job.suggestion_id?.trim() || null;

    if (!expectedSuggestionId) {
      if (matchingPendingCompleted) {
        if (
          overview.active_suggestion?.id ===
          matchingPendingCompleted.suggestionId
        ) {
          retireDeliveredCompletedJob(
            rec,
            {
              adoptJobMeta: true,
              job: matchingPendingCompleted.job,
              onAcceptWriteCache,
              suggestionId: matchingPendingCompleted.suggestionId,
            },
            ops,
          );
          return { accepted: true, advanced: true, retryDelayMs: undefined };
        }
        if (
          overview.recent_suggestions.some(
            (s) =>
              s.id === matchingPendingCompleted.suggestionId &&
              isTerminalSuggestionStatus(s.status),
          )
        ) {
          retireTerminalSuggestionHandled(
            rec,
            {
              job: matchingPendingCompleted.job,
              onAcceptWriteCache,
            },
            ops,
          );
          return { accepted: true, advanced: true, retryDelayMs: undefined };
        }
        // R7 I4 + R8 P2-2: Same-job completed overview omitting suggestion_id
        // MUST keep J1 unconsumed and pendingCompletedSyncJob intact for late
        // S1 recovery, and on a real GET (poll/reconcile) MUST still schedule
        // bounded sync retry or transition to sync failed when exhausted.
        if (source === "hydrate") {
          return { accepted: false, advanced: false, retryDelayMs: undefined };
        }
        ops.clearPollTimer(rec);
        if (rec.unreconciledPendingStart) {
          rec.unreconciledPendingStart.attempt.detachedByForeignHydrate = true;
          rec.unreconciledPendingStart = null;
        }
        const targetKey = jobSyncTargetKey(matchingPendingCompleted.jobId);
        ensureSyncTargetForJob(rec, targetKey);
        if (ops.hasActiveConsumers(rec)) {
          matchingPendingCompleted.mountedAttemptInCurrentRound = true;
        }
        if (syncAttemptAlreadyCounted && flightId === null) {
          stampSyncBackoffFromNow(rec);
        } else {
          chargeSyncAttemptOnce(rec, targetKey, flightId);
        }
        if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
          settlePendingCompletedSyncFailure(
            rec,
            matchingPendingCompleted.job,
            SYNC_MISMATCH_ERROR,
            ops,
          );
          return { accepted: false, advanced: true, retryDelayMs: undefined };
        }
        ops.triggerSyncReconcile(rec);
        return { accepted: false, advanced: false, retryDelayMs: undefined };
      }

      if (!wasTracking) {
        onAcceptWriteCache?.();
        return { accepted: true, advanced: false, retryDelayMs: undefined };
      }

      // Invariant (F1 + R7 I4): when completed omits suggestion_id, NEVER
      // promote stale active_suggestion AND never consume J in consumedTerminalJobIds.
      onAcceptWriteCache?.();
      ops.settleToIdle(rec, job);
      return { accepted: true, advanced: true, retryDelayMs: undefined };
    }

    if (!wasTracking) {
      if (!overviewHasCompletedJobSuggestion(overview, job)) {
        return { accepted: false, advanced: false, retryDelayMs: undefined };
      }
      if (
        rec.pendingCompletedSyncJob &&
        rec.pendingCompletedSyncJob.jobId !== job.job_id &&
        !isOlderJobStart(job, rec.pendingCompletedSyncJob.job)
      ) {
        markJobSuperseded(rec, rec.pendingCompletedSyncJob.jobId);
        clearPendingCompletedSyncJob(rec);
        clearSyncState(rec, { resetBackoff: true });
      }
      onAcceptWriteCache?.();
      markTerminalJobConsumed(rec, job);
      return { accepted: true, advanced: false, retryDelayMs: undefined };
    }

    if (overview.active_suggestion?.id === expectedSuggestionId) {
      retireDeliveredCompletedJob(
        rec,
        {
          adoptJobMeta: adoptedReplacement || isPendingSyncRecovery,
          job,
          onAcceptWriteCache,
          suggestionId: expectedSuggestionId,
        },
        ops,
      );
      return { accepted: true, advanced: true, retryDelayMs: undefined };
    }

    if (
      overview.recent_suggestions.some(
        (s) =>
          s.id === expectedSuggestionId && isTerminalSuggestionStatus(s.status),
      )
    ) {
      retireTerminalSuggestionHandled(
        rec,
        {
          job,
          onAcceptWriteCache,
        },
        ops,
      );
      return { accepted: true, advanced: true, retryDelayMs: undefined };
    }

    // Partial completed(J1, S1) without matching active_suggestion:
    // Pillar 2 (R7 I3) — route exclusively through ONE unified sync target &
    // retry budget (`syncTargetKey = job:${job_id}`, `syncAttemptsUsed <= 3`,
    // `syncTimer`, wall-clock backoff `>= 1000ms`), never `pollTimer`.
    const targetKey = jobSyncTargetKey(job.job_id);
    const shouldSyncJobFields =
      adoptedReplacement ||
      !currentServerJob ||
      currentServerJob.job_id !== job.job_id;
    const isRecoverableTrackingPhase =
      current.phase === "running" ||
      adoptedReplacement ||
      promoteFromUnreconciledStart;

    if (source === "hydrate") {
      if (!isRecoverableTrackingPhase && !isPendingSyncRecovery) {
        return { accepted: false, advanced: false, retryDelayMs: undefined };
      }
      ensureSyncTargetForJob(rec, targetKey);
      recordPendingCompletedSyncJob(rec, job);
      if (isRecoverableTrackingPhase) {
        const needsStateSync =
          shouldSyncJobFields ||
          current.cancelling ||
          current.phase !== "running" ||
          current.job?.status !== "completed";
        if (needsStateSync) {
          ops.clearPollTimer(rec);
          ops.writeTrackedSessionJobId(current.scopeKey, job.job_id);
          const lens = shouldSyncJobFields
            ? job.template_lens
            : current.activeLens;
          const focusAreas = shouldSyncJobFields
            ? normalizeSelectedLifeAreas(job.focus_areas)
            : current.activeFocusAreas;
          ops.updateRecordState(rec, {
            activeFocusAreas: focusAreas,
            activeLens: lens,
            cancelling: false,
            error: null,
            explicitTemplateSelected: shouldSyncJobFields
              ? lens !== "auto"
              : current.explicitTemplateSelected,
            job,
            phase: "running",
          });
        }
      }
      return {
        accepted: true,
        advanced: adoptedReplacement,
        retryDelayMs: undefined,
      };
    }

    ops.clearPollTimer(rec);
    if (rec.unreconciledPendingStart) {
      rec.unreconciledPendingStart.attempt.detachedByForeignHydrate = true;
      rec.unreconciledPendingStart = null;
    }
    ensureSyncTargetForJob(rec, targetKey);
    recordPendingCompletedSyncJob(rec, job, {
      mountedAttempt: ops.hasActiveConsumers(rec),
    });
    if (syncAttemptAlreadyCounted && flightId === null) {
      stampSyncBackoffFromNow(rec);
    } else {
      chargeSyncAttemptOnce(rec, targetKey, flightId);
    }
    onAcceptWriteCache?.();

    if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
      settlePendingCompletedSyncFailure(rec, job, SYNC_MISMATCH_ERROR, ops);
      return { accepted: true, advanced: true, retryDelayMs: undefined };
    }

    if (isRecoverableTrackingPhase) {
      const needsStateSync =
        shouldSyncJobFields ||
        current.cancelling ||
        current.phase !== "running" ||
        current.job?.status !== "completed";
      if (needsStateSync) {
        ops.writeTrackedSessionJobId(current.scopeKey, job.job_id);
        const lens = shouldSyncJobFields
          ? job.template_lens
          : current.activeLens;
        const focusAreas = shouldSyncJobFields
          ? normalizeSelectedLifeAreas(job.focus_areas)
          : current.activeFocusAreas;
        ops.updateRecordState(rec, {
          activeFocusAreas: focusAreas,
          activeLens: lens,
          cancelling: false,
          error: null,
          explicitTemplateSelected: shouldSyncJobFields
            ? lens !== "auto"
            : current.explicitTemplateSelected,
          job,
          phase: "running",
        });
      }
    }
    ops.triggerSyncReconcile(rec);
    return {
      accepted: true,
      advanced: adoptedReplacement,
      retryDelayMs: undefined,
    };
  }

  if (job.status === "failed") {
    if (
      rec.pendingCompletedSyncJob &&
      (rec.pendingCompletedSyncJob.jobId === job.job_id ||
        !isOlderJobStart(job, rec.pendingCompletedSyncJob.job))
    ) {
      clearPendingCompletedSyncJob(rec);
      clearSyncState(rec, { resetBackoff: true });
    }
    onAcceptWriteCache?.();
    markTerminalJobConsumed(rec, job);
    if (wasTracking) {
      ops.settleToFailed(
        rec,
        job,
        classifyCrewDiagnosisJobError(job.error_code, job.error_message),
      );
      return { accepted: true, advanced: true, retryDelayMs: undefined };
    }
    return { accepted: true, advanced: false, retryDelayMs: undefined };
  }

  if (job.status === "cancelled") {
    if (
      rec.pendingCompletedSyncJob &&
      (rec.pendingCompletedSyncJob.jobId === job.job_id ||
        !isOlderJobStart(job, rec.pendingCompletedSyncJob.job))
    ) {
      clearPendingCompletedSyncJob(rec);
      clearSyncState(rec, { resetBackoff: true });
    }
    onAcceptWriteCache?.();
    markTerminalJobConsumed(rec, job);
    if (wasTracking) {
      ops.settleToIdle(rec, job);
      return { accepted: true, advanced: true, retryDelayMs: undefined };
    }
  }
  return { accepted: true, advanced: false, retryDelayMs: undefined };
}

/**
 * Reconciles a terminal server job returned directly by 202 Accepted or
 * cancel=false so `cancelled`, `failed`, and `completed` all share one
 * error-safe path without rolling back to `running` or silently dropping to `idle`.
 */
export async function settleTerminalServerJob(
  rec: ReconcileScopeRecord,
  adapter: CrewApiAdapter,
  queryClient: QueryClient,
  tenantId: string,
  accountId: string | undefined,
  serverJob: CrewDiagnosisJob,
  expectedToken: number,
  ops: DiagnosisReconcileOps,
): Promise<void> {
  if (serverJob.status === "cancelled") {
    clearPendingCompletedSyncJob(rec);
    clearSyncState(rec, { resetBackoff: true });
    markTerminalJobConsumed(rec, serverJob);
    ops.settleToIdle(rec, serverJob);
    return;
  }
  if (serverJob.status === "failed") {
    clearPendingCompletedSyncJob(rec);
    clearSyncState(rec, { resetBackoff: true });
    markTerminalJobConsumed(rec, serverJob);
    ops.settleToFailed(
      rec,
      serverJob,
      classifyCrewDiagnosisJobError(
        serverJob.error_code,
        serverJob.error_message,
      ),
    );
    return;
  }
  if (serverJob.status !== "completed") return;

  const scopeKey = rec.state.scopeKey;
  if (rec.runToken !== expectedToken) return;
  if (rec.consumedTerminalJobIds.has(serverJob.job_id)) {
    clearCancellingFlagIfSet(rec, ops);
    return;
  }

  const expectedSuggestionId = serverJob.suggestion_id?.trim() || null;
  const targetKey = jobSyncTargetKey(serverJob.job_id);
  beginSyncTarget(rec, targetKey);
  if (expectedSuggestionId) {
    recordPendingCompletedSyncJob(rec, serverJob, {
      mountedAttempt: ops.hasActiveConsumers(rec),
    });
  }

  ops.clearPollTimer(rec);
  ops.writeTrackedSessionJobId(scopeKey, serverJob.job_id);
  ops.updateRecordState(rec, {
    cancelling: false,
    error: null,
    job: serverJob,
  });

  rec.syncRequestSeq += 1;
  const mySeq = rec.syncRequestSeq;
  rec.activeSyncRequestSeq = mySeq;

  let dispatchedFlightId: number | null = null;
  try {
    const fetched = await ops.fetchOverviewSingleFlight(
      rec,
      adapter,
      tenantId,
      expectedToken,
      {
        onDispatch: (physicalFlightId) => {
          dispatchedFlightId = physicalFlightId;
          if (
            ops.hasActiveConsumers(rec) &&
            rec.pendingCompletedSyncJob?.jobId === serverJob.job_id
          ) {
            rec.pendingCompletedSyncJob.mountedAttemptInCurrentRound = true;
          }
          chargeSyncAttemptOnce(rec, targetKey, physicalFlightId);
        },
        shouldContinue: () =>
          rec.activeSyncRequestSeq === mySeq && rec.syncTargetKey === targetKey,
      },
    );
    if (
      rec.runToken !== expectedToken ||
      rec.activeSyncRequestSeq !== mySeq ||
      rec.syncTargetKey !== targetKey
    ) {
      return;
    }
    if (rec.consumedTerminalJobIds.has(serverJob.job_id)) return;

    if (fetched.kind === "aborted") {
      if (rec.activeSyncRequestSeq === mySeq) {
        rec.activeSyncRequestSeq = null;
      }
      if (
        expectedSuggestionId &&
        rec.pendingCompletedSyncJob?.jobId === serverJob.job_id
      ) {
        if (dispatchedFlightId !== null) {
          stampSyncBackoffFromNow(rec);
        }
        if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
          settlePendingCompletedSyncFailure(
            rec,
            serverJob,
            SYNC_MISMATCH_ERROR,
            ops,
          );
        } else {
          ops.triggerSyncReconcile(rec);
        }
      }
      return;
    }
    if (fetched.kind === "busy") {
      if (rec.activeSyncRequestSeq === mySeq) {
        rec.activeSyncRequestSeq = null;
      }
      if (expectedSuggestionId) {
        ops.triggerSyncReconcile(rec);
      }
      return;
    }
    if (fetched.kind === "error") {
      if (expectedSuggestionId) {
        rec.syncAttemptsUsed = MAX_SYNC_ATTEMPTS;
        stampSyncBackoffFromNow(rec);
        recordPendingCompletedSyncJob(rec, serverJob, {
          mountedAttempt: ops.hasActiveConsumers(rec),
        });
        settlePendingCompletedSyncFailure(
          rec,
          serverJob,
          SYNC_MISMATCH_ERROR,
          ops,
        );
      } else {
        ops.settleToFailed(rec, serverJob, SYNC_MISMATCH_ERROR);
      }
      return;
    }

    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
    );
    if (isIncomingOverviewStale(rec, cached, fetched.overview)) {
      if (rec.activeSyncRequestSeq === mySeq) {
        rec.activeSyncRequestSeq = null;
      }
      if (cached && !rec.consumedTerminalJobIds.has(serverJob.job_id)) {
        const cachedApplied = applyOverviewJobUpdate(
          rec,
          cached,
          {
            expectedToken,
            flightId: dispatchedFlightId ?? fetched.physicalFlightId,
            promoteFromUnreconciledStart: true,
            source: "reconcile",
            syncAttemptAlreadyCounted: dispatchedFlightId !== null,
          },
          ops,
        );
        if (
          !cachedApplied.accepted &&
          expectedSuggestionId &&
          rec.pendingCompletedSyncJob?.jobId === serverJob.job_id &&
          rec.syncTargetKey === targetKey &&
          rec.state.phase === "running" &&
          rec.syncTimer === null
        ) {
          stampSyncBackoffFromNow(rec);
          if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
            settlePendingCompletedSyncFailure(
              rec,
              serverJob,
              SYNC_MISMATCH_ERROR,
              ops,
            );
          } else {
            ops.triggerSyncReconcile(rec);
          }
        }
      } else if (expectedSuggestionId) {
        stampSyncBackoffFromNow(rec);
        if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
          settlePendingCompletedSyncFailure(
            rec,
            serverJob,
            SYNC_MISMATCH_ERROR,
            ops,
          );
        } else {
          ops.triggerSyncReconcile(rec);
        }
      }
      return;
    }

    if (!fetched.overview.diagnosis_job) {
      if (
        expectedSuggestionId &&
        fetched.overview.active_suggestion?.id === expectedSuggestionId
      ) {
        retireDeliveredCompletedJob(
          rec,
          {
            job: serverJob,
            onAcceptWriteCache: () => {
              writeOverviewCacheIfFresh(
                queryClient,
                tenantId,
                accountId,
                fetched.overview,
                rec,
              );
            },
            suggestionId: expectedSuggestionId,
          },
          ops,
        );
        return;
      }
      if (
        expectedSuggestionId &&
        fetched.overview.recent_suggestions.some(
          (s) =>
            s.id === expectedSuggestionId &&
            isTerminalSuggestionStatus(s.status),
        )
      ) {
        retireTerminalSuggestionHandled(
          rec,
          {
            job: serverJob,
            onAcceptWriteCache: () => {
              writeOverviewCacheIfFresh(
                queryClient,
                tenantId,
                accountId,
                fetched.overview,
                rec,
              );
            },
          },
          ops,
        );
        return;
      }
      writeOverviewCacheIfFresh(
        queryClient,
        tenantId,
        accountId,
        fetched.overview,
        rec,
      );
      if (expectedSuggestionId) {
        rec.syncAttemptsUsed = MAX_SYNC_ATTEMPTS;
        stampSyncBackoffFromNow(rec);
        recordPendingCompletedSyncJob(rec, serverJob, {
          mountedAttempt: ops.hasActiveConsumers(rec),
        });
        settlePendingCompletedSyncFailure(
          rec,
          serverJob,
          SYNC_MISMATCH_ERROR,
          ops,
        );
      } else {
        clearPendingCompletedSyncJob(rec, serverJob.job_id);
        clearSyncState(rec, { resetBackoff: true });
        ops.settleToIdle(rec, serverJob);
      }
      return;
    }

    if (rec.activeSyncRequestSeq === mySeq) {
      rec.activeSyncRequestSeq = null;
    }
    const applied = applyOverviewJobUpdate(
      rec,
      fetched.overview,
      {
        expectedToken,
        flightId: dispatchedFlightId ?? fetched.physicalFlightId,
        onAcceptWriteCache: () => {
          writeOverviewCacheIfFresh(
            queryClient,
            tenantId,
            accountId,
            fetched.overview,
            rec,
          );
        },
        promoteFromUnreconciledStart: true,
        source: "reconcile",
        syncAttemptAlreadyCounted: dispatchedFlightId !== null,
      },
      ops,
    );
    if (
      rec.runToken === expectedToken &&
      rec.state.phase === "running" &&
      rec.state.job?.status === "running" &&
      !isLocalJobId(rec.state.job.job_id)
    ) {
      ops.scheduleNextPoll(scopeKey, expectedToken, applied.retryDelayMs);
    }
  } finally {
    if (rec.activeSyncRequestSeq === mySeq) {
      rec.activeSyncRequestSeq = null;
    }
  }
}
