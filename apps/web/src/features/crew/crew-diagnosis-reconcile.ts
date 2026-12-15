import type { QueryClient } from "@tanstack/react-query";

import { TeamHubError } from "@/features/teamhub/teamhub-client";

import {
  canAdoptRunningJob,
  crewOverviewQueryKey,
  isIncomingOverviewStale,
  isJobSettledOrSuperseded,
  isLocalJobId,
  isOlderJobStart,
  isRunningJobStrictlyNewer,
  isTerminalJobStatus,
  markJobSuperseded,
  markTerminalJobConsumed,
  patchOverviewDiagnosisJobIfFresh,
  writeOverviewCacheIfFresh,
  type DiagnosisFreshnessContext,
} from "./crew-diagnosis-freshness";
import {
  normalizeSelectedLifeAreas,
  type CrewActionError,
  type CrewDiagnoseResponse,
  type CrewDiagnosisJob,
  type CrewLifeWheelArea,
  type CrewOverview,
  type CrewTemplateLens,
} from "./crew-model";
import {
  classifyCrewDiagnosisJobError,
  classifyCrewError,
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
  nextStartAttemptId: number;
  missingJobPolls: number;
  completedSyncJobId: string | null;
  completedSyncRetries: number;
  pendingStart: PendingStartState | null;
  pendingCancelIntent: PendingCancelIntent | null;
  readonly cancelledStartAttemptIds: Set<number>;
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

const COMPLETED_SYNC_RETRY_MAX = 3;
const MAX_MISSING_JOB_POLLS = 2;

const SYNC_MISMATCH_ERROR: CrewActionError = {
  code: "CREW_OVERVIEW_SYNC_MISMATCH",
  kind: "network",
  retryable: true,
};

const CANCEL_UNCONFIRMED_ERROR: CrewActionError = {
  code: "CREW_CANCEL_UNCONFIRMED",
  kind: "network",
  retryable: true,
};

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

function clearCancellingFlagIfSet(
  rec: ReconcileScopeRecord,
  ops: DiagnosisReconcileOps,
): void {
  if (rec.state.cancelling) {
    ops.updateRecordState(rec, { cancelling: false });
  }
}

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
 * Applies an overview snapshot's `diagnosis_job` state to the per-scope record.
 * Enforces monotonic freshness before cache writes (F1), cross-tab replacement
 * adoption (F2), per-response missing-job/sync-retry counting (F1), and real
 * server job supersession over hanging `local_*` placeholders (F6).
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
  // the pendingStart and scope-level cancel lock so the real server job J2 runs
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

  const wasTracking =
    (current.phase === "running" &&
      (!currentServerJob ||
        currentServerJob.job_id === job.job_id ||
        adoptedReplacement)) ||
    trackedJobId === job.job_id ||
    (promoteFromUnreconciledStart &&
      job.job_id !== unreconciledStartBaselineJobId) ||
    (current.phase === "failed" &&
      current.error?.code === "CREW_OVERVIEW_SYNC_MISMATCH" &&
      currentServerJob?.job_id === job.job_id);

  // Invariant (P2-1): write the accepted overview to QueryClient cache BEFORE
  // mutating `consumedTerminalJobIds` so a newly observed completed replacement
  // job (J2/S2) never self-rejects as stale against the pre-update J1 cache.
  if (job.status === "completed") {
    if (!wasTracking) {
      onAcceptWriteCache?.();
      markTerminalJobConsumed(rec, job);
      return { accepted: true, advanced: false, retryDelayMs: undefined };
    }

    const expectedSuggestionId = job.suggestion_id?.trim() || null;
    if (expectedSuggestionId) {
      if (overview.active_suggestion?.id === expectedSuggestionId) {
        ops.clearPollTimer(rec);
        rec.completedSyncJobId = null;
        rec.completedSyncRetries = 0;
        onAcceptWriteCache?.();
        markTerminalJobConsumed(rec, job);
        ops.writeTrackedSessionJobId(current.scopeKey, null);
        const lens = adoptedReplacement
          ? job.template_lens
          : current.activeLens;
        const focusAreas = adoptedReplacement
          ? normalizeSelectedLifeAreas(job.focus_areas)
          : current.activeFocusAreas;
        ops.updateRecordState(rec, {
          activeFocusAreas: focusAreas,
          activeLens: lens,
          cancelling: false,
          completedSeq: current.completedSeq + 1,
          completedSuggestionId: expectedSuggestionId,
          error: null,
          explicitTemplateSelected: adoptedReplacement
            ? lens !== "auto"
            : current.explicitTemplateSelected,
          job,
          minimizedNotice: false,
          phase: current.dialogOpen ? "idle" : "ready",
        });
        return { accepted: true, advanced: true, retryDelayMs: undefined };
      }

      if (
        overview.recent_suggestions.some((s) => s.id === expectedSuggestionId)
      ) {
        rec.completedSyncJobId = null;
        rec.completedSyncRetries = 0;
        onAcceptWriteCache?.();
        markTerminalJobConsumed(rec, job);
        ops.settleToIdle(rec, job);
        return { accepted: true, advanced: true, retryDelayMs: undefined };
      }

      if (adoptedReplacement) {
        const lens = job.template_lens;
        ops.updateRecordState(rec, {
          activeFocusAreas: normalizeSelectedLifeAreas(job.focus_areas),
          activeLens: lens,
          cancelling: false,
          error: null,
          explicitTemplateSelected: lens !== "auto",
          job,
          phase: "running",
        });
      }
      if (source === "hydrate") {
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
      markTerminalJobConsumed(rec, job);
      ops.settleToFailed(rec, job, SYNC_MISMATCH_ERROR);
      return { accepted: true, advanced: true, retryDelayMs: undefined };
    }

    // Invariant (F1): when completed omits suggestion_id, NEVER promote any
    // existing active_suggestion (including stale needs_input) as a new result.
    rec.completedSyncJobId = null;
    rec.completedSyncRetries = 0;
    onAcceptWriteCache?.();
    markTerminalJobConsumed(rec, job);
    ops.settleToIdle(rec, job);
    return { accepted: true, advanced: true, retryDelayMs: undefined };
  }

  if (job.status === "failed") {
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
        { expectedToken, source: "reconcile" },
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
        (s) => s.id === expectedSuggestionId,
      )
    ) {
      markTerminalJobConsumed(rec, serverJob);
      ops.settleToIdle(rec, serverJob);
      return;
    }
    if (expectedSuggestionId) {
      ops.settleToFailed(rec, serverJob, SYNC_MISMATCH_ERROR);
    } else {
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
      source: "reconcile",
    },
    ops,
  );
  if (rec.runToken === expectedToken && rec.state.phase === "running") {
    ops.scheduleNextPoll(scopeKey, expectedToken, applied.retryDelayMs);
  }
}

/**
 * Reconciles with live server overview when a 202 Accepted response fails or
 * drops while the user already requested cancel (F3 + R4-P1 + P2-3).
 * Never guesses or auto-cancels any server job from overview, never silently
 * settles to idle without server confirmation, surfaces an explicit
 * unconfirmed-cancel error immediately, and clears cancel guards BEFORE
 * scheduling follow-up polls so polling can never stall.
 */
export async function reconcilePendingCancelAfterStartError(
  rec: ReconcileScopeRecord,
  cancelIntent: PendingCancelIntent,
  expectedToken: number,
  ops: DiagnosisReconcileOps,
): Promise<void> {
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
    rec.cancelledStartAttemptIds.delete(cancelIntent.startAttemptId);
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
    if (rec.runToken !== expectedToken || fetched.kind === "aborted") return;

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
          { expectedToken, source: "reconcile" },
          ops,
        );
        if (rec.runToken === expectedToken && rec.state.phase === "running") {
          ops.updateRecordState(rec, {
            cancelling: false,
            error: CANCEL_UNCONFIRMED_ERROR,
          });
          ops.scheduleNextPoll(scopeKey, expectedToken, applied.retryDelayMs);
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
      ops.scheduleNextPoll(scopeKey, expectedToken, applied.retryDelayMs);
    }
  } finally {
    releaseCancelGuard();
    cancelIntent.resolveSettled();
  }
}

/**
 * Cancels a delayed 202 job J1 whose start attempt was detached or superseded
 * (by foreign hydration J2 or a newer start J3). Strictly targets ONLY J1's
 * confirmed `job_id` and never mutates or cancels J2/J3.
 */
export async function cancelDetachedServerJob(
  rec: ReconcileScopeRecord,
  cancelIntent: PendingCancelIntent,
  serverJob: CrewDiagnosisJob,
  ops: DiagnosisReconcileOps,
): Promise<void> {
  const { accountId, adapter, queryClient, tenantId } =
    cancelIntent.cancelOptions;
  const scopeKey = rec.state.scopeKey;

  try {
    const isLatestStartAttempt =
      cancelIntent.startAttemptId === rec.nextStartAttemptId &&
      rec.pendingStart === null;
    const currentServerJob =
      rec.state.job && !isLocalJobId(rec.state.job.job_id)
        ? rec.state.job
        : null;

    if (isTerminalJobStatus(serverJob.status)) {
      markTerminalJobConsumed(rec, serverJob);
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
      }
      return;
    }

    // Only adopt J1 into active UI if NO newer start attempt (J3) exists AND
    // J1 actually started strictly AFTER the currently tracked server job.
    if (
      isLatestStartAttempt &&
      (!currentServerJob ||
        currentServerJob.job_id === serverJob.job_id ||
        isOlderJobStart(currentServerJob, serverJob))
    ) {
      if (currentServerJob && currentServerJob.job_id !== serverJob.job_id) {
        markJobSuperseded(rec, currentServerJob.job_id);
      }
      rec.runToken += 1;
      const adoptedToken = rec.runToken;
      if (rec.pendingCancelIntent === cancelIntent) {
        rec.pendingCancelIntent = null;
      }
      ops.writeTrackedSessionJobId(scopeKey, serverJob.job_id);
      ops.updateRecordState(rec, {
        cancelling: true,
        error: null,
        job: serverJob,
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

    // Another job (J2) or newer start attempt (J3) owns the scope: send a
    // targeted cancel for J1 ONLY without touching J2/J3 state or polling.
    if (!adapter.cancelDiagnosis) return;
    try {
      const res = await adapter.cancelDiagnosis(tenantId, {
        job_id: serverJob.job_id,
      });
      if (res.cancelled) {
        markTerminalJobConsumed(
          rec,
          res.diagnosis_job ?? {
            job_id: serverJob.job_id,
            status: "cancelled",
          },
        );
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
          markTerminalJobConsumed(rec, latestJob);
          return;
        }
        if (
          cancelIntent.startAttemptId !== rec.nextStartAttemptId ||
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
      // J2/J3 already owns the scope; do not corrupt active state on a late J1
      // cancel transport error.
    }
  } finally {
    rec.cancelledStartAttemptIds.delete(cancelIntent.startAttemptId);
    clearPendingCancelIntent(rec, cancelIntent);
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
    ops.scheduleNextPoll(scopeKey, cancelToken);
    return;
  }

  try {
    const res = await adapter.cancelDiagnosis(tenantId, {
      job_id: serverJobId,
    });
    if (rec.runToken !== cancelToken) return;
    if (isJobSettledOrSuperseded(rec, serverJobId)) {
      clearCancellingFlagIfSet(rec, ops);
      if (rec.state.phase === "running") {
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
      markTerminalJobConsumed(
        rec,
        res.diagnosis_job ?? { job_id: serverJobId, status: "cancelled" },
      );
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
        if (rec.state.phase === "running") {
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
        if (rec.state.phase === "running") {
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
      if (rec.state.phase === "running") {
        ops.scheduleNextPoll(scopeKey, cancelToken);
      }
      return;
    }
    if (fetched.kind === "aborted") {
      clearCancellingFlagIfSet(rec, ops);
      if (rec.state.phase === "running") {
        ops.scheduleNextPoll(scopeKey, cancelToken);
      }
      return;
    }
    if (fetched.kind === "busy") {
      ops.updateRecordState(rec, { cancelling: false });
      ops.scheduleNextPoll(scopeKey, cancelToken, 0);
      return;
    }
    if (fetched.kind === "error") {
      ops.updateRecordState(rec, {
        cancelling: false,
        error: classifyCancelRequestError(fetched.error),
        phase: "running",
      });
      ops.scheduleNextPoll(scopeKey, cancelToken);
      return;
    }

    const freshOverview = fetched.overview;
    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
    );
    if (isIncomingOverviewStale(rec, cached, freshOverview)) {
      clearCancellingFlagIfSet(rec, ops);
      if (rec.state.phase === "running") {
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
      ops.settleToIdle(rec, null);
      return;
    }
    if (freshOverview.diagnosis_job.status === "running") {
      if (!canAdoptRunningJob(rec, freshOverview.diagnosis_job)) {
        clearCancellingFlagIfSet(rec, ops);
        if (rec.state.phase === "running") {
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
      ops.scheduleNextPoll(scopeKey, cancelToken, applied.retryDelayMs);
    }
  } catch (error) {
    if (rec.runToken !== cancelToken) return;
    if (isJobSettledOrSuperseded(rec, serverJobId)) {
      clearCancellingFlagIfSet(rec, ops);
      if (rec.state.phase === "running") {
        ops.scheduleNextPoll(scopeKey, cancelToken);
      }
      return;
    }
    ops.updateRecordState(rec, {
      cancelling: false,
      error: classifyCancelRequestError(error),
      phase: "running",
    });
    ops.scheduleNextPoll(scopeKey, cancelToken);
  }
}

export async function settleAcceptedStartDiagnosis(
  rec: ReconcileScopeRecord,
  input: {
    readonly accountId: string | undefined;
    readonly adapter: CrewApiAdapter;
    readonly adoptToken: number;
    readonly attemptId: number;
    readonly clearUnreconciledIfAttempt: (attemptId: number) => void;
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

  if (previousServerJobId && previousServerJobId !== serverJob.job_id) {
    markJobSuperseded(rec, previousServerJobId);
  }
  if (isJobSettledOrSuperseded(rec, serverJob.job_id, serverJob)) {
    clearUnreconciledIfAttempt(attemptId);
    rec.cancelledStartAttemptIds.delete(attemptId);
    clearPendingCancelIntent(rec, pendingHandle.cancelIntent);
    return;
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
    if (isRecoverableUnmountedStart && !hasActiveConsumers) {
      return;
    }
    clearUnreconciledIfAttempt(attemptId);
    const cancelIntent = pendingHandle.cancelIntent;
    if (cancelIntent && rec.pendingCancelIntent === cancelIntent) {
      rec.pendingCancelIntent = null;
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

  if (!canAdoptRunningJob(rec, serverJob)) {
    clearUnreconciledIfAttempt(attemptId);
    rec.cancelledStartAttemptIds.delete(attemptId);
    clearPendingCancelIntent(rec, pendingHandle.cancelIntent);
    return;
  }
  clearUnreconciledIfAttempt(attemptId);
  ops.writeTrackedSessionJobId(scopeKey, serverJob.job_id);
  if (isCancelledAttempt) {
    const cancelIntent = pendingHandle.cancelIntent;
    // Clear scope-level pendingCancelIntent BEFORE executeServerCancel so
    // cancelled=false or cancel errors immediately scheduleNextPoll (R4-P2).
    if (cancelIntent && rec.pendingCancelIntent === cancelIntent) {
      rec.pendingCancelIntent = null;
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
  const scopeKey = rec.state.scopeKey;
  clearUnreconciledIfAttempt(attemptId);
  rec.cancelledStartAttemptIds.delete(attemptId);
  clearPendingCancelIntent(rec, pendingHandle.cancelIntent);
  ops.writeTrackedSessionJobId(scopeKey, null);
  const completedJob: CrewDiagnosisJob = {
    ...optimisticJob,
    stage: "saving_suggestion",
    status: "completed",
    suggestion_id: response.suggestion.id,
    updated_at: new Date().toISOString(),
  };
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
  ops.updateRecordState(rec, {
    cancelling: false,
    completedSeq: rec.state.completedSeq + 1,
    completedSuggestionId: response.suggestion.id,
    error: null,
    job: completedJob,
    minimizedNotice: false,
    phase: rec.state.dialogOpen ? "idle" : "ready",
  });
}
