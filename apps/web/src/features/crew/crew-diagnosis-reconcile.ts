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
  | { readonly kind: "aborted" }
  | { readonly kind: "busy" }
  | { readonly kind: "ok"; readonly overview: CrewOverview }
  | { readonly kind: "error"; readonly error: unknown };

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
  readonly job: CrewDiagnosisJob;
  readonly jobId: string;
  lastReconciledMountEpoch: number;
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
  missingJobPolls: number;
  completedSyncJobId: string | null;
  completedSyncRetries: number;
  pendingStart: PendingStartState | null;
  pendingCancelIntent: PendingCancelIntent | null;
  pendingCompletedSyncJob: PendingCompletedSyncJob | null;
  remountReconcileAttempts: number;
  remountReconcileNextAllowedAt: number;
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
      readonly waitForInFlight?: boolean;
    },
  ) => Promise<SingleFlightOverviewResult>;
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
  readonly updateRecordState: (
    rec: ReconcileScopeRecord,
    patch: Partial<DiagnosisScopeStateShape>,
  ) => void;
  readonly writeTrackedSessionJobId: (
    scopeKey: string,
    jobId: string | null,
  ) => void;
}

export const MAX_REMOUNT_RECONCILE_ATTEMPTS = 3;
export const REMOUNT_RECONCILE_BACKOFF_MS = 1_000;

const COMPLETED_SYNC_RETRY_MAX = 3;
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

export function recordPendingCompletedSyncJob(
  rec: ReconcileScopeRecord,
  job: CrewDiagnosisJob | null | undefined,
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
  rec.pendingCompletedSyncJob = {
    job,
    jobId: job.job_id,
    lastReconciledMountEpoch: rec.mountEpoch,
    suggestionId,
  };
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

export function clearPendingCancelIntent(
  rec: ReconcileScopeRecord,
  intent?: PendingCancelIntent | null,
): void {
  const target = intent ?? rec.pendingCancelIntent;
  if (!target) return;
  if (rec.pendingCancelIntent === target) {
    rec.pendingCancelIntent = null;
  }
  target.resolveSettled();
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
 * Applies an overview snapshot's `diagnosis_job` state to the per-scope record.
 * Enforces monotonic freshness before cache writes (F1), cross-tab replacement
 * adoption (F2), per-response missing-job/sync-retry counting (F1), real server
 * job supersession over hanging `local_*` placeholders (F6), cancel-flag
 * release on terminal suggestion-sync retries (R5-P2-3), and never consuming a
 * `completed(suggestion_id)` job before its suggestion exists in overview
 * (R5-P2-5).
 */
export function applyOverviewJobUpdate(
  rec: ReconcileScopeRecord,
  overview: CrewOverview,
  options: {
    readonly expectedToken?: number;
    readonly onAcceptWriteCache?: () => void;
    readonly promoteFromUnreconciledStart?: boolean;
    readonly source: OverviewUpdateSource;
    readonly unreconciledStartBaselineJobId?: string | null;
  },
  ops: DiagnosisReconcileOps,
): OverviewApplyOutcome {
  const {
    expectedToken,
    onAcceptWriteCache,
    promoteFromUnreconciledStart = false,
    source,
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
    const pendingCompleted =
      current.phase === "running" &&
      current.job &&
      !isLocalJobId(current.job.job_id) &&
      current.job.status === "completed" &&
      current.job.suggestion_id?.trim()
        ? {
            job: current.job,
            jobId: current.job.job_id,
            suggestionId: current.job.suggestion_id.trim(),
          }
        : (current.phase === "failed" || current.phase === "running") &&
            rec.pendingCompletedSyncJob &&
            !rec.consumedTerminalJobIds.has(
              rec.pendingCompletedSyncJob.jobId,
            ) &&
            !rec.supersededJobIds.has(rec.pendingCompletedSyncJob.jobId)
          ? rec.pendingCompletedSyncJob
          : null;

    if (pendingCompleted) {
      if (overview.active_suggestion?.id === pendingCompleted.suggestionId) {
        ops.clearPollTimer(rec);
        rec.completedSyncJobId = null;
        rec.completedSyncRetries = 0;
        rec.missingJobPolls = 0;
        clearPendingCompletedSyncJob(rec);
        rec.remountReconcileAttempts = 0;
        rec.remountReconcileNextAllowedAt = 0;
        onAcceptWriteCache?.();
        markTerminalJobConsumed(rec, pendingCompleted.job);
        ops.writeTrackedSessionJobId(current.scopeKey, null);
        const lens = pendingCompleted.job.template_lens;
        const focusAreas = normalizeSelectedLifeAreas(
          pendingCompleted.job.focus_areas,
        );
        ops.updateRecordState(rec, {
          activeFocusAreas:
            current.phase === "failed" ? focusAreas : current.activeFocusAreas,
          activeLens: current.phase === "failed" ? lens : current.activeLens,
          cancelling: false,
          completedSeq: current.completedSeq + 1,
          completedSuggestionId: pendingCompleted.suggestionId,
          error: null,
          explicitTemplateSelected:
            current.phase === "failed"
              ? lens !== "auto"
              : current.explicitTemplateSelected,
          job: pendingCompleted.job,
          minimizedNotice: false,
          phase: current.dialogOpen ? "idle" : "ready",
        });
        return { accepted: true, advanced: true, retryDelayMs: undefined };
      }
      if (
        overview.recent_suggestions.some(
          (s) =>
            s.id === pendingCompleted.suggestionId &&
            isTerminalSuggestionStatus(s.status),
        )
      ) {
        rec.completedSyncJobId = null;
        rec.completedSyncRetries = 0;
        rec.missingJobPolls = 0;
        clearPendingCompletedSyncJob(rec);
        rec.remountReconcileAttempts = 0;
        rec.remountReconcileNextAllowedAt = 0;
        onAcceptWriteCache?.();
        markTerminalJobConsumed(rec, pendingCompleted.job);
        ops.settleToIdle(rec, pendingCompleted.job);
        return { accepted: true, advanced: true, retryDelayMs: undefined };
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

      // Invariant (F1): only independent poll responses increment missingJobPolls;
      // React Query cache re-hydrations from CrewShellHost/Dialog must never
      // double-count a single GET response.
      if (source !== "poll") {
        return { accepted: false, advanced: false, retryDelayMs: undefined };
      }

      const isPendingCompletedSuggestion = Boolean(
        !isLocalJobId(current.job.job_id) &&
        current.job.status === "completed" &&
        current.job.suggestion_id?.trim(),
      );

      rec.missingJobPolls += 1;
      if (isPendingCompletedSuggestion) {
        if (rec.completedSyncJobId !== current.job.job_id) {
          rec.completedSyncJobId = current.job.job_id;
          rec.completedSyncRetries = 0;
        }
        rec.completedSyncRetries += 1;
        // Invariant (R6-P2-5): never silently settle to `idle` or consume a
        // completed(S1) job when TeamHub pruned diagnosis_job before S1 synced;
        // settle to explicit sync `failed` and keep `pendingCompletedSyncJob`.
        if (
          rec.missingJobPolls >= MAX_MISSING_JOB_POLLS ||
          rec.completedSyncRetries > COMPLETED_SYNC_RETRY_MAX
        ) {
          rec.missingJobPolls = 0;
          rec.completedSyncJobId = null;
          rec.completedSyncRetries = 0;
          onAcceptWriteCache?.();
          recordPendingCompletedSyncJob(rec, current.job);
          rec.remountReconcileAttempts = MAX_REMOUNT_RECONCILE_ATTEMPTS;
          rec.remountReconcileNextAllowedAt = Math.max(
            rec.remountReconcileNextAllowedAt,
            Date.now() + REMOUNT_RECONCILE_BACKOFF_MS,
          );
          ops.settleToFailed(rec, current.job, SYNC_MISMATCH_ERROR);
          return { accepted: true, advanced: true, retryDelayMs: undefined };
        }
        onAcceptWriteCache?.();
        return {
          accepted: true,
          advanced: false,
          retryDelayMs: ops.shortRetryDelayMs(),
        };
      }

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
    rec.remountReconcileAttempts = 0;
    rec.remountReconcileNextAllowedAt = 0;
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

  const isPendingSyncRecovery =
    (current.phase === "failed" || current.phase === "running") &&
    ((rec.pendingCompletedSyncJob !== null &&
      rec.pendingCompletedSyncJob.jobId === job.job_id) ||
      (current.phase === "failed" &&
        current.error?.code === "CREW_OVERVIEW_SYNC_MISMATCH" &&
        currentServerJob?.job_id === job.job_id));

  const wasTracking =
    (current.phase === "running" &&
      (!currentServerJob ||
        currentServerJob.job_id === job.job_id ||
        adoptedReplacement)) ||
    trackedJobId === job.job_id ||
    (promoteFromUnreconciledStart &&
      job.job_id !== unreconciledStartBaselineJobId) ||
    isPendingSyncRecovery;

  // Invariant (P2-1 + R5-P2-5 + R6-P2-5): write the accepted overview to
  // QueryClient cache BEFORE mutating `consumedTerminalJobIds`, NEVER mark a
  // `completed(suggestion_id)` job consumed unless `overview` already carries
  // the matching active suggestion or a terminal record in `recent_suggestions`,
  // and recover `failed -> ready` immediately when late S1 arrives.
  if (job.status === "completed") {
    const expectedSuggestionId = job.suggestion_id?.trim() || null;
    if (!wasTracking) {
      if (
        expectedSuggestionId &&
        !overviewHasCompletedJobSuggestion(overview, job)
      ) {
        return { accepted: false, advanced: false, retryDelayMs: undefined };
      }
      if (
        rec.pendingCompletedSyncJob &&
        rec.pendingCompletedSyncJob.jobId !== job.job_id &&
        !isOlderJobStart(job, rec.pendingCompletedSyncJob.job)
      ) {
        markJobSuperseded(rec, rec.pendingCompletedSyncJob.jobId);
        clearPendingCompletedSyncJob(rec);
      }
      onAcceptWriteCache?.();
      markTerminalJobConsumed(rec, job);
      return { accepted: true, advanced: false, retryDelayMs: undefined };
    }

    if (expectedSuggestionId) {
      if (overview.active_suggestion?.id === expectedSuggestionId) {
        ops.clearPollTimer(rec);
        rec.completedSyncJobId = null;
        rec.completedSyncRetries = 0;
        clearPendingCompletedSyncJob(rec);
        rec.remountReconcileAttempts = 0;
        rec.remountReconcileNextAllowedAt = 0;
        onAcceptWriteCache?.();
        markTerminalJobConsumed(rec, job);
        ops.writeTrackedSessionJobId(current.scopeKey, null);
        const adoptJobMeta = adoptedReplacement || isPendingSyncRecovery;
        const lens = adoptJobMeta ? job.template_lens : current.activeLens;
        const focusAreas = adoptJobMeta
          ? normalizeSelectedLifeAreas(job.focus_areas)
          : current.activeFocusAreas;
        ops.updateRecordState(rec, {
          activeFocusAreas: focusAreas,
          activeLens: lens,
          cancelling: false,
          completedSeq: current.completedSeq + 1,
          completedSuggestionId: expectedSuggestionId,
          error: null,
          explicitTemplateSelected: adoptJobMeta
            ? lens !== "auto"
            : current.explicitTemplateSelected,
          job,
          minimizedNotice: false,
          phase: current.dialogOpen ? "idle" : "ready",
        });
        return { accepted: true, advanced: true, retryDelayMs: undefined };
      }

      if (
        overview.recent_suggestions.some(
          (s) =>
            s.id === expectedSuggestionId &&
            isTerminalSuggestionStatus(s.status),
        )
      ) {
        rec.completedSyncJobId = null;
        rec.completedSyncRetries = 0;
        clearPendingCompletedSyncJob(rec);
        rec.remountReconcileAttempts = 0;
        rec.remountReconcileNextAllowedAt = 0;
        onAcceptWriteCache?.();
        markTerminalJobConsumed(rec, job);
        ops.settleToIdle(rec, job);
        return { accepted: true, advanced: true, retryDelayMs: undefined };
      }

      // Invariant (R5-P2-3): as soon as reconcile/poll observes a terminal
      // `completed(suggestion_id)` whose suggestion has not synced yet, clear
      // `cancelling = false` and replace `local_*` with the real server job so
      // `scheduleNextPoll` unblocks bounded suggestion-sync retries.
      const shouldSyncJobFields =
        adoptedReplacement ||
        !currentServerJob ||
        currentServerJob.job_id !== job.job_id;
      const isRecoverableTrackingPhase =
        current.phase === "running" ||
        adoptedReplacement ||
        promoteFromUnreconciledStart;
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

      if (source === "hydrate") {
        if (!isRecoverableTrackingPhase) {
          return { accepted: false, advanced: false, retryDelayMs: undefined };
        }
        return {
          accepted: true,
          advanced: adoptedReplacement,
          retryDelayMs: ops.shortRetryDelayMs(),
        };
      }
      if (rec.completedSyncJobId !== job.job_id) {
        rec.completedSyncJobId = job.job_id;
        rec.completedSyncRetries = 0;
      }
      rec.completedSyncRetries += 1;
      if (rec.completedSyncRetries <= COMPLETED_SYNC_RETRY_MAX) {
        onAcceptWriteCache?.();
        return {
          accepted: true,
          advanced: adoptedReplacement,
          retryDelayMs: ops.shortRetryDelayMs(),
        };
      }
      rec.completedSyncJobId = null;
      rec.completedSyncRetries = 0;
      onAcceptWriteCache?.();
      recordPendingCompletedSyncJob(rec, job);
      rec.remountReconcileAttempts = MAX_REMOUNT_RECONCILE_ATTEMPTS;
      rec.remountReconcileNextAllowedAt = Math.max(
        rec.remountReconcileNextAllowedAt,
        Date.now() + REMOUNT_RECONCILE_BACKOFF_MS,
      );
      ops.settleToFailed(rec, job, SYNC_MISMATCH_ERROR);
      return { accepted: true, advanced: true, retryDelayMs: undefined };
    }

    // Invariant (F1): when completed omits suggestion_id, NEVER promote any
    // existing active_suggestion (including stale needs_input) as a new result.
    rec.completedSyncJobId = null;
    rec.completedSyncRetries = 0;
    clearPendingCompletedSyncJob(rec, job.job_id);
    onAcceptWriteCache?.();
    markTerminalJobConsumed(rec, job);
    ops.settleToIdle(rec, job);
    return { accepted: true, advanced: true, retryDelayMs: undefined };
  }

  if (job.status === "failed") {
    if (
      rec.pendingCompletedSyncJob &&
      (rec.pendingCompletedSyncJob.jobId === job.job_id ||
        !isOlderJobStart(job, rec.pendingCompletedSyncJob.job))
    ) {
      clearPendingCompletedSyncJob(rec);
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
    markTerminalJobConsumed(rec, serverJob);
    ops.settleToIdle(rec, serverJob);
    return;
  }
  if (serverJob.status === "failed") {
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

  ops.writeTrackedSessionJobId(scopeKey, serverJob.job_id);
  ops.updateRecordState(rec, {
    cancelling: false,
    error: null,
    job: serverJob,
  });

  const fetched = await ops.fetchOverviewSingleFlight(
    rec,
    adapter,
    tenantId,
    expectedToken,
  );
  if (rec.runToken !== expectedToken) return;
  if (rec.consumedTerminalJobIds.has(serverJob.job_id)) return;

  if (fetched.kind === "aborted") return;
  if (fetched.kind === "busy") {
    ops.scheduleNextPoll(scopeKey, expectedToken, 0);
    return;
  }
  if (fetched.kind === "error") {
    recordPendingCompletedSyncJob(rec, serverJob);
    rec.remountReconcileAttempts = MAX_REMOUNT_RECONCILE_ATTEMPTS;
    rec.remountReconcileNextAllowedAt = Math.max(
      rec.remountReconcileNextAllowedAt,
      Date.now() + REMOUNT_RECONCILE_BACKOFF_MS,
    );
    ops.settleToFailed(rec, serverJob, SYNC_MISMATCH_ERROR);
    return;
  }

  const cached = queryClient.getQueryData<CrewOverview>(
    crewOverviewQueryKey(tenantId, accountId),
  );
  if (isIncomingOverviewStale(rec, cached, fetched.overview)) {
    if (cached && !rec.consumedTerminalJobIds.has(serverJob.job_id)) {
      applyOverviewJobUpdate(
        rec,
        cached,
        {
          expectedToken,
          promoteFromUnreconciledStart: true,
          source: "reconcile",
        },
        ops,
      );
    }
    return;
  }

  if (!fetched.overview.diagnosis_job) {
    const expectedSuggestionId = serverJob.suggestion_id?.trim() || null;
    writeOverviewCacheIfFresh(
      queryClient,
      tenantId,
      accountId,
      fetched.overview,
      rec,
    );
    if (
      expectedSuggestionId &&
      fetched.overview.active_suggestion?.id === expectedSuggestionId
    ) {
      ops.clearPollTimer(rec);
      ops.writeTrackedSessionJobId(scopeKey, null);
      clearPendingCompletedSyncJob(rec, serverJob.job_id);
      rec.remountReconcileAttempts = 0;
      rec.remountReconcileNextAllowedAt = 0;
      markTerminalJobConsumed(rec, serverJob);
      ops.updateRecordState(rec, {
        cancelling: false,
        completedSeq: rec.state.completedSeq + 1,
        completedSuggestionId: expectedSuggestionId,
        error: null,
        job: serverJob,
        minimizedNotice: false,
        phase: rec.state.dialogOpen ? "idle" : "ready",
      });
      return;
    }
    if (
      expectedSuggestionId &&
      fetched.overview.recent_suggestions.some(
        (s) =>
          s.id === expectedSuggestionId && isTerminalSuggestionStatus(s.status),
      )
    ) {
      clearPendingCompletedSyncJob(rec, serverJob.job_id);
      rec.remountReconcileAttempts = 0;
      rec.remountReconcileNextAllowedAt = 0;
      markTerminalJobConsumed(rec, serverJob);
      ops.settleToIdle(rec, serverJob);
      return;
    }
    if (expectedSuggestionId) {
      recordPendingCompletedSyncJob(rec, serverJob);
      rec.remountReconcileAttempts = MAX_REMOUNT_RECONCILE_ATTEMPTS;
      rec.remountReconcileNextAllowedAt = Math.max(
        rec.remountReconcileNextAllowedAt,
        Date.now() + REMOUNT_RECONCILE_BACKOFF_MS,
      );
      ops.settleToFailed(rec, serverJob, SYNC_MISMATCH_ERROR);
    } else {
      clearPendingCompletedSyncJob(rec, serverJob.job_id);
      markTerminalJobConsumed(rec, serverJob);
      ops.settleToIdle(rec, serverJob);
    }
    return;
  }

  const applied = applyOverviewJobUpdate(
    rec,
    fetched.overview,
    {
      expectedToken,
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
    },
    ops,
  );
  if (rec.runToken === expectedToken && rec.state.phase === "running") {
    ops.scheduleNextPoll(scopeKey, expectedToken, applied.retryDelayMs);
  }
}
