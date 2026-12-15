import type { QueryClient } from "@tanstack/react-query";

import {
  crewOverviewQueryKey,
  isIncomingOverviewStale,
  isLocalJobId,
  isOlderJobStart,
  isTerminalSuggestionStatus,
  markJobSuperseded,
  markTerminalJobConsumed,
  overviewHasCompletedJobSuggestion,
  writeOverviewCacheIfFresh,
} from "./crew-diagnosis-freshness";
import {
  applyOverviewJobUpdate,
  clearPendingCompletedSyncJob,
  MAX_REMOUNT_RECONCILE_ATTEMPTS,
  recordPendingCompletedSyncJob,
  REMOUNT_RECONCILE_BACKOFF_MS,
  type DiagnosisReconcileOps,
  type PendingCompletedSyncJob,
  type PendingStartState,
  type ReconcileScopeRecord,
} from "./crew-diagnosis-reconcile";
import {
  normalizeSelectedLifeAreas,
  type CrewActionError,
  type CrewDiagnosisJob,
  type CrewOverview,
} from "./crew-model";
import { classifyCrewError, type CrewApiAdapter } from "./crew-transport";

export { MAX_REMOUNT_RECONCILE_ATTEMPTS, REMOUNT_RECONCILE_BACKOFF_MS };

const REMOUNT_SYNC_MISMATCH_ERROR: CrewActionError = {
  code: "CREW_OVERVIEW_SYNC_MISMATCH",
  kind: "network",
  retryable: true,
};

export interface UnreconciledPendingStartMarker {
  readonly attempt: PendingStartState;
  readonly attemptId: number;
  readonly baselineJobId: string | null;
  lastError: unknown;
  lastReconciledMountEpoch: number;
  pendingCompletedJob: CrewDiagnosisJob | null;
  reconciledAfterSettle: boolean;
  startError: unknown;
}

export interface RemountScopeRecord extends ReconcileScopeRecord {
  activeAccountId: string | undefined;
  activeAdapter: CrewApiAdapter | null;
  activeQueryClient: QueryClient | null;
  activeTenantId: string | null;
  remountReconcileInFlight: boolean;
  remountReconcileTimer: ReturnType<typeof setTimeout> | null;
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
    pendingCompletedJob: null,
    reconciledAfterSettle: false,
    startError: undefined,
  };
}

/**
 * Clears ONLY the pending remount timer handle while strictly preserving
 * persisted `remountReconcileNextAllowedAt` and `remountReconcileAttempts`
 * across unmount/remount boundaries (R6-P2-4).
 */
export function clearRemountReconcileTimer(rec: RemountScopeRecord): void {
  if (rec.remountReconcileTimer !== null) {
    clearTimeout(rec.remountReconcileTimer);
    rec.remountReconcileTimer = null;
  }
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
  clearRemountReconcileTimer(rec);
  if (marker) {
    rec.unreconciledPendingStart = null;
  }
  if (options?.resetBackoff !== false) {
    rec.remountReconcileAttempts = 0;
    rec.remountReconcileNextAllowedAt = 0;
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

export function recordUnreconciledCompletedJob(
  rec: RemountScopeRecord,
  attemptId: number,
  serverJob: CrewDiagnosisJob,
): void {
  if (rec.unreconciledPendingStart?.attemptId === attemptId) {
    rec.unreconciledPendingStart.pendingCompletedJob = serverJob;
  }
}

function scheduleRemountReconcileTimer(
  rec: RemountScopeRecord,
  delayMs: number,
  ops: RemountReconcileOps,
): void {
  if (!ops.hasActiveConsumers(rec)) return;
  if (rec.remountReconcileTimer !== null) return;
  rec.remountReconcileTimer = setTimeout(() => {
    rec.remountReconcileTimer = null;
    triggerUnreconciledPendingStartIfNeeded(rec, ops);
  }, delayMs);
}

function settleExhaustedRemountError(
  rec: RemountScopeRecord,
  marker: UnreconciledPendingStartMarker,
  ops: RemountReconcileOps,
): void {
  const pendingCompletedJob = marker.pendingCompletedJob;
  clearUnreconciledPendingStart(rec, {
    expectedAttemptId: marker.attemptId,
    resetBackoff: false,
  });
  // Invariant (R6-P2-5): never prematurely consume an undelivered
  // completed(J1, S1) job; preserve `pendingCompletedSyncJob` so either a
  // late S1 overview hydration or a later remount recovers cleanly to `ready`.
  if (
    pendingCompletedJob?.status === "completed" &&
    pendingCompletedJob.suggestion_id?.trim()
  ) {
    recordPendingCompletedSyncJob(rec, pendingCompletedJob);
  }
  if (rec.state.phase === "ready") return;
  const terminalError =
    marker.lastError !== undefined
      ? classifyCrewError(marker.lastError)
      : marker.startError !== undefined
        ? classifyCrewError(marker.startError)
        : REMOUNT_SYNC_MISMATCH_ERROR;
  ops.reconcileOps.settleToFailed(rec, pendingCompletedJob, terminalError);
}

async function reconcileUnreconciledPendingStart(
  scopeKey: string,
  marker: UnreconciledPendingStartMarker,
  startedMountEpoch: number,
  ops: RemountReconcileOps,
): Promise<void> {
  const rec = ops.getRecord(scopeKey);
  if (
    !rec ||
    rec.unreconciledPendingStart !== marker ||
    !ops.hasActiveConsumers(rec) ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    if (rec) rec.remountReconcileInFlight = false;
    return;
  }

  const adapter = rec.activeAdapter;
  const queryClient = rec.activeQueryClient;
  const tenantId = rec.activeTenantId;
  const accountId = rec.activeAccountId;
  const expectedToken = rec.runToken;
  const attemptSettledBeforeGet = marker.attempt.settledFlag;

  let nextBackoffMs: number | null = null;
  // Invariant (R6-P2-4 + R6-P2-A): single monotonic attempt counter across
  // network errors, aborts, stale payloads, AND HTTP 200 misses (pruned job /
  // missing S1), with persisted wall-clock backoff deadline on the scope.
  const recordRemountAttemptMiss = (error?: unknown): void => {
    rec.remountReconcileAttempts += 1;
    if (error !== undefined) {
      marker.lastError = error;
    }
    const backoffMs =
      REMOUNT_RECONCILE_BACKOFF_MS * rec.remountReconcileAttempts;
    rec.remountReconcileNextAllowedAt = Date.now() + backoffMs;
    if (rec.remountReconcileAttempts >= MAX_REMOUNT_RECONCILE_ATTEMPTS) {
      settleExhaustedRemountError(rec, marker, ops);
      return;
    }
    nextBackoffMs = backoffMs;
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
        waitForInFlight: true,
      },
    );
    if (rec.unreconciledPendingStart !== marker) return;
    if (rec.runToken !== expectedToken) return;

    if (fetched.kind === "aborted") {
      recordRemountAttemptMiss();
      return;
    }
    if (fetched.kind === "error") {
      recordRemountAttemptMiss(fetched.error);
      return;
    }
    if (fetched.kind === "busy") {
      recordRemountAttemptMiss();
      return;
    }

    const overview = fetched.overview;
    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
    );
    if (isIncomingOverviewStale(rec, cached, overview)) {
      recordRemountAttemptMiss();
      return;
    }

    marker.lastReconciledMountEpoch = startedMountEpoch;
    if (attemptSettledBeforeGet) {
      marker.reconciledAfterSettle = true;
    }

    // If a direct `completed(S1)` 202 arrived while unmounted and TeamHub
    // already pruned `diagnosis_job` before this remount GET, still promote S1
    // from `overview.active_suggestion` or settle from `recent_suggestions`.
    // Never reset `remountReconcileAttempts` until sync genuinely succeeds.
    if (
      !overview.diagnosis_job &&
      marker.pendingCompletedJob?.status === "completed"
    ) {
      const pendingJob = marker.pendingCompletedJob;
      const expectedSuggestionId = pendingJob.suggestion_id?.trim() || null;
      writeOverviewCacheIfFresh(
        queryClient,
        tenantId,
        accountId,
        overview,
        rec,
      );
      if (
        expectedSuggestionId &&
        overview.active_suggestion?.id === expectedSuggestionId
      ) {
        ops.reconcileOps.clearPollTimer(rec);
        ops.reconcileOps.writeTrackedSessionJobId(scopeKey, null);
        markTerminalJobConsumed(rec, pendingJob);
        clearPendingCompletedSyncJob(rec, pendingJob.job_id);
        clearUnreconciledPendingStart(rec, {
          expectedAttemptId: marker.attemptId,
          resetBackoff: true,
        });
        const lens = pendingJob.template_lens;
        const focusAreas = normalizeSelectedLifeAreas(pendingJob.focus_areas);
        ops.reconcileOps.updateRecordState(rec, {
          activeFocusAreas: focusAreas,
          activeLens: lens,
          cancelling: false,
          completedSeq: rec.state.completedSeq + 1,
          completedSuggestionId: expectedSuggestionId,
          error: null,
          explicitTemplateSelected: lens !== "auto",
          job: pendingJob,
          minimizedNotice: false,
          phase: rec.state.dialogOpen ? "idle" : "ready",
        });
        return;
      }
      if (
        expectedSuggestionId &&
        overview.recent_suggestions.some(
          (s) =>
            s.id === expectedSuggestionId &&
            isTerminalSuggestionStatus(s.status),
        )
      ) {
        markTerminalJobConsumed(rec, pendingJob);
        clearPendingCompletedSyncJob(rec, pendingJob.job_id);
        clearUnreconciledPendingStart(rec, {
          expectedAttemptId: marker.attemptId,
          resetBackoff: true,
        });
        ops.reconcileOps.settleToIdle(rec, pendingJob);
        return;
      }
      if (expectedSuggestionId) {
        recordRemountAttemptMiss();
        return;
      }
      markTerminalJobConsumed(rec, pendingJob);
      clearPendingCompletedSyncJob(rec, pendingJob.job_id);
      clearUnreconciledPendingStart(rec, {
        expectedAttemptId: marker.attemptId,
        resetBackoff: true,
      });
      ops.reconcileOps.settleToIdle(rec, pendingJob);
      return;
    }

    const applied = applyOverviewJobUpdate(
      rec,
      overview,
      {
        expectedToken,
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
      } else if (
        overview.diagnosis_job.status === "completed" &&
        overview.diagnosis_job.suggestion_id?.trim()
      ) {
        marker.pendingCompletedJob = overview.diagnosis_job;
      }
    } else if (marker.pendingCompletedJob && !foundRealNewJob) {
      recordRemountAttemptMiss();
    } else if (
      attemptSettledBeforeGet &&
      !marker.pendingCompletedJob &&
      rec.unreconciledPendingStart === marker
    ) {
      clearUnreconciledPendingStart(rec, {
        expectedAttemptId: marker.attemptId,
        resetBackoff: true,
      });
    }

    if (rec.runToken === expectedToken && rec.state.phase === "running") {
      ops.reconcileOps.scheduleNextPoll(
        scopeKey,
        expectedToken,
        applied.retryDelayMs,
      );
    }
  } finally {
    rec.remountReconcileInFlight = false;
    if (
      rec.unreconciledPendingStart === marker &&
      ops.hasActiveConsumers(rec)
    ) {
      if (nextBackoffMs !== null) {
        scheduleRemountReconcileTimer(rec, nextBackoffMs, ops);
      } else if (
        rec.mountEpoch !== startedMountEpoch ||
        (marker.attempt.settledFlag && !marker.reconciledAfterSettle)
      ) {
        const waitMs = Math.max(
          0,
          rec.remountReconcileNextAllowedAt - Date.now(),
        );
        scheduleRemountReconcileTimer(rec, waitMs, ops);
      }
    }
  }
}

async function reconcilePendingCompletedSyncJob(
  scopeKey: string,
  pending: PendingCompletedSyncJob,
  ops: RemountReconcileOps,
): Promise<void> {
  const rec = ops.getRecord(scopeKey);
  if (
    !rec ||
    rec.pendingCompletedSyncJob !== pending ||
    rec.state.phase !== "failed" ||
    !ops.hasActiveConsumers(rec) ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    if (rec) rec.remountReconcileInFlight = false;
    return;
  }

  const adapter = rec.activeAdapter;
  const queryClient = rec.activeQueryClient;
  const tenantId = rec.activeTenantId;
  const accountId = rec.activeAccountId;
  const expectedToken = rec.runToken;
  let nextBackoffMs: number | null = null;

  const recordMiss = (error?: unknown): void => {
    rec.remountReconcileAttempts += 1;
    const backoffMs =
      REMOUNT_RECONCILE_BACKOFF_MS * rec.remountReconcileAttempts;
    rec.remountReconcileNextAllowedAt = Date.now() + backoffMs;
    if (rec.remountReconcileAttempts >= MAX_REMOUNT_RECONCILE_ATTEMPTS) {
      pending.lastReconciledMountEpoch = rec.mountEpoch;
      if (rec.state.phase === "failed") {
        const terminalError =
          error !== undefined
            ? classifyCrewError(error)
            : REMOUNT_SYNC_MISMATCH_ERROR;
        ops.reconcileOps.settleToFailed(rec, pending.job, terminalError);
      }
      return;
    }
    nextBackoffMs = backoffMs;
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
        waitForInFlight: true,
      },
    );
    if (
      rec.pendingCompletedSyncJob !== pending ||
      rec.state.phase !== "failed" ||
      rec.runToken !== expectedToken
    ) {
      return;
    }

    if (fetched.kind === "aborted") {
      recordMiss();
      return;
    }
    if (fetched.kind === "error") {
      recordMiss(fetched.error);
      return;
    }
    if (fetched.kind === "busy") {
      recordMiss();
      return;
    }

    const overview = fetched.overview;
    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
    );
    if (isIncomingOverviewStale(rec, cached, overview)) {
      recordMiss();
      return;
    }

    if (overview.active_suggestion?.id === pending.suggestionId) {
      const targetJob =
        overview.diagnosis_job?.job_id === pending.jobId
          ? overview.diagnosis_job
          : pending.job;
      const lens = targetJob.template_lens;
      const focusAreas = normalizeSelectedLifeAreas(targetJob.focus_areas);
      writeOverviewCacheIfFresh(
        queryClient,
        tenantId,
        accountId,
        overview,
        rec,
      );
      ops.reconcileOps.clearPollTimer(rec);
      ops.reconcileOps.writeTrackedSessionJobId(scopeKey, null);
      markTerminalJobConsumed(rec, targetJob);
      clearPendingCompletedSyncJob(rec, pending.jobId);
      rec.remountReconcileAttempts = 0;
      rec.remountReconcileNextAllowedAt = 0;
      ops.reconcileOps.updateRecordState(rec, {
        activeFocusAreas: focusAreas,
        activeLens: lens,
        cancelling: false,
        completedSeq: rec.state.completedSeq + 1,
        completedSuggestionId: pending.suggestionId,
        error: null,
        explicitTemplateSelected: lens !== "auto",
        job: targetJob,
        minimizedNotice: false,
        phase: rec.state.dialogOpen ? "idle" : "ready",
      });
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
      writeOverviewCacheIfFresh(
        queryClient,
        tenantId,
        accountId,
        overview,
        rec,
      );
      markTerminalJobConsumed(rec, targetJob);
      clearPendingCompletedSyncJob(rec, pending.jobId);
      rec.remountReconcileAttempts = 0;
      rec.remountReconcileNextAllowedAt = 0;
      ops.reconcileOps.settleToIdle(rec, targetJob);
      return;
    }

    if (
      overview.diagnosis_job &&
      overview.diagnosis_job.job_id !== pending.jobId &&
      !isOlderJobStart(overview.diagnosis_job, pending.job)
    ) {
      markJobSuperseded(rec, pending.jobId);
      clearPendingCompletedSyncJob(rec, pending.jobId);
      rec.remountReconcileAttempts = 0;
      rec.remountReconcileNextAllowedAt = 0;
      const applied = applyOverviewJobUpdate(
        rec,
        overview,
        {
          expectedToken,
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
        },
        ops.reconcileOps,
      );
      const latestRec = ops.getRecord(scopeKey);
      if (
        latestRec === rec &&
        latestRec.runToken === expectedToken &&
        latestRec.state.phase === "running"
      ) {
        ops.reconcileOps.scheduleNextPoll(
          scopeKey,
          expectedToken,
          applied.retryDelayMs,
        );
      }
      return;
    }

    writeOverviewCacheIfFresh(queryClient, tenantId, accountId, overview, rec);
    recordMiss();
  } finally {
    rec.remountReconcileInFlight = false;
    if (
      rec.pendingCompletedSyncJob === pending &&
      rec.state.phase === "failed" &&
      ops.hasActiveConsumers(rec) &&
      nextBackoffMs !== null
    ) {
      scheduleRemountReconcileTimer(rec, nextBackoffMs, ops);
    }
  }
}

export function triggerUnreconciledPendingStartIfNeeded(
  rec: RemountScopeRecord,
  ops: RemountReconcileOps,
): void {
  if (
    rec.remountReconcileInFlight ||
    rec.remountReconcileTimer !== null ||
    !ops.hasActiveConsumers(rec) ||
    rec.pendingStart !== null ||
    rec.pendingCancelIntent !== null ||
    (rec.state.phase === "running" &&
      rec.state.job !== null &&
      !isLocalJobId(rec.state.job.job_id)) ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    return;
  }

  const marker = rec.unreconciledPendingStart;
  if (marker) {
    if (rec.remountReconcileAttempts >= MAX_REMOUNT_RECONCILE_ATTEMPTS) {
      settleExhaustedRemountError(rec, marker, ops);
      return;
    }
    const needsMountReconcile =
      marker.lastReconciledMountEpoch !== rec.mountEpoch;
    const needsPostSettleReconcile =
      marker.attempt.settledFlag && !marker.reconciledAfterSettle;
    const needsCompletedSuggestionSync = marker.pendingCompletedJob !== null;
    if (
      !needsMountReconcile &&
      !needsPostSettleReconcile &&
      !needsCompletedSuggestionSync
    ) {
      return;
    }

    const waitMs = Math.max(0, rec.remountReconcileNextAllowedAt - Date.now());
    if (waitMs > 0) {
      scheduleRemountReconcileTimer(rec, waitMs, ops);
      return;
    }

    rec.remountReconcileInFlight = true;
    void reconcileUnreconciledPendingStart(
      rec.state.scopeKey,
      marker,
      rec.mountEpoch,
      ops,
    );
    return;
  }

  const pendingCompleted = rec.pendingCompletedSyncJob;
  if (
    !pendingCompleted ||
    rec.state.phase !== "failed" ||
    rec.consumedTerminalJobIds.has(pendingCompleted.jobId) ||
    rec.supersededJobIds.has(pendingCompleted.jobId)
  ) {
    return;
  }

  const isNewMountRound =
    pendingCompleted.lastReconciledMountEpoch !== rec.mountEpoch;
  if (
    !isNewMountRound &&
    rec.remountReconcileAttempts >= MAX_REMOUNT_RECONCILE_ATTEMPTS
  ) {
    return;
  }

  const waitMs = Math.max(0, rec.remountReconcileNextAllowedAt - Date.now());
  if (waitMs > 0) {
    scheduleRemountReconcileTimer(rec, waitMs, ops);
    return;
  }

  if (
    isNewMountRound &&
    rec.remountReconcileAttempts >= MAX_REMOUNT_RECONCILE_ATTEMPTS
  ) {
    rec.remountReconcileAttempts = 0;
  }
  pendingCompleted.lastReconciledMountEpoch = rec.mountEpoch;

  rec.remountReconcileInFlight = true;
  void reconcilePendingCompletedSyncJob(
    rec.state.scopeKey,
    pendingCompleted,
    ops,
  );
}
