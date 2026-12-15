import type { QueryClient } from "@tanstack/react-query";

import {
  crewOverviewQueryKey,
  isIncomingOverviewStale,
  isLocalJobId,
  isTerminalSuggestionStatus,
  markTerminalJobConsumed,
  overviewHasCompletedJobSuggestion,
  recordOwnedStartJobAttempt,
  writeOverviewCacheIfFresh,
} from "./crew-diagnosis-freshness";
import {
  applyOverviewJobUpdate,
  type DiagnosisReconcileOps,
  type PendingStartState,
  type ReconcileScopeRecord,
} from "./crew-diagnosis-reconcile";
import type {
  CrewActionError,
  CrewDiagnosisJob,
  CrewOverview,
} from "./crew-model";
import { classifyCrewError, type CrewApiAdapter } from "./crew-transport";

export const MAX_REMOUNT_RECONCILE_ATTEMPTS = 3;
export const REMOUNT_RECONCILE_BACKOFF_MS = 1_000;

const REMOUNT_SYNC_MISMATCH_ERROR: CrewActionError = {
  code: "CREW_OVERVIEW_SYNC_MISMATCH",
  kind: "network",
  retryable: true,
};

export interface UnreconciledPendingStartMarker {
  readonly attempt: PendingStartState;
  readonly attemptId: number;
  readonly baselineJobId: string | null;
  failedOrStaleAttempts: number;
  inFlightReconcile: boolean;
  lastError: unknown;
  lastReconciledMountEpoch: number;
  pendingCompletedJob: CrewDiagnosisJob | null;
  reconciledAfterSettle: boolean;
  retryTimer: ReturnType<typeof setTimeout> | null;
  startError: unknown;
}

export interface RemountScopeRecord extends ReconcileScopeRecord {
  activeAccountId: string | undefined;
  activeAdapter: CrewApiAdapter | null;
  activeQueryClient: QueryClient | null;
  activeTenantId: string | null;
  mountEpoch: number;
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
    failedOrStaleAttempts: 0,
    inFlightReconcile: false,
    lastError: undefined,
    lastReconciledMountEpoch: -1,
    pendingCompletedJob: null,
    reconciledAfterSettle: false,
    retryTimer: null,
    startError: undefined,
  };
}

export function clearUnreconciledRetryTimer(
  marker: UnreconciledPendingStartMarker | null,
): void {
  if (marker?.retryTimer !== null && marker?.retryTimer !== undefined) {
    clearTimeout(marker.retryTimer);
    marker.retryTimer = null;
  }
}

export function clearUnreconciledPendingStart(
  rec: RemountScopeRecord,
  expectedAttemptId?: number,
): void {
  const marker = rec.unreconciledPendingStart;
  if (!marker) return;
  if (
    expectedAttemptId !== undefined &&
    marker.attemptId !== expectedAttemptId
  ) {
    return;
  }
  clearUnreconciledRetryTimer(marker);
  rec.unreconciledPendingStart = null;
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

function scheduleUnreconciledRetry(
  rec: RemountScopeRecord,
  marker: UnreconciledPendingStartMarker,
  delayMs: number,
  ops: RemountReconcileOps,
): void {
  if (rec.unreconciledPendingStart !== marker) return;
  if (!ops.hasActiveConsumers(rec)) return;
  if (marker.retryTimer !== null) return;
  marker.retryTimer = setTimeout(() => {
    marker.retryTimer = null;
    if (rec.unreconciledPendingStart !== marker) return;
    triggerUnreconciledPendingStartIfNeeded(rec, ops);
  }, delayMs);
}

function settleExhaustedRemountError(
  rec: RemountScopeRecord,
  marker: UnreconciledPendingStartMarker,
  ops: RemountReconcileOps,
): void {
  clearUnreconciledPendingStart(rec, marker.attemptId);
  if (rec.state.phase !== "idle") return;
  const terminalError =
    marker.lastError !== undefined
      ? classifyCrewError(marker.lastError)
      : marker.startError !== undefined
        ? classifyCrewError(marker.startError)
        : REMOUNT_SYNC_MISMATCH_ERROR;
  ops.reconcileOps.settleToFailed(
    rec,
    marker.pendingCompletedJob,
    terminalError,
  );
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
    marker.inFlightReconcile = false;
    return;
  }

  const adapter = rec.activeAdapter;
  const queryClient = rec.activeQueryClient;
  const tenantId = rec.activeTenantId;
  const accountId = rec.activeAccountId;
  const expectedToken = rec.runToken;
  const attemptSettledBeforeGet = marker.attempt.settledFlag;

  let nextBackoffMs: number | null = null;
  const recordFailedOrStaleAttempt = (error?: unknown): void => {
    marker.failedOrStaleAttempts += 1;
    if (error !== undefined) {
      marker.lastError = error;
    }
    if (marker.failedOrStaleAttempts >= MAX_REMOUNT_RECONCILE_ATTEMPTS) {
      settleExhaustedRemountError(rec, marker, ops);
      return;
    }
    nextBackoffMs = REMOUNT_RECONCILE_BACKOFF_MS * marker.failedOrStaleAttempts;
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
      if (ops.hasActiveConsumers(rec)) {
        recordFailedOrStaleAttempt();
      }
      return;
    }
    if (fetched.kind === "error") {
      recordFailedOrStaleAttempt(fetched.error);
      return;
    }
    if (fetched.kind === "busy") {
      recordFailedOrStaleAttempt();
      return;
    }

    const overview = fetched.overview;
    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
    );
    if (isIncomingOverviewStale(rec, cached, overview)) {
      recordFailedOrStaleAttempt();
      return;
    }

    marker.failedOrStaleAttempts = 0;
    marker.lastReconciledMountEpoch = startedMountEpoch;
    if (attemptSettledBeforeGet) {
      marker.reconciledAfterSettle = true;
    }

    // If a direct `completed(S1)` 202 arrived while unmounted and TeamHub
    // already pruned `diagnosis_job` before this remount GET, still promote S1
    // from `overview.active_suggestion` or settle from `recent_suggestions`.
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
        clearUnreconciledPendingStart(rec, marker.attemptId);
        ops.reconcileOps.updateRecordState(rec, {
          cancelling: false,
          completedSeq: rec.state.completedSeq + 1,
          completedSuggestionId: expectedSuggestionId,
          error: null,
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
        clearUnreconciledPendingStart(rec, marker.attemptId);
        ops.reconcileOps.settleToIdle(rec, pendingJob);
        return;
      }
      if (expectedSuggestionId) {
        recordFailedOrStaleAttempt();
        return;
      }
      markTerminalJobConsumed(rec, pendingJob);
      clearUnreconciledPendingStart(rec, marker.attemptId);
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
      if (!rec.cancelledStartAttemptIds.has(marker.attemptId)) {
        recordOwnedStartJobAttempt(
          rec.ownedStartJobAttempts,
          overview.diagnosis_job.job_id,
          marker.attemptId,
        );
      }
      if (completedSuggestionReady) {
        marker.attempt.detachedByForeignHydrate = true;
        clearUnreconciledPendingStart(rec, marker.attemptId);
      }
    } else if (marker.pendingCompletedJob && !foundRealNewJob) {
      recordFailedOrStaleAttempt();
    } else if (
      attemptSettledBeforeGet &&
      !marker.pendingCompletedJob &&
      rec.unreconciledPendingStart === marker
    ) {
      clearUnreconciledPendingStart(rec, marker.attemptId);
    }

    if (rec.runToken === expectedToken && rec.state.phase === "running") {
      ops.reconcileOps.scheduleNextPoll(
        scopeKey,
        expectedToken,
        applied.retryDelayMs,
      );
    }
  } finally {
    marker.inFlightReconcile = false;
    if (
      rec.unreconciledPendingStart === marker &&
      ops.hasActiveConsumers(rec)
    ) {
      if (nextBackoffMs !== null) {
        scheduleUnreconciledRetry(rec, marker, nextBackoffMs, ops);
      } else if (
        rec.mountEpoch !== startedMountEpoch ||
        (marker.attempt.settledFlag && !marker.reconciledAfterSettle)
      ) {
        // Schedule follow-up via timer (never zero-delay synchronous recursion).
        scheduleUnreconciledRetry(rec, marker, 0, ops);
      }
    }
  }
}

export function triggerUnreconciledPendingStartIfNeeded(
  rec: RemountScopeRecord,
  ops: RemountReconcileOps,
): void {
  const marker = rec.unreconciledPendingStart;
  if (
    !marker ||
    marker.inFlightReconcile ||
    marker.retryTimer !== null ||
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
  if (marker.failedOrStaleAttempts >= MAX_REMOUNT_RECONCILE_ATTEMPTS) {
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
  marker.inFlightReconcile = true;
  void reconcileUnreconciledPendingStart(
    rec.state.scopeKey,
    marker,
    rec.mountEpoch,
    ops,
  );
}
