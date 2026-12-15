import type { QueryClient } from "@tanstack/react-query";

import { TeamHubError } from "@/features/teamhub/teamhub-client";

import {
  canAdoptRunningJob,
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
  type CrewDiagnosisJob,
  type CrewLifeWheelArea,
  type CrewOverview,
  type CrewTemplateLens,
} from "./crew-model";
import { crewOverviewQueryKey } from "./crew-queries";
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

export interface PendingStartState {
  readonly baselineJobId: string | null;
  readonly token: number;
  cancelRequested: boolean;
  cancelOptions: DiagnosisCancelOptions | null;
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
  missingJobPolls: number;
  completedSyncJobId: string | null;
  completedSyncRetries: number;
  pendingStart: PendingStartState | null;
}

export interface DiagnosisReconcileOps {
  readonly clearNoticeTimer: (rec: ReconcileScopeRecord) => void;
  readonly clearPollTimer: (rec: ReconcileScopeRecord) => void;
  readonly fetchOverviewSingleFlight: (
    rec: ReconcileScopeRecord,
    adapter: CrewApiAdapter,
    tenantId: string,
    expectedToken: number,
  ) => Promise<SingleFlightOverviewResult>;
  readonly invalidateActivePoll: (rec: ReconcileScopeRecord) => void;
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
    readonly source: OverviewUpdateSource;
  },
  ops: DiagnosisReconcileOps,
): OverviewApplyOutcome {
  const { expectedToken, onAcceptWriteCache, source } = options;
  if (expectedToken !== undefined && rec.runToken !== expectedToken) {
    return { accepted: false, advanced: false, retryDelayMs: undefined };
  }

  const job = overview.diagnosis_job;
  const current = rec.state;
  const trackedJobId = ops.readTrackedSessionJobId(current.scopeKey);

  if (!job) {
    if (current.phase === "running" && current.job) {
      if (isLocalJobId(current.job.job_id)) {
        if (rec.pendingStart === null) {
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

  // Invariant (F6): a real server diagnosis_job supersedes a hanging local_*
  // placeholder (unless it is the exact pre-start baseline job from before the
  // current in-flight startDiagnosis call began).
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
    rec.pendingStart = null;
    rec.runToken += 1;
    const adoptedToken = rec.runToken;
    if (
      job.status === "running" &&
      pending.cancelRequested &&
      pending.cancelOptions
    ) {
      rec.missingJobPolls = 0;
      ops.writeTrackedSessionJobId(current.scopeKey, job.job_id);
      const lens = job.template_lens;
      ops.updateRecordState(rec, {
        activeFocusAreas: normalizeSelectedLifeAreas(job.focus_areas),
        activeLens: lens,
        cancelling: true,
        completedSuggestionId: null,
        error: null,
        explicitTemplateSelected: lens !== "auto",
        job,
        phase: "running",
      });
      void executeServerCancel(
        rec,
        pending.cancelOptions,
        job.job_id,
        ops,
        adoptedToken,
      ).finally(() => {
        pending.resolveSettled();
      });
      return { accepted: true, advanced: true, retryDelayMs: undefined };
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
    (current.phase === "failed" &&
      current.error?.code === "CREW_OVERVIEW_SYNC_MISMATCH" &&
      currentServerJob?.job_id === job.job_id);

  if (job.status === "completed") {
    if (!wasTracking) {
      markTerminalJobConsumed(rec, job);
      onAcceptWriteCache?.();
      return { accepted: true, advanced: false, retryDelayMs: undefined };
    }

    const expectedSuggestionId = job.suggestion_id?.trim() || null;
    if (expectedSuggestionId) {
      if (overview.active_suggestion?.id === expectedSuggestionId) {
        ops.clearPollTimer(rec);
        rec.completedSyncJobId = null;
        rec.completedSyncRetries = 0;
        markTerminalJobConsumed(rec, job);
        ops.writeTrackedSessionJobId(current.scopeKey, null);
        onAcceptWriteCache?.();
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
        markTerminalJobConsumed(rec, job);
        onAcceptWriteCache?.();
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
      markTerminalJobConsumed(rec, job);
      onAcceptWriteCache?.();
      ops.settleToFailed(rec, job, SYNC_MISMATCH_ERROR);
      return { accepted: true, advanced: true, retryDelayMs: undefined };
    }

    // Invariant (F1): when completed omits suggestion_id, NEVER promote any
    // existing active_suggestion (including stale needs_input) as a new result.
    rec.completedSyncJobId = null;
    rec.completedSyncRetries = 0;
    markTerminalJobConsumed(rec, job);
    onAcceptWriteCache?.();
    ops.settleToIdle(rec, job);
    return { accepted: true, advanced: true, retryDelayMs: undefined };
  }

  if (job.status === "failed") {
    markTerminalJobConsumed(rec, job);
    onAcceptWriteCache?.();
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
    markTerminalJobConsumed(rec, job);
    onAcceptWriteCache?.();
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
 * drops while the user already requested cancel (F3). Never silently settles
 * to idle without server confirmation.
 */
export async function reconcilePendingCancelAfterStartError(
  rec: ReconcileScopeRecord,
  cancelOptions: DiagnosisCancelOptions,
  expectedToken: number,
  ops: DiagnosisReconcileOps,
): Promise<void> {
  const { accountId, adapter, queryClient, tenantId } = cancelOptions;
  const scopeKey = rec.state.scopeKey;

  const fetched = await ops.fetchOverviewSingleFlight(
    rec,
    adapter,
    tenantId,
    expectedToken,
  );
  if (rec.runToken !== expectedToken || fetched.kind === "aborted") return;

  if (fetched.kind === "busy" || fetched.kind === "error") {
    ops.settleToFailed(
      rec,
      null,
      fetched.kind === "error"
        ? classifyCancelRequestError(fetched.error)
        : { code: "CREW_CANCEL_FAILED", kind: "network", retryable: true },
    );
    return;
  }

  const overview = fetched.overview;
  const cached = queryClient.getQueryData<CrewOverview>(
    crewOverviewQueryKey(tenantId, accountId),
  );
  const serverJob = overview.diagnosis_job;
  if (
    !serverJob ||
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
    ops.settleToIdle(rec, null);
    return;
  }

  if (isIncomingOverviewStale(rec, cached, overview)) return;

  if (serverJob.status === "running") {
    if (!canAdoptRunningJob(rec, serverJob)) {
      clearCancellingFlagIfSet(rec, ops);
      return;
    }
    writeOverviewCacheIfFresh(queryClient, tenantId, accountId, overview, rec);
    ops.writeTrackedSessionJobId(scopeKey, serverJob.job_id);
    ops.updateRecordState(rec, {
      cancelling: true,
      error: null,
      job: serverJob,
      phase: "running",
    });
    await executeServerCancel(
      rec,
      cancelOptions,
      serverJob.job_id,
      ops,
      expectedToken,
    );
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
      source: "reconcile",
    },
    ops,
  );
  if (rec.runToken === expectedToken && rec.state.phase === "running") {
    ops.scheduleNextPoll(scopeKey, expectedToken, applied.retryDelayMs);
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

  if (isJobSettledOrSuperseded(rec, serverJobId)) return;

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
    if (isJobSettledOrSuperseded(rec, serverJobId)) return;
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
      return;
    }
    if (fetched.kind === "aborted") return;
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
