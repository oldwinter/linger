import type { QueryClient } from "@tanstack/react-query";

import { TeamHubError } from "@/features/teamhub/teamhub-client";

import {
  canAdoptRunningJob,
  crewOverviewQueryKey,
  isIncomingOverviewStale,
  isJobAlreadyTerminated,
  isJobSettledOrSuperseded,
  isLocalJobId,
  isOlderJobStart,
  isRunningJobRegressed,
  isTerminalJobStatus,
  markJobSuperseded,
  markTerminalJobConsumed,
  patchOverviewDiagnosisJobIfFresh,
  writeOverviewCacheIfFresh,
} from "./crew-diagnosis-freshness";
import {
  applyOverviewJobUpdate,
  beginSyncTarget,
  CANCEL_UNCONFIRMED_ERROR,
  clearCancellingFlagIfSet,
  clearPendingCancelIntentForIntent,
  clearPendingCompletedSyncJob,
  clearSyncState,
  isPollingEligibleRunningServerJob,
  jobSyncTargetKey,
  recordPendingCompletedSyncJob,
  retireDeliveredCompletedJob,
  settleTerminalServerJob,
  type DiagnosisCancelOptions,
  type DiagnosisReconcileOps,
  type PendingCancelIntent,
  type PendingStartState,
  type ReconcileScopeRecord,
} from "./crew-diagnosis-reconcile";
import {
  normalizeSelectedLifeAreas,
  type CrewActionError,
  type CrewDiagnoseResponse,
  type CrewDiagnosisJob,
  type CrewOverview,
} from "./crew-model";
import {
  classifyCrewDiagnosisJobError,
  classifyCrewError,
  type CrewApiAdapter,
} from "./crew-transport";

export function classifyCancelRequestError(error: unknown): CrewActionError {
  if (error instanceof TeamHubError && error.status === 404) {
    return {
      code: "CREW_CANCEL_UNSUPPORTED",
      kind: "unknown",
      retryable: false,
    };
  }
  const classified = classifyCrewError(error);
  return { ...classified, code: classified.code ?? "CREW_CANCEL_FAILED" };
}

/**
 * Reconciles with live server overview when a 202 Accepted response fails or
 * drops while the user already requested cancel (F3 + R4-P1 + P2-3 + R5-P2-3).
 * Never guesses or auto-cancels any server job from overview, never silently
 * settles to idle without server confirmation, surfaces an explicit
 * unconfirmed-cancel error immediately, and clears cancel guards + `cancelling`
 * BEFORE scheduling follow-up polls or unified sync retries.
 */
export async function reconcilePendingCancelAfterStartError(
  rec: ReconcileScopeRecord,
  cancelIntent: PendingCancelIntent,
  expectedToken: number,
  ops: DiagnosisReconcileOps,
): Promise<void> {
  // Pillar 1 (R7 I1): strict attempt ownership — exit silently when superseded.
  if (cancelIntent.startAttemptId !== rec.latestStartAttemptId) {
    return;
  }
  const { accountId, adapter, queryClient, tenantId } =
    cancelIntent.cancelOptions;
  const scopeKey = rec.state.scopeKey;
  cancelIntent.reconcilingAfterStartError = true;

  ops.updateRecordState(rec, {
    cancelling: true,
    error: CANCEL_UNCONFIRMED_ERROR,
    phase: "running",
  });

  const releaseCancelGuard = () => {
    cancelIntent.reconcilingAfterStartError = false;
    if (cancelIntent.startAttemptId !== rec.latestStartAttemptId) {
      return;
    }
    rec.cancelledStartAttemptIds.delete(cancelIntent.startAttemptId);
    if (
      rec.pendingCancelIntentsByAttempt.get(cancelIntent.startAttemptId) ===
      cancelIntent
    ) {
      rec.pendingCancelIntentsByAttempt.delete(cancelIntent.startAttemptId);
    }
    if (rec.pendingCancelIntent === cancelIntent) {
      rec.pendingCancelIntent = null;
    }
  };

  try {
    const fetched = await ops.fetchOverviewSingleFlight(
      rec,
      adapter,
      tenantId,
      expectedToken,
      { isCancelReconcile: true, waitForInFlight: true },
    );
    if (
      rec.runToken !== expectedToken ||
      fetched.kind === "aborted" ||
      cancelIntent.startAttemptId !== rec.latestStartAttemptId
    ) {
      return;
    }

    if (fetched.kind === "busy" || fetched.kind === "error") {
      releaseCancelGuard();
      ops.settleToFailed(rec, null, CANCEL_UNCONFIRMED_ERROR);
      return;
    }

    const overview = fetched.overview;
    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
    );
    const serverJob = overview.diagnosis_job;
    if (
      !serverJob ||
      serverJob.job_id === cancelIntent.baselineJobId ||
      rec.consumedTerminalJobIds.has(serverJob.job_id) ||
      rec.supersededJobIds.has(serverJob.job_id)
    ) {
      if (!isIncomingOverviewStale(rec, cached, overview)) {
        writeOverviewCacheIfFresh(
          queryClient,
          tenantId,
          accountId,
          overview,
          rec,
        );
      }
      releaseCancelGuard();
      ops.settleToFailed(rec, null, CANCEL_UNCONFIRMED_ERROR);
      return;
    }

    if (isIncomingOverviewStale(rec, cached, overview)) {
      releaseCancelGuard();
      if (cached) {
        const applied = applyOverviewJobUpdate(
          rec,
          cached,
          {
            expectedToken,
            flightId: fetched.physicalFlightId,
            source: "reconcile",
          },
          ops,
        );
        if (rec.runToken === expectedToken && rec.state.phase === "running") {
          ops.updateRecordState(rec, {
            cancelling: false,
            error:
              rec.state.job?.status === "completed"
                ? null
                : CANCEL_UNCONFIRMED_ERROR,
          });
          if (isPollingEligibleRunningServerJob(rec)) {
            ops.scheduleNextPoll(scopeKey, expectedToken, applied.retryDelayMs);
          }
        } else if (
          rec.runToken === expectedToken &&
          rec.state.phase === "idle"
        ) {
          ops.settleToFailed(rec, null, CANCEL_UNCONFIRMED_ERROR);
        }
      } else {
        ops.settleToFailed(rec, null, CANCEL_UNCONFIRMED_ERROR);
      }
      return;
    }

    if (serverJob.status === "running") {
      if (!canAdoptRunningJob(rec, serverJob)) {
        releaseCancelGuard();
        ops.settleToFailed(rec, null, CANCEL_UNCONFIRMED_ERROR);
        return;
      }
      writeOverviewCacheIfFresh(
        queryClient,
        tenantId,
        accountId,
        overview,
        rec,
      );
      ops.writeTrackedSessionJobId(scopeKey, serverJob.job_id);
      const lens = serverJob.template_lens;
      const focusAreas = normalizeSelectedLifeAreas(serverJob.focus_areas);
      // Clear cancel guards & cancelling flag BEFORE scheduling next poll.
      releaseCancelGuard();
      ops.updateRecordState(rec, {
        activeFocusAreas: focusAreas,
        activeLens: lens,
        cancelling: false,
        completedSuggestionId: null,
        error: CANCEL_UNCONFIRMED_ERROR,
        explicitTemplateSelected: lens !== "auto",
        job: serverJob,
        phase: "running",
      });
      ops.scheduleNextPoll(scopeKey, expectedToken);
      return;
    }

    releaseCancelGuard();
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
      },
      ops,
    );
    if (rec.runToken === expectedToken && rec.state.phase === "running") {
      if (rec.state.cancelling) {
        ops.updateRecordState(rec, { cancelling: false });
      }
      if (isPollingEligibleRunningServerJob(rec)) {
        ops.scheduleNextPoll(scopeKey, expectedToken, applied.retryDelayMs);
      }
    }
  } finally {
    releaseCancelGuard();
    cancelIntent.resolveSettled();
  }
}

/**
 * Cancels a delayed 202 job J1 whose start attempt was detached by foreign
 * hydration J2 while still the latest local attempt. Strictly exits silently if
 * a newer local start attempt superseded this attempt (Pillar 1 / R7 I1).
 */
export async function cancelDetachedServerJob(
  rec: ReconcileScopeRecord,
  cancelIntent: PendingCancelIntent,
  serverJob: CrewDiagnosisJob,
  ops: DiagnosisReconcileOps,
): Promise<void> {
  // Pillar 1 (R7 I1): pure no-op when superseded by a newer local attempt.
  if (cancelIntent.startAttemptId !== rec.latestStartAttemptId) {
    return;
  }

  const { accountId, adapter, queryClient, tenantId } =
    cancelIntent.cancelOptions;
  const scopeKey = rec.state.scopeKey;

  try {
    // Invariant (R5-P2-1): verify terminal/consumed state BEFORE any `running`
    // state write or server cancel call so a late running 202 can never revert
    // `ready` or `idle` (post-cancel) back into a stalled `running` phase.
    if (isJobAlreadyTerminated(rec, serverJob.job_id)) {
      return;
    }

    const isLatestStartAttempt =
      cancelIntent.startAttemptId === rec.latestStartAttemptId &&
      rec.pendingStart === null;
    const currentServerJob =
      rec.state.job && !isLocalJobId(rec.state.job.job_id)
        ? rec.state.job
        : null;

    if (isTerminalJobStatus(serverJob.status)) {
      if (
        isLatestStartAttempt &&
        currentServerJob &&
        isOlderJobStart(currentServerJob, serverJob)
      ) {
        markJobSuperseded(rec, currentServerJob.job_id);
        rec.runToken += 1;
        if (rec.pendingCancelIntent === cancelIntent) {
          rec.pendingCancelIntent = null;
        }
        await settleTerminalServerJob(
          rec,
          adapter,
          queryClient,
          tenantId,
          accountId,
          serverJob,
          rec.runToken,
          ops,
        );
        return;
      }
      // Pillar 3 (R7 I4): never add an undelivered completed job to
      // consumedTerminalJobIds; mark superseded instead.
      if (serverJob.status === "completed") {
        markJobSuperseded(rec, serverJob.job_id);
      } else {
        markTerminalJobConsumed(rec, serverJob);
      }
      return;
    }

    // Only adopt J1 into active UI if NO newer start attempt exists, J1 is not
    // already superseded, and J1 matches or started after current job.
    if (
      isLatestStartAttempt &&
      !rec.supersededJobIds.has(serverJob.job_id) &&
      (!currentServerJob ||
        currentServerJob.job_id === serverJob.job_id ||
        isOlderJobStart(currentServerJob, serverJob))
    ) {
      if (currentServerJob && currentServerJob.job_id !== serverJob.job_id) {
        markJobSuperseded(rec, currentServerJob.job_id);
      }
      const jobToAdopt =
        currentServerJob &&
        currentServerJob.job_id === serverJob.job_id &&
        currentServerJob.status === "running" &&
        isRunningJobRegressed(currentServerJob, serverJob)
          ? currentServerJob
          : serverJob;
      rec.runToken += 1;
      const adoptedToken = rec.runToken;
      if (rec.pendingCancelIntent === cancelIntent) {
        rec.pendingCancelIntent = null;
      }
      ops.writeTrackedSessionJobId(scopeKey, serverJob.job_id);
      ops.updateRecordState(rec, {
        cancelling: true,
        error: null,
        job: jobToAdopt,
        phase: "running",
      });
      await executeServerCancel(
        rec,
        cancelIntent.cancelOptions,
        serverJob.job_id,
        ops,
        adoptedToken,
      );
      return;
    }

    // Another job (J2) owns the scope: send a targeted cancel for J1 ONLY
    // without touching J2 state or polling.
    if (!adapter.cancelDiagnosis) return;
    try {
      const res = await adapter.cancelDiagnosis(tenantId, {
        job_id: serverJob.job_id,
      });
      if (cancelIntent.startAttemptId !== rec.latestStartAttemptId) {
        return;
      }
      if (res.cancelled) {
        const consumedJob =
          res.diagnosis_job &&
          res.diagnosis_job.job_id === serverJob.job_id &&
          isTerminalJobStatus(res.diagnosis_job.status) &&
          res.diagnosis_job.status !== "completed"
            ? res.diagnosis_job
            : { job_id: serverJob.job_id, status: "cancelled" as const };
        markTerminalJobConsumed(rec, consumedJob);
        return;
      }
      const latestJob = res.diagnosis_job;
      if (latestJob) {
        if (latestJob.job_id !== serverJob.job_id) {
          markJobSuperseded(rec, serverJob.job_id);
          patchOverviewDiagnosisJobIfFresh(
            queryClient,
            tenantId,
            accountId,
            latestJob,
            undefined,
            rec,
          );
          if (
            isTerminalJobStatus(latestJob.status) &&
            rec.state.job?.job_id === latestJob.job_id &&
            rec.state.phase === "running"
          ) {
            await settleTerminalServerJob(
              rec,
              adapter,
              queryClient,
              tenantId,
              accountId,
              latestJob,
              rec.runToken,
              ops,
            );
          }
          return;
        }
        if (isTerminalJobStatus(latestJob.status)) {
          if (latestJob.status === "completed") {
            markJobSuperseded(rec, latestJob.job_id);
          } else {
            markTerminalJobConsumed(rec, latestJob);
          }
          return;
        }
        if (
          cancelIntent.startAttemptId !== rec.latestStartAttemptId ||
          rec.pendingStart !== null
        ) {
          return;
        }
        // Server confirms J1 is actually the active running job despite timestamps.
        if (
          rec.state.job &&
          !isLocalJobId(rec.state.job.job_id) &&
          rec.state.job.job_id !== serverJob.job_id
        ) {
          markJobSuperseded(rec, rec.state.job.job_id);
        }
        rec.runToken += 1;
        const adoptToken = rec.runToken;
        if (rec.pendingCancelIntent === cancelIntent) {
          rec.pendingCancelIntent = null;
        }
        ops.writeTrackedSessionJobId(scopeKey, latestJob.job_id);
        ops.updateRecordState(rec, {
          cancelling: false,
          error: CANCEL_UNCONFIRMED_ERROR,
          job: latestJob,
          phase: "running",
        });
        ops.scheduleNextPoll(scopeKey, adoptToken);
      }
    } catch {
      // J2 already owns the scope; do not corrupt active state on a late J1
      // cancel transport error.
    }
  } finally {
    if (cancelIntent.startAttemptId === rec.latestStartAttemptId) {
      rec.cancelledStartAttemptIds.delete(cancelIntent.startAttemptId);
      clearPendingCancelIntentForIntent(rec, cancelIntent);
    } else {
      cancelIntent.resolveSettled();
    }
  }
}

export async function executeServerCancel(
  rec: ReconcileScopeRecord,
  options: DiagnosisCancelOptions,
  serverJobId: string,
  ops: DiagnosisReconcileOps,
  existingToken?: number,
): Promise<void> {
  const { accountId, adapter, queryClient, tenantId } = options;
  const scopeKey = rec.state.scopeKey;

  if (isJobSettledOrSuperseded(rec, serverJobId)) {
    clearCancellingFlagIfSet(rec, ops);
    return;
  }

  // Ensure any pre-202 local cancel lock is cleared before we run server cancel
  // so follow-up scheduleNextPoll calls on cancelled=false or errors are never
  // blocked by stale pendingCancelIntent (R4-P2).
  if (rec.pendingCancelIntent !== null) {
    rec.pendingCancelIntent = null;
  }

  ops.invalidateActivePoll(rec);
  ops.clearNoticeTimer(rec);
  if (existingToken === undefined) {
    rec.runToken += 1;
  }
  const cancelToken = rec.runToken;

  ops.updateRecordState(rec, {
    cancelling: true,
    error: null,
    minimizedNotice: false,
  });

  if (!adapter.cancelDiagnosis) {
    if (isJobSettledOrSuperseded(rec, serverJobId)) {
      clearCancellingFlagIfSet(rec, ops);
      return;
    }
    ops.updateRecordState(rec, {
      cancelling: false,
      error: {
        code: "CREW_CANCEL_UNSUPPORTED",
        kind: "unknown",
        retryable: false,
      },
      phase: "running",
    });
    if (isPollingEligibleRunningServerJob(rec)) {
      ops.scheduleNextPoll(scopeKey, cancelToken);
    }
    return;
  }

  try {
    const res = await adapter.cancelDiagnosis(tenantId, {
      job_id: serverJobId,
    });
    if (rec.runToken !== cancelToken) return;
    if (isJobSettledOrSuperseded(rec, serverJobId)) {
      clearCancellingFlagIfSet(rec, ops);
      if (isPollingEligibleRunningServerJob(rec)) {
        ops.scheduleNextPoll(scopeKey, cancelToken);
      }
      return;
    }

    if (res.diagnosis_job !== undefined) {
      patchOverviewDiagnosisJobIfFresh(
        queryClient,
        tenantId,
        accountId,
        res.diagnosis_job,
        undefined,
        rec,
      );
    }

    if (res.cancelled) {
      const terminalJob =
        res.diagnosis_job &&
        res.diagnosis_job.job_id === serverJobId &&
        isTerminalJobStatus(res.diagnosis_job.status) &&
        res.diagnosis_job.status !== "completed"
          ? res.diagnosis_job
          : { job_id: serverJobId, status: "cancelled" as const };
      markTerminalJobConsumed(rec, terminalJob);
      ops.settleToIdle(rec, res.diagnosis_job ?? null);
      return;
    }

    const latestJob = res.diagnosis_job;
    if (latestJob) {
      if (latestJob.job_id !== serverJobId) {
        markJobSuperseded(rec, serverJobId);
      }
      if (isJobSettledOrSuperseded(rec, latestJob.job_id, latestJob)) {
        clearCancellingFlagIfSet(rec, ops);
        if (isPollingEligibleRunningServerJob(rec)) {
          ops.scheduleNextPoll(scopeKey, cancelToken);
        }
        return;
      }
      if (isTerminalJobStatus(latestJob.status)) {
        await settleTerminalServerJob(
          rec,
          adapter,
          queryClient,
          tenantId,
          accountId,
          latestJob,
          cancelToken,
          ops,
        );
        return;
      }
      if (!canAdoptRunningJob(rec, latestJob)) {
        clearCancellingFlagIfSet(rec, ops);
        if (isPollingEligibleRunningServerJob(rec)) {
          ops.scheduleNextPoll(scopeKey, cancelToken);
        }
        return;
      }
      ops.writeTrackedSessionJobId(scopeKey, latestJob.job_id);
      ops.updateRecordState(rec, {
        cancelling: false,
        error: null,
        job: latestJob,
        phase: "running",
      });
      ops.scheduleNextPoll(scopeKey, cancelToken, ops.shortRetryDelayMs());
      return;
    }

    const fetched = await ops.fetchOverviewSingleFlight(
      rec,
      adapter,
      tenantId,
      cancelToken,
    );
    if (rec.runToken !== cancelToken) return;
    if (isJobSettledOrSuperseded(rec, serverJobId)) {
      clearCancellingFlagIfSet(rec, ops);
      if (isPollingEligibleRunningServerJob(rec)) {
        ops.scheduleNextPoll(scopeKey, cancelToken);
      }
      return;
    }
    if (fetched.kind === "aborted") {
      clearCancellingFlagIfSet(rec, ops);
      if (isPollingEligibleRunningServerJob(rec)) {
        ops.scheduleNextPoll(scopeKey, cancelToken);
      }
      return;
    }
    if (fetched.kind === "busy") {
      ops.updateRecordState(rec, { cancelling: false });
      if (isPollingEligibleRunningServerJob(rec)) {
        ops.scheduleNextPoll(scopeKey, cancelToken, 0);
      }
      return;
    }
    if (fetched.kind === "error") {
      ops.updateRecordState(rec, {
        cancelling: false,
        error: classifyCancelRequestError(fetched.error),
        phase: "running",
      });
      if (isPollingEligibleRunningServerJob(rec)) {
        ops.scheduleNextPoll(scopeKey, cancelToken);
      }
      return;
    }

    const freshOverview = fetched.overview;
    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
    );
    if (isIncomingOverviewStale(rec, cached, freshOverview)) {
      clearCancellingFlagIfSet(rec, ops);
      if (isPollingEligibleRunningServerJob(rec)) {
        ops.scheduleNextPoll(scopeKey, cancelToken);
      }
      return;
    }
    if (!freshOverview.diagnosis_job) {
      writeOverviewCacheIfFresh(
        queryClient,
        tenantId,
        accountId,
        freshOverview,
        rec,
      );
      markTerminalJobConsumed(rec, {
        job_id: serverJobId,
        status: "cancelled",
      });
      ops.settleToIdle(rec, null);
      return;
    }
    if (freshOverview.diagnosis_job.status === "running") {
      if (!canAdoptRunningJob(rec, freshOverview.diagnosis_job)) {
        clearCancellingFlagIfSet(rec, ops);
        if (isPollingEligibleRunningServerJob(rec)) {
          ops.scheduleNextPoll(scopeKey, cancelToken);
        }
        return;
      }
      writeOverviewCacheIfFresh(
        queryClient,
        tenantId,
        accountId,
        freshOverview,
        rec,
      );
      ops.writeTrackedSessionJobId(
        scopeKey,
        freshOverview.diagnosis_job.job_id,
      );
      ops.updateRecordState(rec, {
        cancelling: false,
        error: { code: "CREW_CANCEL_FAILED", kind: "network", retryable: true },
        job: freshOverview.diagnosis_job,
        phase: "running",
      });
      ops.scheduleNextPoll(scopeKey, cancelToken);
      return;
    }
    const applied = applyOverviewJobUpdate(
      rec,
      freshOverview,
      {
        expectedToken: cancelToken,
        flightId: fetched.physicalFlightId,
        onAcceptWriteCache: () => {
          writeOverviewCacheIfFresh(
            queryClient,
            tenantId,
            accountId,
            freshOverview,
            rec,
          );
        },
        source: "reconcile",
      },
      ops,
    );
    if (rec.runToken === cancelToken && rec.state.phase === "running") {
      if (rec.state.cancelling) {
        ops.updateRecordState(rec, { cancelling: false });
      }
      if (isPollingEligibleRunningServerJob(rec)) {
        ops.scheduleNextPoll(scopeKey, cancelToken, applied.retryDelayMs);
      }
    }
  } catch (error) {
    if (rec.runToken !== cancelToken) return;
    if (isJobSettledOrSuperseded(rec, serverJobId)) {
      clearCancellingFlagIfSet(rec, ops);
      if (isPollingEligibleRunningServerJob(rec)) {
        ops.scheduleNextPoll(scopeKey, cancelToken);
      }
      return;
    }
    ops.updateRecordState(rec, {
      cancelling: false,
      error: classifyCancelRequestError(error),
      phase: "running",
    });
    if (isPollingEligibleRunningServerJob(rec)) {
      ops.scheduleNextPoll(scopeKey, cancelToken);
    }
  }
}

export async function settleAcceptedStartDiagnosis(
  rec: ReconcileScopeRecord,
  input: {
    readonly accountId: string | undefined;
    readonly adapter: CrewApiAdapter;
    readonly adoptToken: number;
    readonly attemptId: number;
    readonly clearUnreconciledIfAttempt: (
      attemptId: number,
      resetBackoff?: boolean,
    ) => void;
    readonly crewStateVersion: number | undefined;
    readonly hasActiveConsumers: boolean;
    readonly isCancelledAttempt: boolean;
    readonly isRecoverableUnmountedStart: boolean;
    readonly pendingHandle: PendingStartState;
    readonly previousServerJobId: string | null;
    readonly queryClient: QueryClient;
    readonly serverJob: CrewDiagnosisJob;
    readonly tenantId: string;
  },
  ops: DiagnosisReconcileOps,
): Promise<void> {
  const {
    accountId,
    adapter,
    adoptToken,
    attemptId,
    clearUnreconciledIfAttempt,
    crewStateVersion,
    hasActiveConsumers,
    isCancelledAttempt,
    isRecoverableUnmountedStart,
    pendingHandle,
    previousServerJobId,
    queryClient,
    serverJob,
    tenantId,
  } = input;
  const scopeKey = rec.state.scopeKey;

  // Invariant (R5-P2-1): check terminal/consumed/superseded BEFORE mutating any
  // record state, superseded set, or QueryClient cache.
  if (
    isJobAlreadyTerminated(rec, serverJob.job_id) ||
    isJobSettledOrSuperseded(rec, serverJob.job_id, serverJob) ||
    (!isTerminalJobStatus(serverJob.status) &&
      !canAdoptRunningJob(rec, serverJob))
  ) {
    clearUnreconciledIfAttempt(attemptId, rec.pendingCompletedSyncJob === null);
    rec.cancelledStartAttemptIds.delete(attemptId);
    clearPendingCancelIntentForIntent(rec, pendingHandle.cancelIntent);
    return;
  }

  if (previousServerJobId && previousServerJobId !== serverJob.job_id) {
    markJobSuperseded(rec, previousServerJobId);
  }
  const currentServerJobId =
    rec.state.job && !isLocalJobId(rec.state.job.job_id)
      ? rec.state.job.job_id
      : null;
  if (currentServerJobId && currentServerJobId !== serverJob.job_id) {
    markJobSuperseded(rec, currentServerJobId);
  }

  patchOverviewDiagnosisJobIfFresh(
    queryClient,
    tenantId,
    accountId,
    serverJob,
    crewStateVersion,
    rec,
  );

  if (isTerminalJobStatus(serverJob.status)) {
    // Pillar 1 #3 (R7 P2 #7): pre-202 probe exhaustion MUST NEVER drop a late
    // real 202 server job! Transition cleanly from `unsettled:${attemptId}` to
    // concrete target `job:${serverJob.job_id}` with a fresh retry budget.
    if (isRecoverableUnmountedStart && !hasActiveConsumers) {
      clearUnreconciledIfAttempt(attemptId, false);
      if (serverJob.status === "completed" && serverJob.suggestion_id?.trim()) {
        beginSyncTarget(rec, jobSyncTargetKey(serverJob.job_id));
        recordPendingCompletedSyncJob(rec, serverJob, {
          lastReconciledMountEpoch: -1,
        });
        return;
      }
      clearPendingCompletedSyncJob(rec);
      clearSyncState(rec, { resetBackoff: true });
      if (serverJob.status === "cancelled") {
        markTerminalJobConsumed(rec, serverJob);
        ops.settleToIdle(rec, serverJob);
      } else if (serverJob.status === "failed") {
        markTerminalJobConsumed(rec, serverJob);
        ops.settleToFailed(
          rec,
          serverJob,
          classifyCrewDiagnosisJobError(
            serverJob.error_code,
            serverJob.error_message,
          ),
        );
      } else {
        ops.settleToIdle(rec, serverJob);
      }
      return;
    }

    clearUnreconciledIfAttempt(attemptId, true);
    const cancelIntent = pendingHandle.cancelIntent;
    if (cancelIntent) {
      if (rec.pendingCancelIntent === cancelIntent) {
        rec.pendingCancelIntent = null;
      }
      if (
        rec.pendingCancelIntentsByAttempt.get(cancelIntent.startAttemptId) ===
        cancelIntent
      ) {
        rec.pendingCancelIntentsByAttempt.delete(cancelIntent.startAttemptId);
      }
    }
    rec.cancelledStartAttemptIds.delete(attemptId);
    try {
      await settleTerminalServerJob(
        rec,
        adapter,
        queryClient,
        tenantId,
        accountId,
        serverJob,
        adoptToken,
        ops,
      );
    } finally {
      cancelIntent?.resolveSettled();
    }
    return;
  }

  clearUnreconciledIfAttempt(attemptId, true);
  clearPendingCompletedSyncJob(rec);
  clearSyncState(rec, { resetBackoff: true });
  ops.writeTrackedSessionJobId(scopeKey, serverJob.job_id);
  if (isCancelledAttempt) {
    const cancelIntent = pendingHandle.cancelIntent;
    // Clear scope-level pendingCancelIntent BEFORE executeServerCancel so
    // cancelled=false or cancel errors immediately scheduleNextPoll (R4-P2).
    if (cancelIntent) {
      if (rec.pendingCancelIntent === cancelIntent) {
        rec.pendingCancelIntent = null;
      }
      if (
        rec.pendingCancelIntentsByAttempt.get(cancelIntent.startAttemptId) ===
        cancelIntent
      ) {
        rec.pendingCancelIntentsByAttempt.delete(cancelIntent.startAttemptId);
      }
    }
    ops.updateRecordState(rec, {
      cancelling: true,
      error: null,
      job: serverJob,
      phase: "running",
    });
    try {
      await executeServerCancel(
        rec,
        cancelIntent?.cancelOptions ?? {
          accountId,
          adapter,
          queryClient,
          tenantId,
        },
        serverJob.job_id,
        ops,
        adoptToken,
      );
    } finally {
      rec.cancelledStartAttemptIds.delete(attemptId);
      cancelIntent?.resolveSettled();
    }
    return;
  }

  ops.updateRecordState(rec, {
    cancelling: false,
    error: null,
    job: serverJob,
    phase: "running",
  });
  ops.scheduleNextPoll(scopeKey, adoptToken);
}

export function settleSyncCompletedStartDiagnosis(
  rec: ReconcileScopeRecord,
  input: {
    readonly accountId: string | undefined;
    readonly attemptId: number;
    readonly clearUnreconciledIfAttempt: (attemptId: number) => void;
    readonly optimisticJob: CrewDiagnosisJob;
    readonly pendingHandle: PendingStartState;
    readonly queryClient: QueryClient;
    readonly response: CrewDiagnoseResponse;
    readonly tenantId: string;
  },
  ops: DiagnosisReconcileOps,
): void {
  const {
    accountId,
    attemptId,
    clearUnreconciledIfAttempt,
    optimisticJob,
    pendingHandle,
    queryClient,
    response,
    tenantId,
  } = input;
  clearUnreconciledIfAttempt(attemptId);
  rec.cancelledStartAttemptIds.delete(attemptId);
  clearPendingCancelIntentForIntent(rec, pendingHandle.cancelIntent);
  const completedJob: CrewDiagnosisJob = {
    ...optimisticJob,
    stage: "saving_suggestion",
    status: "completed",
    suggestion_id: response.suggestion.id,
    updated_at: new Date().toISOString(),
  };
  retireDeliveredCompletedJob(
    rec,
    {
      job: completedJob,
      onAcceptWriteCache: () => {
        queryClient.setQueryData<CrewOverview | undefined>(
          crewOverviewQueryKey(tenantId, accountId),
          (current) =>
            current
              ? {
                  ...current,
                  active_suggestion: response.suggestion,
                  crew_state_version: response.crew_state_version,
                  diagnosis_job: completedJob,
                }
              : current,
        );
      },
      suggestionId: response.suggestion.id,
    },
    ops,
  );
}
