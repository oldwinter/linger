import type { QueryClient } from "@tanstack/react-query";

import {
  crewOverviewQueryKey,
  isIncomingOverviewStale,
  isLocalJobId,
  isOlderJobStart,
  isTerminalSuggestionStatus,
  markJobSuperseded,
  overviewHasCompletedJobSuggestion,
  writeOverviewCacheIfFresh,
} from "./crew-diagnosis-freshness";
import {
  applyOverviewJobUpdate,
  beginSyncTarget,
  chargeSyncAttemptOnce,
  clearPendingCompletedSyncJob,
  clearSyncState,
  clearSyncTimer,
  jobSyncTargetKey,
  MAX_REMOUNT_RECONCILE_ATTEMPTS,
  MAX_SYNC_ATTEMPTS,
  REMOUNT_RECONCILE_BACKOFF_MS,
  retireDeliveredCompletedJob,
  retireTerminalSuggestionHandled,
  settlePendingCompletedSyncFailure,
  stampSyncBackoffFromNow,
  SYNC_BACKOFF_BASE_MS,
  SYNC_MISMATCH_ERROR,
  unsettledSyncTargetKey,
  type DiagnosisReconcileOps,
  type PendingCompletedSyncJob,
  type PendingStartState,
  type ReconcileScopeRecord,
} from "./crew-diagnosis-reconcile";
import { normalizeSelectedLifeAreas, type CrewOverview } from "./crew-model";
import { classifyCrewError, type CrewApiAdapter } from "./crew-transport";

export {
  MAX_REMOUNT_RECONCILE_ATTEMPTS,
  MAX_SYNC_ATTEMPTS,
  REMOUNT_RECONCILE_BACKOFF_MS,
  SYNC_BACKOFF_BASE_MS,
};

export interface UnreconciledPendingStartMarker {
  readonly attempt: PendingStartState;
  readonly attemptId: number;
  readonly baselineJobId: string | null;
  lastError: unknown;
  lastReconciledMountEpoch: number;
  reconciledAfterSettle: boolean;
  startError: unknown;
}

export interface RemountScopeRecord extends ReconcileScopeRecord {
  activeAccountId: string | undefined;
  activeAdapter: CrewApiAdapter | null;
  activeQueryClient: QueryClient | null;
  activeTenantId: string | null;
  unreconciledPendingStart: UnreconciledPendingStartMarker | null;
}

export interface RemountReconcileOps {
  readonly getRecord: (scopeKey: string) => RemountScopeRecord | undefined;
  readonly hasActiveConsumers: (rec: RemountScopeRecord) => boolean;
  readonly reconcileOps: DiagnosisReconcileOps;
}

export function createUnreconciledPendingStartMarker(
  attempt: PendingStartState,
): UnreconciledPendingStartMarker {
  return {
    attempt,
    attemptId: attempt.attemptId,
    baselineJobId: attempt.baselineJobId,
    lastError: undefined,
    lastReconciledMountEpoch: -1,
    reconciledAfterSettle: false,
    startError: undefined,
  };
}

export function clearUnreconciledPendingStart(
  rec: RemountScopeRecord,
  options?: {
    readonly expectedAttemptId?: number;
    readonly resetBackoff?: boolean;
  },
): void {
  const marker = rec.unreconciledPendingStart;
  const expectedAttemptId = options?.expectedAttemptId;
  if (
    expectedAttemptId !== undefined &&
    marker?.attemptId !== expectedAttemptId
  ) {
    return;
  }
  const targetKey = marker ? unsettledSyncTargetKey(marker.attemptId) : null;
  if (marker) {
    rec.unreconciledPendingStart = null;
  }
  if (
    expectedAttemptId === undefined ||
    (targetKey !== null && rec.syncTargetKey === targetKey)
  ) {
    clearSyncState(rec, { resetBackoff: options?.resetBackoff });
  }
}

export function recordUnreconciledStartError(
  rec: RemountScopeRecord,
  attemptId: number,
  error: unknown,
): void {
  if (rec.unreconciledPendingStart?.attemptId === attemptId) {
    rec.unreconciledPendingStart.startError = error;
  }
}

function scheduleSyncTimer(
  rec: RemountScopeRecord,
  delayMs: number,
  ops: RemountReconcileOps,
  options: { readonly requireConsumers: boolean },
): void {
  const expectedTargetKey = rec.syncTargetKey;
  if (rec.syncTimer !== null) {
    if (rec.syncTimerTargetKey === expectedTargetKey) {
      return;
    }
    clearSyncTimer(rec);
  }
  if (
    options.requireConsumers ? !ops.hasActiveConsumers(rec) : rec.pollingStopped
  ) {
    return;
  }
  rec.syncTimerTargetKey = expectedTargetKey;
  rec.syncTimer = setTimeout(
    () => {
      rec.syncTimer = null;
      rec.syncTimerTargetKey = null;
      if (rec.syncTargetKey !== expectedTargetKey) return;
      triggerSyncReconcileIfNeeded(rec, ops);
    },
    Math.max(0, delayMs),
  );
}

function settleExhaustedUnsettledStart(
  rec: RemountScopeRecord,
  marker: UnreconciledPendingStartMarker,
  ops: RemountReconcileOps,
): void {
  clearUnreconciledPendingStart(rec, {
    expectedAttemptId: marker.attemptId,
    resetBackoff: false,
  });
  if (rec.state.phase === "ready") return;
  if (marker.lastError !== undefined || marker.startError !== undefined) {
    const terminalError =
      marker.lastError !== undefined
        ? classifyCrewError(marker.lastError)
        : classifyCrewError(marker.startError);
    ops.reconcileOps.settleToFailed(rec, null, terminalError);
  }
}

async function reconcileUnreconciledPendingStart(
  scopeKey: string,
  marker: UnreconciledPendingStartMarker,
  startedMountEpoch: number,
  mySeq: number,
  targetKey: string,
  ops: RemountReconcileOps,
): Promise<void> {
  const rec = ops.getRecord(scopeKey);
  if (
    !rec ||
    rec.unreconciledPendingStart !== marker ||
    rec.activeSyncRequestSeq !== mySeq ||
    rec.syncTargetKey !== targetKey ||
    !ops.hasActiveConsumers(rec) ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    if (rec && rec.activeSyncRequestSeq === mySeq) {
      rec.activeSyncRequestSeq = null;
    }
    return;
  }

  const adapter = rec.activeAdapter;
  const queryClient = rec.activeQueryClient;
  const tenantId = rec.activeTenantId;
  const accountId = rec.activeAccountId;
  const expectedToken = rec.runToken;
  const attemptSettledBeforeGet = marker.attempt.settledFlag;

  let dispatchedFlightId: number | null = null;
  let scheduleRetryAfterMiss = false;

  const handleMiss = (error?: unknown, allowAutoRetry = true): void => {
    if (error !== undefined) {
      marker.lastError = error;
    }
    chargeSyncAttemptOnce(rec, targetKey, dispatchedFlightId);
    if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
      settleExhaustedUnsettledStart(rec, marker, ops);
      return;
    }
    if (allowAutoRetry) {
      scheduleRetryAfterMiss = true;
    }
  };

  try {
    const fetched = await ops.reconcileOps.fetchOverviewSingleFlight(
      rec,
      adapter,
      tenantId,
      expectedToken,
      {
        isCancelReconcile: false,
        joinFreshInFlight: true,
        onDispatch: (physicalFlightId) => {
          dispatchedFlightId = physicalFlightId;
          chargeSyncAttemptOnce(rec, targetKey, physicalFlightId);
        },
        shouldContinue: () =>
          rec.unreconciledPendingStart === marker &&
          rec.activeSyncRequestSeq === mySeq &&
          rec.syncTargetKey === targetKey &&
          ops.hasActiveConsumers(rec),
        waitForInFlight: true,
      },
    );
    // Pillar 1 (#6) + Pillar 2 (#5): strictly ignore stale/superseded replies.
    if (
      rec.unreconciledPendingStart !== marker ||
      rec.activeSyncRequestSeq !== mySeq ||
      rec.syncTargetKey !== targetKey ||
      rec.runToken !== expectedToken
    ) {
      return;
    }

    if (fetched.kind === "aborted") {
      if (dispatchedFlightId !== null) {
        stampSyncBackoffFromNow(rec);
        if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
          settleExhaustedUnsettledStart(rec, marker, ops);
        } else if (ops.hasActiveConsumers(rec)) {
          scheduleRetryAfterMiss = true;
        }
      } else if (ops.hasActiveConsumers(rec)) {
        scheduleRetryAfterMiss = true;
      }
      return;
    }
    if (fetched.kind === "error") {
      handleMiss(fetched.error, true);
      return;
    }
    if (fetched.kind === "busy") {
      handleMiss(undefined, true);
      return;
    }

    const overview = fetched.overview;
    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
    );
    if (isIncomingOverviewStale(rec, cached, overview)) {
      handleMiss(SYNC_MISMATCH_ERROR, true);
      return;
    }

    marker.lastReconciledMountEpoch = startedMountEpoch;
    if (attemptSettledBeforeGet) {
      marker.reconciledAfterSettle = true;
    }

    // Release active seq before applyOverviewJobUpdate so any transition into
    // partial completed(J1) can immediately arm the unified syncTimer.
    if (rec.activeSyncRequestSeq === mySeq) {
      rec.activeSyncRequestSeq = null;
    }

    const applied = applyOverviewJobUpdate(
      rec,
      overview,
      {
        expectedToken,
        flightId: dispatchedFlightId ?? fetched.physicalFlightId,
        onAcceptWriteCache: () => {
          writeOverviewCacheIfFresh(
            queryClient,
            tenantId,
            accountId,
            overview,
            rec,
          );
        },
        promoteFromUnreconciledStart: true,
        source: "reconcile",
        syncAttemptAlreadyCounted: dispatchedFlightId !== null,
        unreconciledStartBaselineJobId: marker.baselineJobId,
      },
      ops.reconcileOps,
    );

    const foundRealNewJob = Boolean(
      applied.accepted &&
      overview.diagnosis_job &&
      overview.diagnosis_job.job_id !== marker.baselineJobId,
    );
    const completedSuggestionReady =
      !overview.diagnosis_job ||
      overviewHasCompletedJobSuggestion(overview, overview.diagnosis_job);

    if (foundRealNewJob && overview.diagnosis_job) {
      if (completedSuggestionReady) {
        marker.attempt.detachedByForeignHydrate = true;
        clearUnreconciledPendingStart(rec, {
          expectedAttemptId: marker.attemptId,
          resetBackoff: true,
        });
      }
      if (
        rec.runToken === expectedToken &&
        rec.state.phase === "running" &&
        rec.state.job?.status === "running" &&
        !isLocalJobId(rec.state.job.job_id)
      ) {
        ops.reconcileOps.scheduleNextPoll(
          scopeKey,
          expectedToken,
          applied.retryDelayMs,
        );
      }
      return;
    }

    // Pillar 2 (R7 I2): even HTTP 200 empty overview for an unsettled POST
    // keeps its stamped `syncAttemptsUsed` and `syncNextAllowedAt` (>= 1000ms)
    // across rapid unmount/remount cycles, and stops at MAX_SYNC_ATTEMPTS.
    if (rec.unreconciledPendingStart === marker) {
      if (attemptSettledBeforeGet) {
        clearUnreconciledPendingStart(rec, {
          expectedAttemptId: marker.attemptId,
          resetBackoff: true,
        });
        return;
      }
      stampSyncBackoffFromNow(rec);
      if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
        settleExhaustedUnsettledStart(rec, marker, ops);
        return;
      }
    }
  } finally {
    if (rec.activeSyncRequestSeq === mySeq) {
      rec.activeSyncRequestSeq = null;
    }
    if (
      rec.unreconciledPendingStart === marker &&
      rec.syncTargetKey === targetKey &&
      rec.syncAttemptsUsed < MAX_SYNC_ATTEMPTS &&
      ops.hasActiveConsumers(rec)
    ) {
      if (
        scheduleRetryAfterMiss ||
        rec.mountEpoch !== startedMountEpoch ||
        (marker.attempt.settledFlag && !marker.reconciledAfterSettle)
      ) {
        const waitMs = Math.max(0, rec.syncNextAllowedAt - Date.now());
        scheduleSyncTimer(rec, waitMs, ops, { requireConsumers: true });
      }
    }
  }
}

async function reconcilePendingCompletedSyncJob(
  scopeKey: string,
  pending: PendingCompletedSyncJob,
  mySeq: number,
  targetKey: string,
  ops: RemountReconcileOps,
): Promise<void> {
  const rec = ops.getRecord(scopeKey);
  if (
    !rec ||
    rec.pendingCompletedSyncJob?.jobId !== pending.jobId ||
    rec.activeSyncRequestSeq !== mySeq ||
    rec.syncTargetKey !== targetKey ||
    (rec.state.phase !== "running"
      ? !ops.hasActiveConsumers(rec)
      : rec.pollingStopped) ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    if (rec && rec.activeSyncRequestSeq === mySeq) {
      rec.activeSyncRequestSeq = null;
    }
    return;
  }

  const adapter = rec.activeAdapter;
  const queryClient = rec.activeQueryClient;
  const tenantId = rec.activeTenantId;
  const accountId = rec.activeAccountId;
  const expectedToken = rec.runToken;

  let dispatchedFlightId: number | null = null;
  let scheduleRetryAfterMiss = false;

  const handleMiss = (error?: unknown): void => {
    if (ops.hasActiveConsumers(rec)) {
      pending.mountedAttemptInCurrentRound = true;
    }
    chargeSyncAttemptOnce(rec, targetKey, dispatchedFlightId);
    if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
      const terminalError =
        error !== undefined ? classifyCrewError(error) : SYNC_MISMATCH_ERROR;
      settlePendingCompletedSyncFailure(
        rec,
        pending.job,
        terminalError,
        ops.reconcileOps,
      );
      return;
    }
    scheduleRetryAfterMiss = true;
  };

  try {
    const fetched = await ops.reconcileOps.fetchOverviewSingleFlight(
      rec,
      adapter,
      tenantId,
      expectedToken,
      {
        isCancelReconcile: false,
        joinFreshInFlight: true,
        onDispatch: (physicalFlightId) => {
          dispatchedFlightId = physicalFlightId;
          if (ops.hasActiveConsumers(rec)) {
            pending.mountedAttemptInCurrentRound = true;
          }
          chargeSyncAttemptOnce(rec, targetKey, physicalFlightId);
        },
        shouldContinue: () =>
          rec.pendingCompletedSyncJob?.jobId === pending.jobId &&
          rec.activeSyncRequestSeq === mySeq &&
          rec.syncTargetKey === targetKey &&
          (rec.state.phase !== "running"
            ? ops.hasActiveConsumers(rec)
            : !rec.pollingStopped),
        waitForInFlight: true,
      },
    );
    // Pillar 2 (R7 I3): strictly ignore stale/out-of-order responses whose seq
    // or target no longer matches so a stale reply can NEVER re-arm a timer.
    if (
      rec.pendingCompletedSyncJob?.jobId !== pending.jobId ||
      rec.activeSyncRequestSeq !== mySeq ||
      rec.syncTargetKey !== targetKey ||
      rec.runToken !== expectedToken
    ) {
      return;
    }

    if (fetched.kind === "aborted") {
      const canReschedule =
        rec.state.phase !== "running"
          ? ops.hasActiveConsumers(rec)
          : !rec.pollingStopped;
      if (dispatchedFlightId !== null) {
        stampSyncBackoffFromNow(rec);
        if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
          settlePendingCompletedSyncFailure(
            rec,
            pending.job,
            SYNC_MISMATCH_ERROR,
            ops.reconcileOps,
          );
        } else if (canReschedule) {
          scheduleRetryAfterMiss = true;
        }
      } else if (canReschedule) {
        scheduleRetryAfterMiss = true;
      }
      return;
    }
    if (fetched.kind === "error") {
      handleMiss(fetched.error);
      return;
    }
    if (fetched.kind === "busy") {
      handleMiss();
      return;
    }

    const overview = fetched.overview;
    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
    );
    if (isIncomingOverviewStale(rec, cached, overview)) {
      handleMiss();
      return;
    }

    if (overview.active_suggestion?.id === pending.suggestionId) {
      const targetJob =
        overview.diagnosis_job?.job_id === pending.jobId
          ? overview.diagnosis_job
          : pending.job;
      retireDeliveredCompletedJob(
        rec,
        {
          adoptJobMeta: rec.state.phase !== "running",
          job: targetJob,
          onAcceptWriteCache: () => {
            writeOverviewCacheIfFresh(
              queryClient,
              tenantId,
              accountId,
              overview,
              rec,
            );
          },
          suggestionId: pending.suggestionId,
        },
        ops.reconcileOps,
      );
      return;
    }

    if (
      overview.recent_suggestions.some(
        (s) =>
          s.id === pending.suggestionId && isTerminalSuggestionStatus(s.status),
      )
    ) {
      const targetJob =
        overview.diagnosis_job?.job_id === pending.jobId
          ? overview.diagnosis_job
          : pending.job;
      retireTerminalSuggestionHandled(
        rec,
        {
          job: targetJob,
          onAcceptWriteCache: () => {
            writeOverviewCacheIfFresh(
              queryClient,
              tenantId,
              accountId,
              overview,
              rec,
            );
          },
        },
        ops.reconcileOps,
      );
      return;
    }

    if (
      overview.diagnosis_job &&
      overview.diagnosis_job.job_id !== pending.jobId &&
      !isOlderJobStart(overview.diagnosis_job, pending.job)
    ) {
      markJobSuperseded(rec, pending.jobId);
      clearPendingCompletedSyncJob(rec, pending.jobId);
      clearSyncState(rec, { resetBackoff: true });
      const applied = applyOverviewJobUpdate(
        rec,
        overview,
        {
          expectedToken,
          flightId: fetched.physicalFlightId,
          onAcceptWriteCache: () => {
            writeOverviewCacheIfFresh(
              queryClient,
              tenantId,
              accountId,
              overview,
              rec,
            );
          },
          source: "reconcile",
          syncAttemptAlreadyCounted: false,
        },
        ops.reconcileOps,
      );
      const latestRec = ops.getRecord(scopeKey);
      if (
        latestRec === rec &&
        latestRec.runToken === expectedToken &&
        latestRec.state.phase === "running" &&
        latestRec.state.job?.status === "running" &&
        !isLocalJobId(latestRec.state.job.job_id)
      ) {
        ops.reconcileOps.scheduleNextPoll(
          scopeKey,
          expectedToken,
          applied.retryDelayMs,
        );
      }
      return;
    }

    // Same-job partial completed(J1) or pruned overview still lacking S1:
    // NEVER switch retry budgets, NEVER mark J1 consumed when suggestion_id is
    // omitted (R7 I4), and cap total GETs strictly at MAX_SYNC_ATTEMPTS (R7 I3).
    const sameJobWithSuggestionId = Boolean(
      overview.diagnosis_job &&
      overview.diagnosis_job.job_id === pending.jobId &&
      overview.diagnosis_job.status === "completed" &&
      overview.diagnosis_job.suggestion_id?.trim(),
    );
    if (!overview.diagnosis_job || sameJobWithSuggestionId) {
      writeOverviewCacheIfFresh(
        queryClient,
        tenantId,
        accountId,
        overview,
        rec,
      );
    }
    if (
      sameJobWithSuggestionId &&
      overview.diagnosis_job &&
      rec.syncAttemptsUsed < MAX_SYNC_ATTEMPTS &&
      rec.state.phase !== "failed"
    ) {
      const job = overview.diagnosis_job;
      const lens = job.template_lens;
      const focusAreas = normalizeSelectedLifeAreas(job.focus_areas);
      ops.reconcileOps.writeTrackedSessionJobId(scopeKey, job.job_id);
      ops.reconcileOps.updateRecordState(rec, {
        activeFocusAreas: focusAreas,
        activeLens: lens,
        cancelling: false,
        error: null,
        explicitTemplateSelected: lens !== "auto",
        job,
        phase: "running",
      });
    }
    handleMiss();
  } finally {
    if (rec.activeSyncRequestSeq === mySeq) {
      rec.activeSyncRequestSeq = null;
    }
    const requireConsumers = rec.state.phase !== "running";
    const canSchedule = requireConsumers
      ? ops.hasActiveConsumers(rec)
      : !rec.pollingStopped;
    if (
      rec.pendingCompletedSyncJob?.jobId === pending.jobId &&
      rec.syncTargetKey === targetKey &&
      rec.syncAttemptsUsed < MAX_SYNC_ATTEMPTS &&
      canSchedule &&
      scheduleRetryAfterMiss
    ) {
      const waitMs = Math.max(0, rec.syncNextAllowedAt - Date.now());
      scheduleSyncTimer(rec, waitMs, ops, { requireConsumers });
    }
  }
}

export function markConsumerMountPendingTurn(
  rec: RemountScopeRecord,
  ops: RemountReconcileOps,
): void {
  rec.consumerMountTurnSeq += 1;
  const mySeq = rec.consumerMountTurnSeq;
  rec.consumerMountSettledTurn = false;
  queueMicrotask(() => {
    if (
      ops.getRecord(rec.state.scopeKey) !== rec ||
      rec.consumerMountTurnSeq !== mySeq ||
      !ops.hasActiveConsumers(rec)
    ) {
      return;
    }
    rec.consumerMountSettledTurn = true;
    triggerSyncReconcileIfNeeded(rec, ops);
  });
}

export function triggerSyncReconcileIfNeeded(
  rec: RemountScopeRecord,
  ops: RemountReconcileOps,
): void {
  if (rec.syncTimer !== null && rec.syncTimerTargetKey !== rec.syncTargetKey) {
    clearSyncTimer(rec);
  }
  if (
    rec.activeSyncRequestSeq !== null ||
    rec.syncTimer !== null ||
    rec.pendingStart !== null ||
    rec.pendingCancelIntent !== null ||
    (rec.state.phase === "running" &&
      rec.state.job !== null &&
      !isLocalJobId(rec.state.job.job_id) &&
      rec.state.job.status === "running") ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    return;
  }

  const marker = rec.unreconciledPendingStart;
  if (marker) {
    if (!ops.hasActiveConsumers(rec)) return;
    const targetKey = unsettledSyncTargetKey(marker.attemptId);
    if (rec.syncTargetKey !== targetKey) {
      beginSyncTarget(rec, targetKey);
    }
    if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
      settleExhaustedUnsettledStart(rec, marker, ops);
      return;
    }
    const needsMountReconcile =
      marker.lastReconciledMountEpoch !== rec.mountEpoch;
    const needsPostSettleReconcile =
      marker.attempt.settledFlag && !marker.reconciledAfterSettle;
    if (!needsMountReconcile && !needsPostSettleReconcile) {
      return;
    }

    const waitMs = Math.max(0, rec.syncNextAllowedAt - Date.now());
    if (waitMs > 0) {
      scheduleSyncTimer(rec, waitMs, ops, { requireConsumers: true });
      return;
    }

    rec.syncRequestSeq += 1;
    const mySeq = rec.syncRequestSeq;
    rec.activeSyncRequestSeq = mySeq;
    void reconcileUnreconciledPendingStart(
      rec.state.scopeKey,
      marker,
      rec.mountEpoch,
      mySeq,
      targetKey,
      ops,
    );
    return;
  }

  const pendingCompleted = rec.pendingCompletedSyncJob;
  if (
    !pendingCompleted ||
    rec.consumedTerminalJobIds.has(pendingCompleted.jobId) ||
    rec.supersededJobIds.has(pendingCompleted.jobId)
  ) {
    return;
  }

  const requireConsumers = rec.state.phase !== "running";
  if (requireConsumers ? !ops.hasActiveConsumers(rec) : rec.pollingStopped) {
    return;
  }

  const targetKey = jobSyncTargetKey(pendingCompleted.jobId);
  if (rec.syncTargetKey !== targetKey) {
    beginSyncTarget(rec, targetKey);
  }

  const isFailedRecovery = rec.state.phase === "failed";

  if (rec.syncAttemptsUsed >= MAX_SYNC_ATTEMPTS) {
    if (!isFailedRecovery) {
      settlePendingCompletedSyncFailure(
        rec,
        pendingCompleted.job,
        SYNC_MISMATCH_ERROR,
        ops.reconcileOps,
        { allowUnmountedExhaustion: false },
      );
      return;
    }
    if (!pendingCompleted.remountRecoveryEligible) {
      return;
    }
    // Wait one microtask on a fresh 0->1 consumer mount so React StrictMode
    // mount-effect replay (`retain -> release -> retain`) neither aborts a
    // freshly launched recovery GET nor consumes eligibility early.
    if (!rec.consumerMountSettledTurn) {
      return;
    }
    // Consume post-failure remount recovery eligibility once per genuine
    // remount so the same mount cannot trigger twice while still honoring
    // persisted wall-clock backoff (`syncNextAllowedAt >= 1000ms`).
    pendingCompleted.remountRecoveryEligible = false;
    pendingCompleted.mountedAttemptInCurrentRound = false;
    rec.syncAttemptsUsed = 0;
  }

  const waitMs = Math.max(0, rec.syncNextAllowedAt - Date.now());
  if (waitMs > 0) {
    scheduleSyncTimer(rec, waitMs, ops, { requireConsumers });
    return;
  }

  rec.syncRequestSeq += 1;
  const mySeq = rec.syncRequestSeq;
  rec.activeSyncRequestSeq = mySeq;
  void reconcilePendingCompletedSyncJob(
    rec.state.scopeKey,
    pendingCompleted,
    mySeq,
    targetKey,
    ops,
  );
}
