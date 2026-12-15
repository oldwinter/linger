import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import { TeamHubError } from "@/features/teamhub/teamhub-client";

import {
  crewScopeKey,
  normalizeSelectedLifeAreas,
  type CrewActionError,
  type CrewDiagnosisJob,
  type CrewDiagnosisJobStage,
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

export type CrewBackgroundPhase = "idle" | "running" | "ready" | "failed";

export interface CrewDiagnosisScopeState {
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
  readonly phase: CrewBackgroundPhase;
  readonly revision: number;
  readonly scopeKey: string;
}

export interface StartCrewDiagnosisOptions {
  readonly accountId: string | undefined;
  readonly adapter: CrewApiAdapter;
  readonly focusAreas?: readonly CrewLifeWheelArea[];
  readonly focusPrompt?: string;
  readonly queryClient: QueryClient;
  readonly reopenSuggestionId?: string;
  readonly templateLens?: CrewTemplateLens;
  readonly tenantId: string;
}

export interface CancelCrewDiagnosisOptions {
  readonly accountId: string | undefined;
  readonly adapter: CrewApiAdapter;
  readonly queryClient: QueryClient;
  readonly tenantId: string;
}

interface PendingStartHandle {
  readonly token: number;
  cancelRequested: boolean;
  cancelOptions: CancelCrewDiagnosisOptions | null;
  readonly settled: Promise<void>;
  resolveSettled: () => void;
}

interface InternalScopeRecord {
  state: CrewDiagnosisScopeState;
  runToken: number;
  pollRequestSeq: number;
  inFlightPoll: boolean;
  pollingStopped: boolean;
  consecutivePollErrors: number;
  missingJobPolls: number;
  completedSyncJobId: string | null;
  completedSyncRetries: number;
  consumedTerminalJobIds: Set<string>;
  pendingStart: PendingStartHandle | null;
  pollTimer: ReturnType<typeof setTimeout> | null;
  noticeTimer: ReturnType<typeof setTimeout> | null;
  activeAdapter: CrewApiAdapter | null;
  activeQueryClient: QueryClient | null;
  activeTenantId: string | null;
  activeAccountId: string | undefined;
}

const DEFAULT_POLL_INTERVAL_MS = 1_600;
const MINIMIZED_NOTICE_DURATION_MS = 3_600;
const COMPLETED_SYNC_RETRY_MAX = 3;
const COMPLETED_SYNC_RETRY_DELAY_MS = 250;
const MAX_CONSECUTIVE_POLL_ERRORS = 5;
const MAX_MISSING_JOB_POLLS = 2;
const MAX_CONSUMED_TERMINAL_JOB_IDS = 32;
const SESSION_JOB_PREFIX = "linger.crew.activeJob.v1:";

const STAGE_RANK: Readonly<Record<CrewDiagnosisJobStage, number>> = {
  analyzing_model: 2,
  collecting_evidence: 1,
  repairing_proposal: 3,
  saving_suggestion: 5,
  validating_proposal: 4,
};

let pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
const records = new Map<string, InternalScopeRecord>();
const listeners = new Set<() => void>();

function createEmptyState(scopeKey: string): CrewDiagnosisScopeState {
  return {
    activeFocusAreas: [],
    activeLens: "auto",
    cancelling: false,
    completedSeq: 0,
    completedSuggestionId: null,
    dialogOpen: false,
    dismissedJobId: null,
    error: null,
    explicitTemplateSelected: false,
    job: null,
    minimizedNotice: false,
    phase: "idle",
    revision: 0,
    scopeKey,
  };
}

function getOrCreateRecord(scopeKey: string): InternalScopeRecord {
  let rec = records.get(scopeKey);
  if (!rec) {
    rec = {
      activeAccountId: undefined,
      activeAdapter: null,
      activeQueryClient: null,
      activeTenantId: null,
      completedSyncJobId: null,
      completedSyncRetries: 0,
      consecutivePollErrors: 0,
      consumedTerminalJobIds: new Set<string>(),
      inFlightPoll: false,
      missingJobPolls: 0,
      noticeTimer: null,
      pendingStart: null,
      pollRequestSeq: 0,
      pollTimer: null,
      pollingStopped: false,
      runToken: 0,
      state: createEmptyState(scopeKey),
    };
    records.set(scopeKey, rec);
  }
  return rec;
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function updateRecordState(
  rec: InternalScopeRecord,
  patch: Partial<CrewDiagnosisScopeState>,
): void {
  rec.state = {
    ...rec.state,
    ...patch,
    revision: rec.state.revision + 1,
  };
  emit();
}

function clearPollTimer(rec: InternalScopeRecord): void {
  if (rec.pollTimer !== null) {
    clearTimeout(rec.pollTimer);
    rec.pollTimer = null;
  }
}

function clearNoticeTimer(rec: InternalScopeRecord): void {
  if (rec.noticeTimer !== null) {
    clearTimeout(rec.noticeTimer);
    rec.noticeTimer = null;
  }
}

function markTerminalJobConsumed(
  rec: InternalScopeRecord,
  jobId: string | undefined,
): void {
  if (!jobId) return;
  rec.consumedTerminalJobIds.add(jobId);
  while (rec.consumedTerminalJobIds.size > MAX_CONSUMED_TERMINAL_JOB_IDS) {
    const oldest = rec.consumedTerminalJobIds.values().next().value;
    if (!oldest) break;
    rec.consumedTerminalJobIds.delete(oldest);
  }
}

function stageRank(stage: CrewDiagnosisJobStage | undefined): number {
  if (!stage) return 0;
  return STAGE_RANK[stage] ?? 0;
}

function isLocalJobId(jobId: string | undefined): boolean {
  return Boolean(jobId?.startsWith("local_"));
}

function readTrackedSessionJobId(scopeKey: string): string | null {
  try {
    if (typeof sessionStorage === "undefined") return null;
    return sessionStorage.getItem(`${SESSION_JOB_PREFIX}${scopeKey}`);
  } catch {
    return null;
  }
}

function writeTrackedSessionJobId(
  scopeKey: string,
  jobId: string | null,
): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    const key = `${SESSION_JOB_PREFIX}${scopeKey}`;
    if (jobId) {
      sessionStorage.setItem(key, jobId);
    } else {
      sessionStorage.removeItem(key);
    }
  } catch {
    // Ignore storage failures in private browsing or restricted embeds.
  }
}

function shortRetryDelayMs(): number {
  return Math.min(pollIntervalMs, COMPLETED_SYNC_RETRY_DELAY_MS);
}

function scheduleNextPoll(
  scopeKey: string,
  expectedToken: number,
  delayOverrideMs?: number,
): void {
  const rec = records.get(scopeKey);
  if (
    !rec ||
    rec.runToken !== expectedToken ||
    rec.state.phase !== "running" ||
    rec.inFlightPoll ||
    rec.pollingStopped ||
    rec.pendingStart !== null
  ) {
    return;
  }
  if (rec.pollTimer !== null) {
    if (delayOverrideMs === undefined) {
      return;
    }
    clearPollTimer(rec);
  }
  const delay = delayOverrideMs ?? pollIntervalMs;
  rec.pollTimer = setTimeout(() => {
    void pollDiagnosisOnce(scopeKey, expectedToken);
  }, delay);
}

async function pollDiagnosisOnce(
  scopeKey: string,
  expectedToken: number,
): Promise<void> {
  const rec = records.get(scopeKey);
  if (
    !rec ||
    rec.runToken !== expectedToken ||
    rec.state.phase !== "running" ||
    rec.inFlightPoll ||
    rec.pollingStopped ||
    rec.pendingStart !== null ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    return;
  }
  clearPollTimer(rec);
  rec.inFlightPoll = true;
  rec.pollRequestSeq += 1;
  const mySeq = rec.pollRequestSeq;
  const adapter = rec.activeAdapter;
  const queryClient = rec.activeQueryClient;
  const tenantId = rec.activeTenantId;
  const accountId = rec.activeAccountId;

  let nextDelayMs: number | undefined;
  let shouldScheduleNext = false;

  try {
    const overview = await adapter.getOverview(tenantId);
    if (rec.runToken !== expectedToken || rec.pollRequestSeq !== mySeq) {
      return;
    }
    rec.consecutivePollErrors = 0;
    queryClient.setQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
      overview,
    );
    nextDelayMs = applyOverviewJobUpdate(rec, overview, expectedToken);
    if (
      rec.runToken === expectedToken &&
      rec.pollRequestSeq === mySeq &&
      rec.state.phase === "running" &&
      !rec.pollingStopped
    ) {
      shouldScheduleNext = true;
    }
  } catch (error) {
    if (rec.runToken !== expectedToken || rec.pollRequestSeq !== mySeq) {
      return;
    }
    rec.consecutivePollErrors += 1;
    if (rec.consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
      rec.consecutivePollErrors = 0;
      writeTrackedSessionJobId(rec.state.scopeKey, null);
      updateRecordState(rec, {
        cancelling: false,
        completedSuggestionId: null,
        error: classifyCrewError(error),
        minimizedNotice: false,
        phase: "failed",
      });
      return;
    }
    if (rec.state.phase === "running" && !rec.pollingStopped) {
      shouldScheduleNext = true;
    }
  } finally {
    if (rec.pollRequestSeq === mySeq) {
      rec.inFlightPoll = false;
    }
  }

  if (shouldScheduleNext) {
    scheduleNextPoll(scopeKey, expectedToken, nextDelayMs);
  }
}

function classifyCancelRequestError(error: unknown): CrewActionError {
  if (error instanceof TeamHubError && error.status === 404) {
    return {
      code: "CREW_CANCEL_UNSUPPORTED",
      kind: "unknown",
      retryable: false,
    };
  }
  const classified = classifyCrewError(error);
  return {
    ...classified,
    code: classified.code ?? "CREW_CANCEL_FAILED",
  };
}

/**
 * Applies an overview snapshot's `diagnosis_job` state to the per-scope record.
 * Returns a short retry delay (in ms) when a `completed` job has not yet been
 * reflected in `overview.active_suggestion` or when a missing job needs bounded
 * confirmation before clearing.
 */
function applyOverviewJobUpdate(
  rec: InternalScopeRecord,
  overview: CrewOverview,
  expectedToken?: number,
): number | undefined {
  if (expectedToken !== undefined && rec.runToken !== expectedToken) {
    return undefined;
  }
  const job = overview.diagnosis_job;
  const current = rec.state;
  const trackedJobId = readTrackedSessionJobId(current.scopeKey);

  // Never let an unrelated React Query overview hydration overwrite an in-flight
  // startDiagnosis call waiting for its 202 Accepted job_id.
  if (
    expectedToken === undefined &&
    rec.pendingStart !== null &&
    current.phase === "running" &&
    isLocalJobId(current.job?.job_id)
  ) {
    return undefined;
  }

  if (!job) {
    if (current.phase === "running" && current.job) {
      // Orphaned optimistic local_ placeholder with no pending start call -> clear cleanly.
      if (isLocalJobId(current.job.job_id)) {
        if (rec.pendingStart === null) {
          clearPollTimer(rec);
          rec.missingJobPolls = 0;
          updateRecordState(rec, {
            cancelling: false,
            completedSuggestionId: null,
            job: null,
            minimizedNotice: false,
            phase: "idle",
          });
        }
        return undefined;
      }

      // Backend no longer reports a tracked job (TTL expired or server restarted).
      // Never promote a pre-existing active_suggestion as a newly finished diagnosis.
      rec.missingJobPolls += 1;
      if (rec.missingJobPolls >= MAX_MISSING_JOB_POLLS) {
        clearPollTimer(rec);
        rec.missingJobPolls = 0;
        writeTrackedSessionJobId(current.scopeKey, null);
        updateRecordState(rec, {
          cancelling: false,
          completedSuggestionId: null,
          job: null,
          minimizedNotice: false,
          phase: "idle",
        });
        return undefined;
      }
      return shortRetryDelayMs();
    }
    return undefined;
  }

  rec.missingJobPolls = 0;

  // One-shot terminal consumption + stale rollback protection:
  // once a job_id has settled as terminal, neither duplicate terminal hydrations
  // nor late out-of-order `running` responses for that job_id may re-apply it.
  if (rec.consumedTerminalJobIds.has(job.job_id)) {
    return undefined;
  }

  const currentServerJob =
    current.job && !isLocalJobId(current.job.job_id) ? current.job : null;

  // Generation & identity guard: never allow an older job J1 (terminal or running)
  // to clobber or terminate a newer active job J2.
  if (
    current.phase === "running" &&
    currentServerJob &&
    job.job_id !== currentServerJob.job_id
  ) {
    if (job.status !== "running") {
      return undefined;
    }
    const incomingStartedMs = Date.parse(job.started_at);
    const currentStartedMs = Date.parse(currentServerJob.started_at);
    if (
      !Number.isNaN(incomingStartedMs) &&
      !Number.isNaN(currentStartedMs) &&
      incomingStartedMs < currentStartedMs
    ) {
      return undefined;
    }
  }

  if (job.status === "running") {
    if (
      current.phase === "running" &&
      currentServerJob &&
      currentServerJob.job_id === job.job_id
    ) {
      const incomingUpdatedMs = Date.parse(job.updated_at);
      const currentUpdatedMs = Date.parse(currentServerJob.updated_at);
      if (!Number.isNaN(incomingUpdatedMs) && !Number.isNaN(currentUpdatedMs)) {
        if (incomingUpdatedMs < currentUpdatedMs) {
          return undefined;
        }
        if (
          incomingUpdatedMs === currentUpdatedMs &&
          stageRank(job.stage) < stageRank(currentServerJob.stage)
        ) {
          return undefined;
        }
      }
    }

    const sameActiveJob = currentServerJob?.job_id === job.job_id;
    writeTrackedSessionJobId(current.scopeKey, job.job_id);
    const lens = job.template_lens;
    const focusAreas = normalizeSelectedLifeAreas(job.focus_areas);
    updateRecordState(rec, {
      activeFocusAreas: focusAreas,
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
    return undefined;
  }

  const wasTracking =
    (current.phase === "running" &&
      (!currentServerJob || currentServerJob.job_id === job.job_id)) ||
    trackedJobId === job.job_id;

  if (job.status === "completed") {
    if (!wasTracking) {
      markTerminalJobConsumed(rec, job.job_id);
      return undefined;
    }

    const expectedSuggestionId = job.suggestion_id?.trim() || null;
    if (expectedSuggestionId) {
      if (overview.active_suggestion?.id === expectedSuggestionId) {
        clearPollTimer(rec);
        rec.completedSyncJobId = null;
        rec.completedSyncRetries = 0;
        markTerminalJobConsumed(rec, job.job_id);
        writeTrackedSessionJobId(current.scopeKey, null);
        updateRecordState(rec, {
          cancelling: false,
          completedSeq: current.completedSeq + 1,
          completedSuggestionId: expectedSuggestionId,
          error: null,
          job,
          minimizedNotice: false,
          phase: current.dialogOpen ? "idle" : "ready",
        });
        return undefined;
      }

      // If the completed suggestion already transitioned out of `proposed`
      // (e.g. applied/snoozed/dismissed elsewhere), settle cleanly without
      // treating it as a sync error or resetting local UI state.
      if (
        overview.recent_suggestions.some((s) => s.id === expectedSuggestionId)
      ) {
        clearPollTimer(rec);
        rec.completedSyncJobId = null;
        rec.completedSyncRetries = 0;
        markTerminalJobConsumed(rec, job.job_id);
        writeTrackedSessionJobId(current.scopeKey, null);
        updateRecordState(rec, {
          cancelling: false,
          completedSuggestionId: null,
          error: null,
          job,
          minimizedNotice: false,
          phase: "idle",
        });
        return undefined;
      }

      // Completed job points to a suggestion not yet present in overview:
      // never show an older active_suggestion as the fresh result; perform a
      // bounded short retry and then report an honest sync failure.
      if (rec.completedSyncJobId !== job.job_id) {
        rec.completedSyncJobId = job.job_id;
        rec.completedSyncRetries = 0;
      }
      rec.completedSyncRetries += 1;
      if (rec.completedSyncRetries <= COMPLETED_SYNC_RETRY_MAX) {
        return shortRetryDelayMs();
      }
      clearPollTimer(rec);
      rec.completedSyncJobId = null;
      rec.completedSyncRetries = 0;
      markTerminalJobConsumed(rec, job.job_id);
      writeTrackedSessionJobId(current.scopeKey, null);
      updateRecordState(rec, {
        cancelling: false,
        completedSuggestionId: null,
        error: {
          code: "CREW_OVERVIEW_SYNC_MISMATCH",
          kind: "network",
          retryable: true,
        },
        job,
        minimizedNotice: false,
        phase: "failed",
      });
      return undefined;
    }

    // Defensive fallback when server omits suggestion_id on a completed job:
    // accept explicit non-proposal verdicts (no_change_needed / needs_input),
    // otherwise settle cleanly to idle without mistaking an older proposal.
    clearPollTimer(rec);
    rec.completedSyncJobId = null;
    rec.completedSyncRetries = 0;
    markTerminalJobConsumed(rec, job.job_id);
    writeTrackedSessionJobId(current.scopeKey, null);
    if (
      overview.active_suggestion &&
      (overview.active_suggestion.verdict === "no_change_needed" ||
        overview.active_suggestion.verdict === "needs_input")
    ) {
      updateRecordState(rec, {
        cancelling: false,
        completedSeq: current.completedSeq + 1,
        completedSuggestionId: overview.active_suggestion.id,
        error: null,
        job,
        minimizedNotice: false,
        phase: current.dialogOpen ? "idle" : "ready",
      });
      return undefined;
    }
    updateRecordState(rec, {
      cancelling: false,
      completedSuggestionId: null,
      error: null,
      job,
      minimizedNotice: false,
      phase: "idle",
    });
    return undefined;
  }

  if (job.status === "failed") {
    markTerminalJobConsumed(rec, job.job_id);
    if (wasTracking) {
      clearPollTimer(rec);
      writeTrackedSessionJobId(current.scopeKey, null);
      updateRecordState(rec, {
        cancelling: false,
        completedSuggestionId: null,
        error: classifyCrewDiagnosisJobError(job.error_code, job.error_message),
        job,
        minimizedNotice: false,
        phase: "failed",
      });
    }
    return undefined;
  }

  if (job.status === "cancelled") {
    markTerminalJobConsumed(rec, job.job_id);
    if (wasTracking) {
      clearPollTimer(rec);
      writeTrackedSessionJobId(current.scopeKey, null);
      updateRecordState(rec, {
        cancelling: false,
        completedSuggestionId: null,
        error: null,
        job,
        minimizedNotice: false,
        phase: "idle",
      });
    }
  }
  return undefined;
}

async function executeServerCancel(
  rec: InternalScopeRecord,
  options: CancelCrewDiagnosisOptions,
  serverJobId: string,
  existingToken?: number,
): Promise<void> {
  const { accountId, adapter, queryClient, tenantId } = options;
  const scopeKey = rec.state.scopeKey;

  clearPollTimer(rec);
  clearNoticeTimer(rec);
  rec.pollRequestSeq += 1;
  rec.inFlightPoll = false;
  if (existingToken === undefined) {
    rec.runToken += 1;
  }
  const cancelToken = rec.runToken;

  updateRecordState(rec, {
    cancelling: true,
    error: null,
    minimizedNotice: false,
  });

  if (!adapter.cancelDiagnosis) {
    updateRecordState(rec, {
      cancelling: false,
      error: {
        code: "CREW_CANCEL_UNSUPPORTED",
        kind: "unknown",
        retryable: false,
      },
      phase: "running",
    });
    scheduleNextPoll(scopeKey, cancelToken);
    return;
  }

  try {
    const res = await adapter.cancelDiagnosis(tenantId, {
      job_id: serverJobId,
    });
    if (rec.runToken !== cancelToken) return;

    if (res.diagnosis_job !== undefined) {
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) =>
          current
            ? {
                ...current,
                diagnosis_job: res.diagnosis_job,
              }
            : current,
      );
    }

    if (res.cancelled) {
      markTerminalJobConsumed(rec, res.diagnosis_job?.job_id ?? serverJobId);
      writeTrackedSessionJobId(scopeKey, null);
      updateRecordState(rec, {
        cancelling: false,
        completedSuggestionId: null,
        error: null,
        job: res.diagnosis_job ?? null,
        minimizedNotice: false,
        phase: "idle",
      });
      return;
    }

    // Server returned cancelled=false: reconcile strictly against returned
    // diagnosis_job snapshot (or live overview) instead of faking idle.
    const latestJob = res.diagnosis_job;
    if (latestJob) {
      if (latestJob.status === "cancelled") {
        markTerminalJobConsumed(rec, latestJob.job_id);
        writeTrackedSessionJobId(scopeKey, null);
        updateRecordState(rec, {
          cancelling: false,
          completedSuggestionId: null,
          error: null,
          job: latestJob,
          minimizedNotice: false,
          phase: "idle",
        });
        return;
      }
      if (latestJob.status === "failed") {
        markTerminalJobConsumed(rec, latestJob.job_id);
        writeTrackedSessionJobId(scopeKey, null);
        updateRecordState(rec, {
          cancelling: false,
          completedSuggestionId: null,
          error: classifyCrewDiagnosisJobError(
            latestJob.error_code,
            latestJob.error_message,
          ),
          job: latestJob,
          minimizedNotice: false,
          phase: "failed",
        });
        return;
      }
      if (latestJob.status === "completed") {
        updateRecordState(rec, {
          cancelling: false,
          error: null,
          job: latestJob,
        });
        const freshOverview = await adapter.getOverview(tenantId);
        if (rec.runToken !== cancelToken) return;
        queryClient.setQueryData<CrewOverview>(
          crewOverviewQueryKey(tenantId, accountId),
          freshOverview,
        );
        const retryDelayMs = applyOverviewJobUpdate(
          rec,
          freshOverview,
          cancelToken,
        );
        if (rec.runToken === cancelToken && rec.state.phase === "running") {
          scheduleNextPoll(scopeKey, cancelToken, retryDelayMs);
        }
        return;
      }
      // Still running (e.g. inside server commit fence): resume live polling.
      updateRecordState(rec, {
        cancelling: false,
        error: null,
        job: latestJob,
        phase: "running",
      });
      scheduleNextPoll(scopeKey, cancelToken, shortRetryDelayMs());
      return;
    }

    // cancelled=false with no diagnosis_job snapshot: query live overview to
    // distinguish "job already gone on server" from "still running on server".
    const freshOverview = await adapter.getOverview(tenantId);
    if (rec.runToken !== cancelToken) return;
    queryClient.setQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
      freshOverview,
    );
    if (!freshOverview.diagnosis_job) {
      writeTrackedSessionJobId(scopeKey, null);
      updateRecordState(rec, {
        cancelling: false,
        completedSuggestionId: null,
        error: null,
        job: null,
        minimizedNotice: false,
        phase: "idle",
      });
      return;
    }
    if (freshOverview.diagnosis_job.status === "running") {
      updateRecordState(rec, {
        cancelling: false,
        error: {
          code: "CREW_CANCEL_FAILED",
          kind: "network",
          retryable: true,
        },
        job: freshOverview.diagnosis_job,
        phase: "running",
      });
      scheduleNextPoll(scopeKey, cancelToken);
      return;
    }
    const retryDelayMs = applyOverviewJobUpdate(
      rec,
      freshOverview,
      cancelToken,
    );
    if (rec.runToken === cancelToken && rec.state.phase === "running") {
      scheduleNextPoll(scopeKey, cancelToken, retryDelayMs);
    }
  } catch (error) {
    if (rec.runToken !== cancelToken) return;
    // Never silently pretend idle when cancel fails or is unsupported (e.g. 404):
    // surface the honest error and preserve live polling of the running job.
    updateRecordState(rec, {
      cancelling: false,
      error: classifyCancelRequestError(error),
      phase: "running",
    });
    scheduleNextPoll(scopeKey, cancelToken);
  }
}

export function subscribeCrewDiagnosisScope(
  scopeKey: string,
  listener: () => void,
): () => void {
  getOrCreateRecord(scopeKey);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getCrewDiagnosisSnapshot(
  scopeKey: string,
): CrewDiagnosisScopeState {
  return getOrCreateRecord(scopeKey).state;
}

export function useCrewDiagnosisState(
  scopeKey: string,
): CrewDiagnosisScopeState {
  return useSyncExternalStore(
    (listener) => subscribeCrewDiagnosisScope(scopeKey, listener),
    () => getCrewDiagnosisSnapshot(scopeKey),
    () => getCrewDiagnosisSnapshot(scopeKey),
  );
}

export function setCrewDialogOpen(scopeKey: string, open: boolean): void {
  const rec = getOrCreateRecord(scopeKey);
  if (rec.state.dialogOpen === open) return;
  if (open) {
    clearNoticeTimer(rec);
    const nextPhase = rec.state.phase === "ready" ? "idle" : rec.state.phase;
    updateRecordState(rec, {
      dialogOpen: true,
      minimizedNotice: false,
      phase: nextPhase,
    });
    return;
  }
  updateRecordState(rec, { dialogOpen: false });
}

export function markCrewMinimizedToBackground(scopeKey: string): void {
  const rec = getOrCreateRecord(scopeKey);
  clearNoticeTimer(rec);
  const showNotice = rec.state.phase === "running";
  updateRecordState(rec, {
    dialogOpen: false,
    minimizedNotice: showNotice,
  });
  if (showNotice) {
    rec.noticeTimer = setTimeout(() => {
      rec.noticeTimer = null;
      if (rec.state.minimizedNotice) {
        updateRecordState(rec, { minimizedNotice: false });
      }
    }, MINIMIZED_NOTICE_DURATION_MS);
  }
}

export function dismissCrewBackgroundPill(scopeKey: string): void {
  const rec = getOrCreateRecord(scopeKey);
  clearNoticeTimer(rec);
  const jobId = rec.state.job?.job_id ?? `terminal_${rec.state.revision}`;
  markTerminalJobConsumed(rec, rec.state.job?.job_id);
  updateRecordState(rec, {
    dismissedJobId: jobId,
    minimizedNotice: false,
    ...(rec.state.phase === "ready" || rec.state.phase === "failed"
      ? { phase: "idle" as const }
      : {}),
  });
}

export function markCrewDiagnosisTerminalHandled(
  scopeKey: string,
  jobId?: string,
): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  const targetJobId = jobId ?? rec.state.job?.job_id;
  if (targetJobId && !isLocalJobId(targetJobId)) {
    markTerminalJobConsumed(rec, targetJobId);
  }
  if (rec.state.phase === "ready" || rec.state.completedSuggestionId !== null) {
    updateRecordState(rec, {
      completedSuggestionId: null,
      ...(rec.state.phase === "ready" ? { phase: "idle" as const } : {}),
    });
  }
}

export function clearCrewDiagnosisError(scopeKey: string): void {
  const rec = getOrCreateRecord(scopeKey);
  if (!rec.state.error && rec.state.phase !== "failed") return;
  updateRecordState(rec, {
    error: null,
    phase: rec.state.phase === "failed" ? "idle" : rec.state.phase,
  });
}

export function hydrateCrewDiagnosisFromOverview(options: {
  readonly accountId: string | undefined;
  readonly adapter: CrewApiAdapter;
  readonly overview: CrewOverview | undefined;
  readonly queryClient: QueryClient;
  readonly tenantId: string;
}): void {
  const { accountId, adapter, overview, queryClient, tenantId } = options;
  if (!overview) return;
  const scopeKey = crewScopeKey(accountId, tenantId);
  const rec = getOrCreateRecord(scopeKey);
  rec.activeAdapter = adapter;
  rec.activeQueryClient = queryClient;
  rec.activeTenantId = tenantId;
  rec.activeAccountId = accountId;
  rec.pollingStopped = false;

  const retryDelayMs = applyOverviewJobUpdate(rec, overview);
  if (
    rec.state.phase === "running" &&
    !rec.inFlightPoll &&
    rec.pendingStart === null &&
    (retryDelayMs !== undefined || rec.pollTimer === null)
  ) {
    scheduleNextPoll(scopeKey, rec.runToken, retryDelayMs);
  }
}

export async function startCrewDiagnosis(
  options: StartCrewDiagnosisOptions,
): Promise<void> {
  const {
    accountId,
    adapter,
    focusAreas,
    focusPrompt,
    queryClient,
    reopenSuggestionId,
    templateLens,
    tenantId,
  } = options;
  const scopeKey = crewScopeKey(accountId, tenantId);
  const rec = getOrCreateRecord(scopeKey);
  clearPollTimer(rec);
  clearNoticeTimer(rec);

  if (rec.pendingStart) {
    rec.pendingStart.resolveSettled();
    rec.pendingStart = null;
  }

  rec.runToken += 1;
  rec.pollRequestSeq += 1;
  rec.inFlightPoll = false;
  rec.pollingStopped = false;
  rec.consecutivePollErrors = 0;
  rec.missingJobPolls = 0;
  rec.completedSyncJobId = null;
  rec.completedSyncRetries = 0;
  const myToken = rec.runToken;
  rec.activeAdapter = adapter;
  rec.activeQueryClient = queryClient;
  rec.activeTenantId = tenantId;
  rec.activeAccountId = accountId;

  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const pendingHandle: PendingStartHandle = {
    cancelOptions: null,
    cancelRequested: false,
    resolveSettled,
    settled,
    token: myToken,
  };
  rec.pendingStart = pendingHandle;

  const lens: CrewTemplateLens = templateLens ?? "auto";
  const normalizedAreas =
    lens === "life_wheel" ? normalizeSelectedLifeAreas(focusAreas) : [];
  const nowIso = new Date().toISOString();
  const optimisticJob: CrewDiagnosisJob = {
    ...(normalizedAreas.length > 0
      ? { focus_areas: [...normalizedAreas] }
      : {}),
    job_id: `local_${myToken}`,
    stage: "collecting_evidence",
    started_at: nowIso,
    status: "running",
    ...(lens !== "auto" ? { template_ids: [lens] } : {}),
    template_lens: lens,
    updated_at: nowIso,
  };

  updateRecordState(rec, {
    activeFocusAreas: normalizedAreas,
    activeLens: lens,
    cancelling: false,
    completedSuggestionId: null,
    dismissedJobId: null,
    error: null,
    explicitTemplateSelected: lens !== "auto",
    job: optimisticJob,
    minimizedNotice: false,
    phase: "running",
  });

  const payload = {
    ...(normalizedAreas.length > 0
      ? { focus_areas: [...normalizedAreas] }
      : {}),
    ...(focusPrompt ? { focus_prompt: focusPrompt } : {}),
    ...(reopenSuggestionId ? { reopen_suggestion_id: reopenSuggestionId } : {}),
    template_lens: lens,
  };

  try {
    const started = adapter.startDiagnosis
      ? await adapter.startDiagnosis(tenantId, payload)
      : {
          kind: "completed" as const,
          response: await adapter.diagnose(tenantId, payload),
        };

    if (rec.runToken !== myToken) return;
    if (rec.pendingStart === pendingHandle) {
      rec.pendingStart = null;
    }

    if (started.kind === "accepted") {
      const serverJob = started.response.diagnosis_job;
      queryClient.setQueryData<CrewOverview | undefined>(
        crewOverviewQueryKey(tenantId, accountId),
        (current) =>
          current
            ? {
                ...current,
                crew_state_version: started.response.crew_state_version,
                diagnosis_job: serverJob,
              }
            : current,
      );

      if (pendingHandle.cancelRequested && pendingHandle.cancelOptions) {
        if (serverJob.status === "running") {
          updateRecordState(rec, {
            cancelling: true,
            error: null,
            job: serverJob,
            phase: "running",
          });
          await executeServerCancel(
            rec,
            pendingHandle.cancelOptions,
            serverJob.job_id,
            myToken,
          );
          return;
        }
        // Server job already reached a terminal state before cancel could run.
        const freshOverview = await adapter.getOverview(tenantId);
        if (rec.runToken !== myToken) return;
        queryClient.setQueryData<CrewOverview>(
          crewOverviewQueryKey(tenantId, accountId),
          freshOverview,
        );
        const retryDelayMs = applyOverviewJobUpdate(
          rec,
          freshOverview,
          myToken,
        );
        if (rec.runToken === myToken && rec.state.phase === "running") {
          scheduleNextPoll(scopeKey, myToken, retryDelayMs);
        }
        return;
      }

      writeTrackedSessionJobId(
        scopeKey,
        serverJob.status === "running" ? serverJob.job_id : null,
      );
      if (serverJob.status === "running") {
        updateRecordState(rec, {
          cancelling: false,
          error: null,
          job: serverJob,
          phase: "running",
        });
        scheduleNextPoll(scopeKey, myToken);
        return;
      }
      // Server returned an already-terminal job; fetch overview to hydrate suggestion.
      const freshOverview = await adapter.getOverview(tenantId);
      if (rec.runToken !== myToken) return;
      queryClient.setQueryData<CrewOverview>(
        crewOverviewQueryKey(tenantId, accountId),
        freshOverview,
      );
      const retryDelayMs = applyOverviewJobUpdate(rec, freshOverview, myToken);
      if (rec.runToken === myToken && rec.state.phase === "running") {
        scheduleNextPoll(scopeKey, myToken, retryDelayMs);
      }
      return;
    }

    // Synchronous completion (legacy TeamHub fallback or test adapter returning CrewDiagnoseResponse).
    const res = started.response;
    writeTrackedSessionJobId(scopeKey, null);
    const completedJob: CrewDiagnosisJob = {
      ...optimisticJob,
      stage: "saving_suggestion",
      status: "completed",
      suggestion_id: res.suggestion.id,
      updated_at: new Date().toISOString(),
    };
    markTerminalJobConsumed(rec, completedJob.job_id);
    queryClient.setQueryData<CrewOverview | undefined>(
      crewOverviewQueryKey(tenantId, accountId),
      (current) =>
        current
          ? {
              ...current,
              active_suggestion: res.suggestion,
              crew_state_version: res.crew_state_version,
              diagnosis_job: completedJob,
            }
          : current,
    );
    updateRecordState(rec, {
      cancelling: false,
      completedSeq: rec.state.completedSeq + 1,
      completedSuggestionId: res.suggestion.id,
      error: null,
      job: completedJob,
      minimizedNotice: false,
      phase: rec.state.dialogOpen ? "idle" : "ready",
    });
  } catch (error) {
    if (rec.runToken !== myToken) return;
    if (rec.pendingStart === pendingHandle) {
      rec.pendingStart = null;
    }
    writeTrackedSessionJobId(scopeKey, null);
    const classified = classifyCrewError(error);
    if (
      classified.kind === "diagnosis_cancelled" ||
      pendingHandle.cancelRequested
    ) {
      updateRecordState(rec, {
        cancelling: false,
        error: null,
        job: null,
        minimizedNotice: false,
        phase: "idle",
      });
      return;
    }
    const failedJob: CrewDiagnosisJob = {
      ...optimisticJob,
      ...(classified.code ? { error_code: classified.code } : {}),
      ...(classified.message ? { error_message: classified.message } : {}),
      status: "failed",
      updated_at: new Date().toISOString(),
    };
    markTerminalJobConsumed(rec, failedJob.job_id);
    updateRecordState(rec, {
      cancelling: false,
      completedSuggestionId: null,
      error: classified,
      job: failedJob,
      minimizedNotice: false,
      phase: "failed",
    });
  } finally {
    if (rec.pendingStart === pendingHandle) {
      rec.pendingStart = null;
    }
    pendingHandle.resolveSettled();
  }
}

export async function cancelCrewDiagnosis(
  options: CancelCrewDiagnosisOptions,
): Promise<void> {
  const { accountId, tenantId } = options;
  const scopeKey = crewScopeKey(accountId, tenantId);
  const rec = getOrCreateRecord(scopeKey);
  const currentJobId = rec.state.job?.job_id;

  // While waiting for 202 Accepted (`local_` placeholder), record cancel intent
  // and wait for the real server job_id before issuing a targeted `{ job_id }`
  // cancel request (never blindly send `{}`).
  if (rec.pendingStart !== null && isLocalJobId(currentJobId)) {
    const pending = rec.pendingStart;
    pending.cancelRequested = true;
    pending.cancelOptions = options;
    updateRecordState(rec, {
      cancelling: true,
      error: null,
      minimizedNotice: false,
    });
    await pending.settled;
    return;
  }

  if (currentJobId && !isLocalJobId(currentJobId)) {
    await executeServerCancel(rec, options, currentJobId);
    return;
  }

  // Orphaned local_ placeholder without an active start request -> reset cleanly.
  if (isLocalJobId(currentJobId)) {
    clearPollTimer(rec);
    clearNoticeTimer(rec);
    updateRecordState(rec, {
      cancelling: false,
      completedSuggestionId: null,
      error: null,
      job: null,
      minimizedNotice: false,
      phase: "idle",
    });
  }
}

export function stopCrewDiagnosisScopePolling(scopeKey: string): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  clearPollTimer(rec);
  clearNoticeTimer(rec);
  rec.pollingStopped = true;
  rec.pollRequestSeq += 1;
  rec.inFlightPoll = false;
  // Clean up any local_ placeholder if the host unmounts while dialog is closed
  // so it never stays stranded in `running` if 202 never completes. If 202 does
  // arrive later, startCrewDiagnosis will still adopt the real server job_id
  // (or execute a deferred targeted cancel) without starting a zombie timer.
  if (
    rec.state.phase === "running" &&
    isLocalJobId(rec.state.job?.job_id) &&
    !rec.state.dialogOpen &&
    !rec.pendingStart?.cancelRequested
  ) {
    updateRecordState(rec, {
      cancelling: false,
      completedSuggestionId: null,
      job: null,
      minimizedNotice: false,
      phase: "idle",
    });
  }
}

/**
 * Clears local diagnosis controller state and invalidates in-flight promises
 * for a scope when the user switches account or tenant, preventing cross-scope
 * leakage or stale bounce errors while fresh server state still rehydrates on
 * return via `GET /crew/overview`.
 */
export function resetCrewDiagnosisScope(scopeKey: string): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  clearPollTimer(rec);
  clearNoticeTimer(rec);
  rec.runToken += 1;
  rec.pollRequestSeq += 1;
  rec.inFlightPoll = false;
  rec.pollingStopped = true;
  if (rec.pendingStart) {
    rec.pendingStart.resolveSettled();
    rec.pendingStart = null;
  }
  rec.state = createEmptyState(scopeKey);
  records.delete(scopeKey);
  emit();
}

export function setCrewDiagnosisPollIntervalForTests(ms: number): void {
  pollIntervalMs = ms;
}

export function resetCrewDiagnosisStoreForTests(): void {
  for (const rec of records.values()) {
    clearPollTimer(rec);
    clearNoticeTimer(rec);
    if (rec.pendingStart) {
      rec.pendingStart.resolveSettled();
      rec.pendingStart = null;
    }
  }
  records.clear();
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  emit();
}
