import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import {
  canAdoptRunningJob,
  isIncomingOverviewStale,
  isJobSettledOrSuperseded,
  isLocalJobId,
  isTerminalJobStatus,
  markJobSuperseded,
  markTerminalJobConsumed,
  patchOverviewDiagnosisJobIfFresh,
  writeOverviewCacheIfFresh,
} from "./crew-diagnosis-freshness";
import {
  applyOverviewJobUpdate,
  executeServerCancel,
  reconcilePendingCancelAfterStartError,
  settleTerminalServerJob,
  type DiagnosisCancelOptions,
  type DiagnosisReconcileOps,
  type DiagnosisScopeStateShape,
  type PendingStartState,
  type ReconcileScopeRecord,
  type SingleFlightOverviewResult,
} from "./crew-diagnosis-reconcile";
import {
  crewScopeKey,
  normalizeSelectedLifeAreas,
  type CrewActionError,
  type CrewDiagnosisJob,
  type CrewLifeWheelArea,
  type CrewOverview,
  type CrewTemplateLens,
} from "./crew-model";
import { crewOverviewQueryKey } from "./crew-queries";
import { classifyCrewError, type CrewApiAdapter } from "./crew-transport";

export type CrewBackgroundPhase = "idle" | "running" | "ready" | "failed";
export type CrewDiagnosisScopeState = DiagnosisScopeStateShape;
export type CancelCrewDiagnosisOptions = DiagnosisCancelOptions;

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

interface QueuedPollRequest {
  readonly delayMs: number | undefined;
  readonly token: number;
}

interface InternalScopeRecord extends ReconcileScopeRecord {
  pollEpoch: number;
  activePollAbortController: AbortController | null;
  inFlightOverviewPromise: Promise<void> | null;
  queuedPollAfterInFlight: QueuedPollRequest | null;
  pollingStopped: boolean;
  hostConsumers: number;
  dialogConsumers: number;
  consecutivePollErrors: number;
  pollTimer: ReturnType<typeof setTimeout> | null;
  noticeTimer: ReturnType<typeof setTimeout> | null;
  activeAdapter: CrewApiAdapter | null;
  activeQueryClient: QueryClient | null;
  activeTenantId: string | null;
  activeAccountId: string | undefined;
}

const DEFAULT_POLL_INTERVAL_MS = 1_600;
const MINIMIZED_NOTICE_DURATION_MS = 3_600;
const COMPLETED_SYNC_RETRY_DELAY_MS = 250;
const MAX_CONSECUTIVE_POLL_ERRORS = 5;
const SESSION_JOB_PREFIX = "linger.crew.activeJob.v1:";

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
      activePollAbortController: null,
      activeQueryClient: null,
      activeTenantId: null,
      completedSyncJobId: null,
      completedSyncRetries: 0,
      consecutivePollErrors: 0,
      consumedTerminalJobIds: new Set<string>(),
      dialogConsumers: 0,
      hostConsumers: 0,
      inFlightOverviewPromise: null,
      missingJobPolls: 0,
      noticeTimer: null,
      pendingStart: null,
      pollEpoch: 0,
      pollTimer: null,
      pollingStopped: false,
      queuedPollAfterInFlight: null,
      runToken: 0,
      state: createEmptyState(scopeKey),
      supersededJobIds: new Set<string>(),
    };
    records.set(scopeKey, rec);
  }
  return rec;
}

function asInternalRecord(rec: ReconcileScopeRecord): InternalScopeRecord {
  return rec as InternalScopeRecord;
}

function emit(): void {
  for (const listener of listeners) {
    listener();
  }
}

function updateRecordState(
  rec: ReconcileScopeRecord,
  patch: Partial<CrewDiagnosisScopeState>,
): void {
  rec.state = { ...rec.state, ...patch, revision: rec.state.revision + 1 };
  emit();
}

function clearPollTimer(rec: ReconcileScopeRecord): void {
  const internal = asInternalRecord(rec);
  if (internal.pollTimer !== null) {
    clearTimeout(internal.pollTimer);
    internal.pollTimer = null;
  }
}

function clearNoticeTimer(rec: ReconcileScopeRecord): void {
  const internal = asInternalRecord(rec);
  if (internal.noticeTimer !== null) {
    clearTimeout(internal.noticeTimer);
    internal.noticeTimer = null;
  }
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
    if (jobId) sessionStorage.setItem(key, jobId);
    else sessionStorage.removeItem(key);
  } catch {
    // Ignore storage failures in private browsing or restricted embeds.
  }
}

function shortRetryDelayMs(): number {
  return Math.min(pollIntervalMs, COMPLETED_SYNC_RETRY_DELAY_MS);
}

function invalidateActivePoll(rec: ReconcileScopeRecord): void {
  const internal = asInternalRecord(rec);
  clearPollTimer(internal);
  internal.pollEpoch += 1;
  internal.queuedPollAfterInFlight = null;
  if (internal.activePollAbortController) {
    internal.activePollAbortController.abort();
    internal.activePollAbortController = null;
  }
}

function settleToIdle(
  rec: ReconcileScopeRecord,
  job: CrewDiagnosisJob | null,
): void {
  clearPollTimer(rec);
  writeTrackedSessionJobId(rec.state.scopeKey, null);
  updateRecordState(rec, {
    cancelling: false,
    completedSuggestionId: null,
    error: null,
    job,
    minimizedNotice: false,
    phase: "idle",
  });
}

function settleToFailed(
  rec: ReconcileScopeRecord,
  job: CrewDiagnosisJob | null,
  error: CrewActionError,
): void {
  clearPollTimer(rec);
  writeTrackedSessionJobId(rec.state.scopeKey, null);
  updateRecordState(rec, {
    cancelling: false,
    completedSuggestionId: null,
    error,
    job,
    minimizedNotice: false,
    phase: "failed",
  });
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
    rec.pollingStopped ||
    rec.pendingStart !== null
  ) {
    return;
  }
  if (rec.inFlightOverviewPromise !== null) {
    // True per-scope single-flight (F3): queue follow-up until in-flight settles.
    const existing = rec.queuedPollAfterInFlight;
    if (
      !existing ||
      existing.token !== expectedToken ||
      (delayOverrideMs !== undefined &&
        (existing.delayMs === undefined || delayOverrideMs < existing.delayMs))
    ) {
      rec.queuedPollAfterInFlight = {
        delayMs: delayOverrideMs,
        token: expectedToken,
      };
    }
    return;
  }
  if (rec.pollTimer !== null) {
    if (delayOverrideMs === undefined) return;
    clearPollTimer(rec);
  }
  const delay = delayOverrideMs ?? pollIntervalMs;
  rec.pollTimer = setTimeout(() => {
    rec.pollTimer = null;
    void pollDiagnosisOnce(scopeKey, expectedToken);
  }, delay);
}

function flushQueuedOrScheduledPoll(
  rec: InternalScopeRecord,
  expectedToken: number,
  shouldScheduleNext: boolean,
  nextDelayMs?: number,
): void {
  const queued = rec.queuedPollAfterInFlight;
  rec.queuedPollAfterInFlight = null;
  if (queued && rec.runToken === queued.token) {
    scheduleNextPoll(rec.state.scopeKey, queued.token, queued.delayMs);
  } else if (shouldScheduleNext) {
    scheduleNextPoll(rec.state.scopeKey, expectedToken, nextDelayMs);
  }
}

async function fetchOverviewSingleFlight(
  rawRec: ReconcileScopeRecord,
  adapter: CrewApiAdapter,
  tenantId: string,
  expectedToken: number,
): Promise<SingleFlightOverviewResult> {
  const rec = asInternalRecord(rawRec);
  invalidateActivePoll(rec);
  if (rec.inFlightOverviewPromise !== null) {
    await Promise.resolve();
  }
  if (rec.runToken !== expectedToken) return { kind: "aborted" };
  if (rec.inFlightOverviewPromise !== null) return { kind: "busy" };

  rec.pollEpoch += 1;
  const myEpoch = rec.pollEpoch;
  const controller = new AbortController();
  rec.activePollAbortController = controller;

  let outcome: SingleFlightOverviewResult = { kind: "aborted" };

  const runPromise = (async () => {
    try {
      const overview = await adapter.getOverview(tenantId, controller.signal);
      if (
        rec.runToken !== expectedToken ||
        rec.pollEpoch !== myEpoch ||
        controller.signal.aborted
      ) {
        outcome = { kind: "aborted" };
        return;
      }
      outcome = { kind: "ok", overview };
    } catch (error) {
      if (
        rec.runToken !== expectedToken ||
        rec.pollEpoch !== myEpoch ||
        controller.signal.aborted
      ) {
        outcome = { kind: "aborted" };
        return;
      }
      outcome = { kind: "error", error };
    } finally {
      if (rec.activePollAbortController === controller) {
        rec.activePollAbortController = null;
      }
    }
  })();

  rec.inFlightOverviewPromise = runPromise;
  try {
    await runPromise;
  } finally {
    if (rec.inFlightOverviewPromise === runPromise) {
      rec.inFlightOverviewPromise = null;
    }
  }

  flushQueuedOrScheduledPoll(rec, expectedToken, false);
  return outcome;
}

const reconcileOps: DiagnosisReconcileOps = {
  clearNoticeTimer,
  clearPollTimer,
  fetchOverviewSingleFlight,
  invalidateActivePoll,
  readTrackedSessionJobId,
  scheduleNextPoll,
  settleToFailed,
  settleToIdle,
  shortRetryDelayMs,
  updateRecordState,
  writeTrackedSessionJobId,
};

async function pollDiagnosisOnce(
  scopeKey: string,
  expectedToken: number,
): Promise<void> {
  const rec = records.get(scopeKey);
  if (
    !rec ||
    rec.runToken !== expectedToken ||
    rec.state.phase !== "running" ||
    rec.pollingStopped ||
    rec.pendingStart !== null ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    return;
  }
  if (rec.inFlightOverviewPromise !== null) {
    scheduleNextPoll(scopeKey, expectedToken, 0);
    return;
  }

  clearPollTimer(rec);
  rec.pollEpoch += 1;
  const myEpoch = rec.pollEpoch;
  const controller = new AbortController();
  rec.activePollAbortController = controller;
  const adapter = rec.activeAdapter;
  const queryClient = rec.activeQueryClient;
  const tenantId = rec.activeTenantId;
  const accountId = rec.activeAccountId;

  let nextDelayMs: number | undefined;
  let shouldScheduleNext = false;

  const runPromise = (async () => {
    try {
      const overview = await adapter.getOverview(tenantId, controller.signal);
      if (
        rec.runToken !== expectedToken ||
        rec.pollEpoch !== myEpoch ||
        controller.signal.aborted
      ) {
        return;
      }
      rec.consecutivePollErrors = 0;

      // Invariant (F1): validate freshness BEFORE writing to QueryClient cache.
      const cached = queryClient.getQueryData<CrewOverview>(
        crewOverviewQueryKey(tenantId, accountId),
      );
      if (isIncomingOverviewStale(rec, cached, overview)) {
        if (
          rec.runToken === expectedToken &&
          rec.pollEpoch === myEpoch &&
          rec.state.phase === "running" &&
          !rec.pollingStopped
        ) {
          shouldScheduleNext = true;
        }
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
          source: "poll",
        },
        reconcileOps,
      );
      nextDelayMs = applied.retryDelayMs;

      if (
        rec.runToken === expectedToken &&
        rec.pollEpoch === myEpoch &&
        rec.state.phase === "running" &&
        !rec.pollingStopped
      ) {
        shouldScheduleNext = true;
      }
    } catch (error) {
      if (
        rec.runToken !== expectedToken ||
        rec.pollEpoch !== myEpoch ||
        controller.signal.aborted
      ) {
        return;
      }
      rec.consecutivePollErrors += 1;
      if (rec.consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        rec.consecutivePollErrors = 0;
        // Keep rec.state.job as status="running" so dismissing this poll-error
        // pill never marks the server job consumed (F4).
        settleToFailed(rec, rec.state.job, classifyCrewError(error));
        return;
      }
      if (rec.state.phase === "running" && !rec.pollingStopped) {
        shouldScheduleNext = true;
      }
    } finally {
      if (rec.activePollAbortController === controller) {
        rec.activePollAbortController = null;
      }
    }
  })();

  rec.inFlightOverviewPromise = runPromise;
  try {
    await runPromise;
  } finally {
    if (rec.inFlightOverviewPromise === runPromise) {
      rec.inFlightOverviewPromise = null;
    }
  }

  flushQueuedOrScheduledPoll(
    rec,
    expectedToken,
    shouldScheduleNext,
    nextDelayMs,
  );
}

function cleanupWhenAllConsumersUnmounted(rec: InternalScopeRecord): void {
  if (rec.hostConsumers > 0 || rec.dialogConsumers > 0) return;
  invalidateActivePoll(rec);
  clearNoticeTimer(rec);
  rec.pollingStopped = true;

  // Invariant (F6): order-independent cleanup once all mounted consumers
  // (both host and dialog) have unmounted. Clear any uncancelled local_*
  // placeholder and detach its hanging pendingStart so remounting never stalls.
  if (
    rec.state.phase === "running" &&
    isLocalJobId(rec.state.job?.job_id) &&
    !rec.pendingStart?.cancelRequested
  ) {
    if (rec.pendingStart) {
      rec.runToken += 1;
      rec.pendingStart.resolveSettled();
      rec.pendingStart = null;
    }
    updateRecordState(rec, {
      cancelling: false,
      completedSuggestionId: null,
      job: null,
      minimizedNotice: false,
      phase: "idle",
    });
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

export function retainCrewDiagnosisScopeHost(scopeKey: string): void {
  const rec = getOrCreateRecord(scopeKey);
  rec.hostConsumers += 1;
  rec.pollingStopped = false;
  if (
    rec.state.phase === "running" &&
    rec.pendingStart === null &&
    rec.pollTimer === null &&
    rec.inFlightOverviewPromise === null
  ) {
    scheduleNextPoll(scopeKey, rec.runToken);
  }
}

export function releaseCrewDiagnosisScopeHost(scopeKey: string): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  rec.hostConsumers = Math.max(0, rec.hostConsumers - 1);
  cleanupWhenAllConsumersUnmounted(rec);
}

export function setCrewDialogOpen(scopeKey: string, open: boolean): void {
  const rec = getOrCreateRecord(scopeKey);
  if (open) {
    rec.dialogConsumers += 1;
    rec.pollingStopped = false;
    clearNoticeTimer(rec);
    const nextPhase = rec.state.phase === "ready" ? "idle" : rec.state.phase;
    if (
      !rec.state.dialogOpen ||
      rec.state.phase !== nextPhase ||
      rec.state.minimizedNotice
    ) {
      updateRecordState(rec, {
        dialogOpen: true,
        minimizedNotice: false,
        phase: nextPhase,
      });
    }
    return;
  }
  rec.dialogConsumers = Math.max(0, rec.dialogConsumers - 1);
  const nextDialogOpen = rec.dialogConsumers > 0;
  if (rec.state.dialogOpen !== nextDialogOpen) {
    updateRecordState(rec, { dialogOpen: nextDialogOpen });
  }
  cleanupWhenAllConsumersUnmounted(rec);
}

export function markCrewMinimizedToBackground(scopeKey: string): void {
  const rec = getOrCreateRecord(scopeKey);
  clearNoticeTimer(rec);
  const showNotice = rec.state.phase === "running";
  updateRecordState(rec, { dialogOpen: false, minimizedNotice: showNotice });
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
  const job = rec.state.job;
  const isServerTerminal = Boolean(
    job && !isLocalJobId(job.job_id) && isTerminalJobStatus(job.status),
  );
  if (isServerTerminal) {
    markTerminalJobConsumed(rec, job);
  }
  const dismissedId = isServerTerminal
    ? (job?.job_id ?? `terminal_${rec.state.revision}`)
    : `dismissed_${rec.state.revision}`;
  updateRecordState(rec, {
    dismissedJobId: dismissedId,
    minimizedNotice: false,
    ...(rec.state.phase === "ready" || rec.state.phase === "failed"
      ? { error: null, phase: "idle" as const }
      : {}),
  });
}

/**
 * Invariant (F4): only consumes the scope's current diagnosis job if it is a
 * completed server job whose `suggestion_id` matches `targetSuggestionId`.
 */
export function markCrewDiagnosisTerminalHandled(
  scopeKey: string,
  targetSuggestionId: string | undefined,
): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  const normalizedTargetId = targetSuggestionId?.trim();
  if (!normalizedTargetId) return;

  const currentJob = rec.state.job;
  const jobMatchesTarget = Boolean(
    currentJob &&
    !isLocalJobId(currentJob.job_id) &&
    currentJob.status === "completed" &&
    currentJob.suggestion_id?.trim() === normalizedTargetId,
  );
  if (jobMatchesTarget) {
    markTerminalJobConsumed(rec, currentJob);
  }

  const completedMatchesTarget =
    rec.state.completedSuggestionId === normalizedTargetId;
  if (
    completedMatchesTarget ||
    (rec.state.phase === "ready" && jobMatchesTarget)
  ) {
    updateRecordState(rec, {
      ...(completedMatchesTarget ? { completedSuggestionId: null } : {}),
      ...(rec.state.phase === "ready" &&
      (jobMatchesTarget || completedMatchesTarget)
        ? { phase: "idle" as const }
        : {}),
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

  const applied = applyOverviewJobUpdate(
    rec,
    overview,
    { source: "hydrate" },
    reconcileOps,
  );
  if (applied.advanced) {
    invalidateActivePoll(rec);
  }
  if (
    rec.state.phase === "running" &&
    rec.pendingStart === null &&
    (applied.advanced ||
      applied.retryDelayMs !== undefined ||
      (rec.pollTimer === null && rec.inFlightOverviewPromise === null))
  ) {
    scheduleNextPoll(scopeKey, rec.runToken, applied.retryDelayMs);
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

  const previousServerJobId =
    rec.state.job && !isLocalJobId(rec.state.job.job_id)
      ? rec.state.job.job_id
      : null;
  const cachedOverviewBeforeStart = queryClient.getQueryData<CrewOverview>(
    crewOverviewQueryKey(tenantId, accountId),
  );
  const baselineJobId =
    previousServerJobId ??
    (cachedOverviewBeforeStart?.diagnosis_job &&
    !isLocalJobId(cachedOverviewBeforeStart.diagnosis_job.job_id)
      ? cachedOverviewBeforeStart.diagnosis_job.job_id
      : null);

  invalidateActivePoll(rec);
  clearNoticeTimer(rec);

  if (rec.pendingStart) {
    rec.pendingStart.resolveSettled();
    rec.pendingStart = null;
  }

  rec.runToken += 1;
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
  const pendingHandle: PendingStartState = {
    baselineJobId,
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
    let started: Awaited<
      ReturnType<NonNullable<CrewApiAdapter["startDiagnosis"]>>
    >;
    try {
      started = adapter.startDiagnosis
        ? await adapter.startDiagnosis(tenantId, payload)
        : {
            kind: "completed" as const,
            response: await adapter.diagnose(tenantId, payload),
          };
    } catch (error) {
      if (rec.runToken !== myToken) return;
      if (rec.pendingStart === pendingHandle) rec.pendingStart = null;
      const classified = classifyCrewError(error);
      if (classified.kind === "diagnosis_cancelled") {
        settleToIdle(rec, null);
        return;
      }
      if (pendingHandle.cancelRequested && pendingHandle.cancelOptions) {
        await reconcilePendingCancelAfterStartError(
          rec,
          pendingHandle.cancelOptions,
          myToken,
          reconcileOps,
        );
        return;
      }
      const failedJob: CrewDiagnosisJob = {
        ...optimisticJob,
        ...(classified.code ? { error_code: classified.code } : {}),
        ...(classified.message ? { error_message: classified.message } : {}),
        status: "failed",
        updated_at: new Date().toISOString(),
      };
      settleToFailed(rec, failedJob, classified);
      return;
    }

    if (rec.runToken !== myToken) return;
    if (rec.pendingStart === pendingHandle) rec.pendingStart = null;

    if (started.kind === "accepted") {
      const serverJob = started.response.diagnosis_job;
      if (previousServerJobId && previousServerJobId !== serverJob.job_id) {
        markJobSuperseded(rec, previousServerJobId);
      }
      if (isJobSettledOrSuperseded(rec, serverJob.job_id, serverJob)) return;

      patchOverviewDiagnosisJobIfFresh(
        queryClient,
        tenantId,
        accountId,
        serverJob,
        started.response.crew_state_version,
        rec,
      );

      if (isTerminalJobStatus(serverJob.status)) {
        await settleTerminalServerJob(
          rec,
          adapter,
          queryClient,
          tenantId,
          accountId,
          serverJob,
          myToken,
          reconcileOps,
        );
        return;
      }

      if (!canAdoptRunningJob(rec, serverJob)) return;
      writeTrackedSessionJobId(scopeKey, serverJob.job_id);
      if (pendingHandle.cancelRequested && pendingHandle.cancelOptions) {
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
          reconcileOps,
          myToken,
        );
        return;
      }

      updateRecordState(rec, {
        cancelling: false,
        error: null,
        job: serverJob,
        phase: "running",
      });
      scheduleNextPoll(scopeKey, myToken);
      return;
    }

    // Synchronous completion fallback (legacy TeamHub or test adapter).
    const res = started.response;
    writeTrackedSessionJobId(scopeKey, null);
    const completedJob: CrewDiagnosisJob = {
      ...optimisticJob,
      stage: "saving_suggestion",
      status: "completed",
      suggestion_id: res.suggestion.id,
      updated_at: new Date().toISOString(),
    };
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
  } finally {
    if (rec.pendingStart === pendingHandle) rec.pendingStart = null;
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
    await executeServerCancel(rec, options, currentJobId, reconcileOps);
    return;
  }

  if (isLocalJobId(currentJobId)) {
    invalidateActivePoll(rec);
    clearNoticeTimer(rec);
    settleToIdle(rec, null);
  }
}

export function resetCrewDiagnosisScope(scopeKey: string): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  invalidateActivePoll(rec);
  clearNoticeTimer(rec);
  rec.runToken += 1;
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
    invalidateActivePoll(rec);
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
