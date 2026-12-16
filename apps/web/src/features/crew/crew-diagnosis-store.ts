import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import {
  canAdoptRunningJob,
  crewOverviewQueryKey,
  isIncomingOverviewStale,
  isJobAlreadyTerminated,
  isJobSettledOrSuperseded,
  isLocalJobId,
  isTerminalJobStatus,
  markTerminalJobConsumed,
  mergeOverviewWithFreshness,
  overviewHasCompletedJobSuggestion,
  writeOverviewCacheIfFresh,
} from "./crew-diagnosis-freshness";
import {
  clearUnresolvedOverviewFlightsForTests,
  getBlockingOverviewFlight,
  invalidateOverviewFlight,
  runQueryOverviewSingleFlight,
  runReconcileOverviewSingleFlight,
  startOverviewFlight,
  type InFlightOverviewRequest,
} from "./crew-diagnosis-overview-flight";
import {
  applyOverviewJobUpdate,
  beginSyncTarget,
  CANCEL_UNCONFIRMED_ERROR,
  clearAllPendingCancelIntents,
  clearPendingCancelIntentForIntent,
  clearPendingCompletedSyncJob,
  clearSyncState,
  detachSyncOnConsumerUnmount,
  isPollingEligibleRunningServerJob,
  unsettledSyncTargetKey,
  type DiagnosisCancelOptions,
  type DiagnosisReconcileOps,
  type DiagnosisScopeStateShape,
  type PendingCancelIntent,
  type PendingStartState,
  type ReconcileScopeRecord,
  type SingleFlightOverviewResult,
} from "./crew-diagnosis-reconcile";
import {
  clearUnreconciledPendingStart,
  createUnreconciledPendingStartMarker,
  markConsumerMountPendingTurn,
  recordUnreconciledStartError,
  triggerSyncReconcileIfNeeded,
  type RemountReconcileOps,
  type RemountScopeRecord,
} from "./crew-diagnosis-remount";
import {
  cancelDetachedServerJob,
  executeServerCancel,
  reconcilePendingCancelAfterStartError,
  settleAcceptedStartDiagnosis,
  settleSyncCompletedStartDiagnosis,
} from "./crew-diagnosis-settlement";
import {
  crewScopeKey,
  normalizeSelectedLifeAreas,
  type CrewActionError,
  type CrewDiagnosisJob,
  type CrewLifeWheelArea,
  type CrewOverview,
  type CrewTemplateLens,
} from "./crew-model";
import { classifyCrewError, type CrewApiAdapter } from "./crew-transport";

export type CrewBackgroundPhase = "idle" | "running" | "ready" | "failed";
export type CrewDiagnosisScopeState = DiagnosisScopeStateShape;
export type CancelCrewDiagnosisOptions = DiagnosisCancelOptions;

export interface CrewScopeRuntimeBinding {
  readonly accountId: string | undefined;
  readonly adapter: CrewApiAdapter;
  readonly queryClient: QueryClient;
  readonly tenantId: string;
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

interface QueuedPollRequest {
  readonly delayMs: number | undefined;
  readonly token: number;
}

interface InternalScopeRecord extends RemountScopeRecord {
  pollEpoch: number;
  nextOverviewReqSeq: number;
  lastAcceptedOverviewSeq: number;
  inFlightOverview: InFlightOverviewRequest | null;
  queuedPollAfterInFlight: QueuedPollRequest | null;
  rescheduleOnPollFinish: boolean;
  hostConsumers: number;
  dialogConsumers: number;
  consecutivePollErrors: number;
  pollTimer: ReturnType<typeof setTimeout> | null;
  noticeTimer: ReturnType<typeof setTimeout> | null;
}

const DEFAULT_POLL_INTERVAL_MS = 1_600;
const MINIMIZED_NOTICE_DURATION_MS = 3_600;
const COMPLETED_SYNC_RETRY_DELAY_MS = 250;
const MAX_CONSECUTIVE_POLL_ERRORS = 5;
const SESSION_JOB_PREFIX = "linger.crew.activeJob.v1:";
const EMPTY_JOB_ID_SET = new Set<string>();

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
      activeSyncRequestSeq: null,
      activeTenantId: null,
      cancelledStartAttemptIds: new Set<number>(),
      consecutivePollErrors: 0,
      consumedTerminalJobIds: new Set<string>(),
      consumerMountSettledTurn: false,
      consumerMountTurnSeq: 0,
      dialogConsumers: 0,
      hostConsumers: 0,
      inFlightOverview: null,
      lastAcceptedOverviewSeq: 0,
      lastChargedSyncFlightId: null,
      lastDeliveredSuggestionId: null,
      latestStartAttemptId: 0,
      missingJobPolls: 0,
      mountEpoch: 0,
      nextOverviewReqSeq: 0,
      noticeTimer: null,
      pendingCancelIntent: null,
      pendingCancelIntentsByAttempt: new Map<number, PendingCancelIntent>(),
      pendingCompletedSyncJob: null,
      pendingStart: null,
      pollEpoch: 0,
      pollTimer: null,
      pollingStopped: false,
      queuedPollAfterInFlight: null,
      rescheduleOnPollFinish: false,
      runToken: 0,
      state: createEmptyState(scopeKey),
      supersededJobIds: new Set<string>(),
      syncAttemptsUsed: 0,
      syncNextAllowedAt: 0,
      syncRequestSeq: 0,
      syncTargetKey: null,
      syncTimer: null,
      syncTimerTargetKey: null,
      unreconciledPendingStart: null,
    };
    records.set(scopeKey, rec);
  }
  return rec;
}

function asInternalRecord(rec: ReconcileScopeRecord): InternalScopeRecord {
  return rec as InternalScopeRecord;
}

function hasActiveConsumers(rec: ReconcileScopeRecord): boolean {
  const internal = asInternalRecord(rec);
  return internal.hostConsumers > 0 || internal.dialogConsumers > 0;
}

function resetScopeTransientState(rec: InternalScopeRecord): void {
  invalidateActivePoll(rec, { forceCancelReconcile: true });
  clearNoticeTimer(rec);
  clearSyncState(rec, { resetBackoff: true });
  clearPendingCompletedSyncJob(rec);
  clearUnreconciledPendingStart(rec, { resetBackoff: true });
  clearAllPendingCancelIntents(rec);
  rec.cancelledStartAttemptIds.clear();
  rec.lastDeliveredSuggestionId = null;
  if (rec.pendingStart) {
    const oldPending = rec.pendingStart;
    rec.pendingStart = null;
    oldPending.cancelIntent = null;
    oldPending.detachedByForeignHydrate = false;
    oldPending.resolveSettled();
  }
}

function bindScopeRuntime(
  rec: InternalScopeRecord,
  runtime: CrewScopeRuntimeBinding | undefined,
): void {
  if (!runtime) return;
  rec.activeAccountId = runtime.accountId;
  rec.activeAdapter = runtime.adapter;
  rec.activeQueryClient = runtime.queryClient;
  rec.activeTenantId = runtime.tenantId;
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

function invalidateActivePoll(
  rec: ReconcileScopeRecord,
  options?: { readonly forceCancelReconcile?: boolean },
): void {
  const internal = asInternalRecord(rec);
  clearPollTimer(internal);
  internal.pollEpoch += 1;
  internal.queuedPollAfterInFlight = null;
  internal.rescheduleOnPollFinish = false;
  invalidateOverviewFlight(internal, options);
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
    !isPollingEligibleRunningServerJob(rec) ||
    rec.pollingStopped ||
    rec.pendingStart !== null ||
    rec.pendingCancelIntent !== null ||
    rec.state.cancelling
  ) {
    return;
  }
  if (getBlockingOverviewFlight(rec) !== null) {
    // True per-scope single-flight (F3 + P2-2): queue follow-up until the
    // active or unwinding GET settles.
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

function onScopeFlightSettled(scopeKey: string): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  onInFlightOverviewSettled(rec);
}

function onInFlightOverviewSettled(
  rec: InternalScopeRecord,
  options?: {
    readonly expectedToken?: number;
    readonly nextDelayMs?: number;
    readonly shouldScheduleNext?: boolean;
  },
): void {
  if (getBlockingOverviewFlight(rec) !== null) return;

  const queued = rec.queuedPollAfterInFlight;
  rec.queuedPollAfterInFlight = null;
  const needsReschedule = rec.rescheduleOnPollFinish;
  rec.rescheduleOnPollFinish = false;

  if (
    queued &&
    rec.runToken === queued.token &&
    isPollingEligibleRunningServerJob(rec)
  ) {
    scheduleNextPoll(rec.state.scopeKey, queued.token, queued.delayMs);
    return;
  }
  if (
    options?.shouldScheduleNext &&
    options.expectedToken !== undefined &&
    rec.runToken === options.expectedToken &&
    isPollingEligibleRunningServerJob(rec)
  ) {
    scheduleNextPoll(
      rec.state.scopeKey,
      options.expectedToken,
      options.nextDelayMs,
    );
    return;
  }
  // Invariant (P2-5): when an old GET unwinds while active consumers are
  // mounted and a server job is still running, seamlessly schedule the next
  // poll so rapid unmount/remount never strands `running` after 1 GET.
  if (
    (needsReschedule || hasActiveConsumers(rec)) &&
    isPollingEligibleRunningServerJob(rec) &&
    !rec.pollingStopped &&
    rec.pendingStart === null &&
    rec.pendingCancelIntent === null &&
    !rec.state.cancelling &&
    rec.pollTimer === null
  ) {
    scheduleNextPoll(rec.state.scopeKey, rec.runToken);
    return;
  }
  triggerSyncReconcileIfNeeded(rec, remountOps);
}

function ensureRunningPollScheduled(
  rec: InternalScopeRecord,
  delayOverrideMs?: number,
): void {
  if (
    !isPollingEligibleRunningServerJob(rec) ||
    rec.pollingStopped ||
    rec.pendingStart !== null ||
    rec.pendingCancelIntent !== null ||
    rec.state.cancelling
  ) {
    return;
  }
  const blocking = getBlockingOverviewFlight(rec);
  if (blocking !== null) {
    rec.rescheduleOnPollFinish = true;
    scheduleNextPoll(
      rec.state.scopeKey,
      rec.runToken,
      delayOverrideMs ?? (blocking.invalidated ? 0 : undefined),
    );
    return;
  }
  if (rec.pollTimer === null || delayOverrideMs !== undefined) {
    scheduleNextPoll(rec.state.scopeKey, rec.runToken, delayOverrideMs);
  }
}

async function fetchOverviewSingleFlight(
  rawRec: ReconcileScopeRecord,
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
): Promise<SingleFlightOverviewResult> {
  const rec = asInternalRecord(rawRec);
  const isCancelReconcile = options?.isCancelReconcile ?? false;
  return runReconcileOverviewSingleFlight(rec, {
    adapter,
    expectedToken,
    invalidateActivePoll,
    isCancelReconcile,
    joinFreshInFlight: options?.joinFreshInFlight ?? false,
    onDispatch: options?.onDispatch,
    onFlightSettled: onScopeFlightSettled,
    shouldContinue: options?.shouldContinue,
    tenantId,
    waitForInFlight: options?.waitForInFlight ?? isCancelReconcile,
  });
}

const reconcileOps: DiagnosisReconcileOps = {
  clearNoticeTimer,
  clearPollTimer,
  fetchOverviewSingleFlight,
  hasActiveConsumers,
  invalidateActivePoll,
  readTrackedSessionJobId,
  scheduleNextPoll,
  settleToFailed,
  settleToIdle,
  shortRetryDelayMs,
  triggerSyncReconcile: (targetRec) => {
    triggerSyncReconcileIfNeeded(asInternalRecord(targetRec), remountOps);
  },
  updateRecordState,
  writeTrackedSessionJobId,
};

const remountOps: RemountReconcileOps = {
  getRecord: (scopeKey) => records.get(scopeKey),
  hasActiveConsumers,
  reconcileOps,
};

/**
 * Shared per-scope single-flight `GET /overview` entry point for TanStack Query
 * (`crewOverviewQueryOptions`). Coalesces concurrent focus/dialog/host/poll
 * requests onto at most one live HTTP request per scope and enforces monotonic
 * freshness before returning data to React Query's cache (P2-2).
 */
export async function fetchCrewOverviewForQuery(options: {
  readonly accountId: string | undefined;
  readonly adapter: CrewApiAdapter;
  readonly queryClient: QueryClient;
  readonly signal?: AbortSignal;
  readonly tenantId: string;
}): Promise<CrewOverview> {
  const { accountId, adapter, queryClient, signal, tenantId } = options;
  const scopeKey = crewScopeKey(accountId, tenantId);
  const rec = getOrCreateRecord(scopeKey);
  bindScopeRuntime(rec, { accountId, adapter, queryClient, tenantId });
  return runQueryOverviewSingleFlight(rec, {
    accountId,
    adapter,
    onFlightSettled: onScopeFlightSettled,
    queryClient,
    signal,
    tenantId,
  });
}

/**
 * Monotonic freshness merge helper used by React Query's `structuralSharing`
 * and query commit boundary so late out-of-order `overview` payloads can never
 * roll `QueryClient` cache back from `completed/S2` to `running/S1` (P2-2).
 */
export function mergeFreshCrewOverviewForScope(
  scopeKey: string,
  current: CrewOverview | undefined,
  incoming: CrewOverview,
): CrewOverview {
  const rec = records.get(scopeKey);
  if (!rec) {
    if (!current) return incoming;
    return mergeOverviewWithFreshness(
      {
        consumedTerminalJobIds: EMPTY_JOB_ID_SET,
        state: { job: null, phase: "idle" },
        supersededJobIds: EMPTY_JOB_ID_SET,
      },
      current,
      incoming,
    );
  }
  return mergeOverviewWithFreshness(rec, current, incoming);
}

async function pollDiagnosisOnce(
  scopeKey: string,
  expectedToken: number,
): Promise<void> {
  const rec = records.get(scopeKey);
  if (
    !rec ||
    rec.runToken !== expectedToken ||
    !isPollingEligibleRunningServerJob(rec) ||
    rec.pollingStopped ||
    rec.pendingStart !== null ||
    rec.pendingCancelIntent !== null ||
    rec.state.cancelling ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    return;
  }

  const adapter = rec.activeAdapter;
  const queryClient = rec.activeQueryClient;
  const tenantId = rec.activeTenantId;
  const accountId = rec.activeAccountId;

  let flight: InFlightOverviewRequest;
  if (
    rec.inFlightOverview !== null &&
    !rec.inFlightOverview.invalidated &&
    rec.inFlightOverview.adapter === adapter &&
    rec.inFlightOverview.runToken === expectedToken
  ) {
    clearPollTimer(rec);
    rec.pollEpoch += 1;
    flight = rec.inFlightOverview;
    flight.waiters += 1;
  } else if (getBlockingOverviewFlight(rec) !== null) {
    scheduleNextPoll(scopeKey, expectedToken, 0);
    return;
  } else {
    clearPollTimer(rec);
    rec.pollEpoch += 1;
    flight = startOverviewFlight(rec, {
      adapter,
      isCancelReconcile: false,
      onOrphanSettled: onScopeFlightSettled,
      owner: "poll",
      tenantId,
    });
  }

  const myEpoch = rec.pollEpoch;
  let nextDelayMs: number | undefined;
  let shouldScheduleNext = false;

  try {
    const outcome = await flight.settled;
    if (
      rec.runToken !== expectedToken ||
      rec.pollEpoch !== myEpoch ||
      flight.invalidated ||
      flight.controller.signal.aborted
    ) {
      return;
    }

    if (outcome.kind === "error") {
      rec.consecutivePollErrors += 1;
      if (rec.consecutivePollErrors >= MAX_CONSECUTIVE_POLL_ERRORS) {
        rec.consecutivePollErrors = 0;
        // Keep rec.state.job as status="running" so dismissing this poll-error
        // pill never marks the server job consumed (F4).
        settleToFailed(rec, rec.state.job, classifyCrewError(outcome.error));
        return;
      }
      if (isPollingEligibleRunningServerJob(rec) && !rec.pollingStopped) {
        shouldScheduleNext = true;
      }
      return;
    }

    const overview = outcome.overview;
    rec.consecutivePollErrors = 0;

    // Invariant (F1 + R7 I3): validate freshness BEFORE writing to QueryClient
    // cache, and never re-arm pollTimer for partial completed jobs.
    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
    );
    if (
      (cached && flight.seq < rec.lastAcceptedOverviewSeq) ||
      isIncomingOverviewStale(rec, cached, overview)
    ) {
      if (
        rec.runToken === expectedToken &&
        rec.pollEpoch === myEpoch &&
        isPollingEligibleRunningServerJob(rec) &&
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
        flightId: flight.physicalFlightId,
        onAcceptWriteCache: () => {
          rec.lastAcceptedOverviewSeq = Math.max(
            rec.lastAcceptedOverviewSeq,
            flight.seq,
          );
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
      applied.accepted &&
      rec.unreconciledPendingStart &&
      (rec.state.phase !== "running" ||
        (overview.diagnosis_job &&
          overview.diagnosis_job.job_id !==
            rec.unreconciledPendingStart.baselineJobId &&
          overviewHasCompletedJobSuggestion(overview, overview.diagnosis_job)))
    ) {
      clearUnreconciledPendingStart(rec, {
        resetBackoff: rec.pendingCompletedSyncJob === null,
      });
    }

    if (
      rec.runToken === expectedToken &&
      rec.pollEpoch === myEpoch &&
      isPollingEligibleRunningServerJob(rec) &&
      !rec.pollingStopped
    ) {
      shouldScheduleNext = true;
    }
  } finally {
    flight.waiters = Math.max(0, flight.waiters - 1);
    onInFlightOverviewSettled(rec, {
      expectedToken,
      nextDelayMs,
      shouldScheduleNext,
    });
  }
}

function cleanupWhenAllConsumersUnmounted(rec: InternalScopeRecord): void {
  if (hasActiveConsumers(rec)) return;
  invalidateActivePoll(rec);
  clearNoticeTimer(rec);
  detachSyncOnConsumerUnmount(rec, hasActiveConsumers);
  rec.consumerMountSettledTurn = false;
  rec.pollingStopped = true;

  // Invariant (F6 + P2-5): order-independent cleanup once all mounted
  // consumers (both host and dialog) have unmounted. Clear the visible local_*
  // placeholder, keep the in-flight startAttempt alive (do NOT bump runToken),
  // and record `unreconciledPendingStart` so remounts reconcile with bounded
  // backoff without dropping a late-arriving 202.
  if (
    rec.state.phase === "running" &&
    isLocalJobId(rec.state.job?.job_id) &&
    rec.pendingCancelIntent === null &&
    !(
      rec.pendingStart &&
      rec.cancelledStartAttemptIds.has(rec.pendingStart.attemptId)
    )
  ) {
    if (rec.pendingStart) {
      const pending = rec.pendingStart;
      pending.unmountedWhilePending = true;
      rec.pendingStart = null;
      beginSyncTarget(rec, unsettledSyncTargetKey(pending.attemptId));
      rec.unreconciledPendingStart =
        createUnreconciledPendingStartMarker(pending);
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

export function retainCrewDiagnosisScopeHost(
  scopeKey: string,
  runtime?: CrewScopeRuntimeBinding,
): void {
  const rec = getOrCreateRecord(scopeKey);
  const wasUnmounted = !hasActiveConsumers(rec);
  bindScopeRuntime(rec, runtime);
  rec.hostConsumers += 1;
  rec.mountEpoch += 1;
  rec.pollingStopped = false;
  if (wasUnmounted) markConsumerMountPendingTurn(rec, remountOps);
  ensureRunningPollScheduled(rec);
  triggerSyncReconcileIfNeeded(rec, remountOps);
}

export function releaseCrewDiagnosisScopeHost(scopeKey: string): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  rec.hostConsumers = Math.max(0, rec.hostConsumers - 1);
  cleanupWhenAllConsumersUnmounted(rec);
}

export function setCrewDialogOpen(
  scopeKey: string,
  open: boolean,
  runtime?: CrewScopeRuntimeBinding,
): void {
  const rec = getOrCreateRecord(scopeKey);
  if (open) {
    const wasUnmounted = !hasActiveConsumers(rec);
    bindScopeRuntime(rec, runtime);
    rec.dialogConsumers += 1;
    rec.mountEpoch += 1;
    rec.pollingStopped = false;
    if (wasUnmounted) markConsumerMountPendingTurn(rec, remountOps);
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
    ensureRunningPollScheduled(rec);
    triggerSyncReconcileIfNeeded(rec, remountOps);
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
  if (rec.state.phase === "ready" || rec.state.phase === "failed") {
    clearPendingCompletedSyncJob(rec);
    clearSyncState(rec, { resetBackoff: true });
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

  if (rec.pendingCompletedSyncJob?.suggestionId === normalizedTargetId) {
    markTerminalJobConsumed(rec, rec.pendingCompletedSyncJob.job);
    clearPendingCompletedSyncJob(rec);
    clearSyncState(rec, { resetBackoff: true });
  }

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
  bindScopeRuntime(rec, { accountId, adapter, queryClient, tenantId });
  rec.pollingStopped = false;

  const marker = rec.unreconciledPendingStart;
  const suggestionComplete =
    !overview.diagnosis_job ||
    overviewHasCompletedJobSuggestion(overview, overview.diagnosis_job);

  const applied = applyOverviewJobUpdate(
    rec,
    overview,
    {
      onAcceptWriteCache: () => {
        const existing = queryClient.getQueryData<CrewOverview>(
          crewOverviewQueryKey(tenantId, accountId),
        );
        if (existing === overview) return;
        writeOverviewCacheIfFresh(
          queryClient,
          tenantId,
          accountId,
          overview,
          rec,
        );
      },
      promoteFromUnreconciledStart: Boolean(marker && suggestionComplete),
      source: "hydrate",
      unreconciledStartBaselineJobId: marker?.baselineJobId ?? null,
    },
    reconcileOps,
  );
  // Invariant (R5-P2-5 + R7 P2 #5): delivery retirement already clears
  // `unreconciledPendingStart` + `pendingCompletedSyncJob` atomically whether
  // dialog is open or closed; also clear on any other complete foreign job.
  if (
    applied.accepted &&
    rec.unreconciledPendingStart &&
    overview.diagnosis_job &&
    overview.diagnosis_job.job_id !==
      rec.unreconciledPendingStart.baselineJobId &&
    suggestionComplete
  ) {
    const activeMarker = rec.unreconciledPendingStart;
    activeMarker.attempt.detachedByForeignHydrate = true;
    clearUnreconciledPendingStart(rec, {
      expectedAttemptId: activeMarker.attemptId,
      resetBackoff: true,
    });
  }
  if (applied.advanced) {
    invalidateActivePoll(rec);
  }
  if (
    isPollingEligibleRunningServerJob(rec) &&
    rec.pendingStart === null &&
    rec.pendingCancelIntent === null &&
    !rec.state.cancelling
  ) {
    if (applied.advanced || applied.retryDelayMs !== undefined) {
      scheduleNextPoll(scopeKey, rec.runToken, applied.retryDelayMs);
    } else {
      ensureRunningPollScheduled(rec);
    }
  }
  triggerSyncReconcileIfNeeded(rec, remountOps);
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

  // Pillar 1 (R7 I1 + P2 #6): synchronously reset ALL prior attempt / sync /
  // invalidation / cancel state before advancing `latestStartAttemptId`.
  resetScopeTransientState(rec);

  rec.runToken += 1;
  rec.latestStartAttemptId += 1;
  rec.pollingStopped = false;
  rec.consecutivePollErrors = 0;
  rec.missingJobPolls = 0;
  const myToken = rec.runToken;
  const attemptId = rec.latestStartAttemptId;
  bindScopeRuntime(rec, { accountId, adapter, queryClient, tenantId });

  const lens: CrewTemplateLens = templateLens ?? "auto";
  const normalizedAreas =
    lens === "life_wheel" ? normalizeSelectedLifeAreas(focusAreas) : [];

  let resolveSettled!: () => void;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  const pendingHandle: PendingStartState = {
    attemptId,
    baselineJobId,
    cancelIntent: null,
    detachedByForeignHydrate: false,
    resolveSettled,
    settled,
    settledFlag: false,
    token: myToken,
    unmountedWhilePending: false,
  };
  rec.pendingStart = pendingHandle;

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
      pendingHandle.settledFlag = true;
      // Pillar 1 (R7 I1): strict attempt ownership — a superseded attempt MUST
      // exit as a 100% pure no-op without touching any cancel or scope state.
      if (
        records.get(scopeKey) !== rec ||
        attemptId !== rec.latestStartAttemptId
      ) {
        return;
      }

      const isCancelledAttempt = rec.cancelledStartAttemptIds.has(attemptId);
      const isSupersededOrForeign =
        pendingHandle.detachedByForeignHydrate || rec.runToken !== myToken;

      if (isCancelledAttempt) {
        if (rec.pendingStart === pendingHandle) rec.pendingStart = null;
        const classified = classifyCrewError(error);
        if (classified.kind === "diagnosis_cancelled") {
          rec.cancelledStartAttemptIds.delete(attemptId);
          clearPendingCancelIntentForIntent(rec, pendingHandle.cancelIntent);
          if (
            !pendingHandle.detachedByForeignHydrate &&
            rec.runToken === myToken
          ) {
            settleToIdle(rec, null);
          }
          return;
        }
        if (
          rec.state.phase === "running" &&
          rec.state.job &&
          !isLocalJobId(rec.state.job.job_id)
        ) {
          rec.cancelledStartAttemptIds.delete(attemptId);
          clearPendingCancelIntentForIntent(rec, pendingHandle.cancelIntent);
          if (!rec.state.cancelling) {
            updateRecordState(rec, { error: CANCEL_UNCONFIRMED_ERROR });
            ensureRunningPollScheduled(rec);
          }
          return;
        }
        if (
          pendingHandle.detachedByForeignHydrate &&
          rec.state.phase !== "running"
        ) {
          rec.cancelledStartAttemptIds.delete(attemptId);
          clearPendingCancelIntentForIntent(rec, pendingHandle.cancelIntent);
          return;
        }
        if (pendingHandle.cancelIntent !== null) {
          const reconcileToken =
            rec.runToken === myToken ? myToken : rec.runToken;
          await reconcilePendingCancelAfterStartError(
            rec,
            pendingHandle.cancelIntent,
            reconcileToken,
            reconcileOps,
          );
          return;
        }
        rec.cancelledStartAttemptIds.delete(attemptId);
        settleToFailed(rec, null, CANCEL_UNCONFIRMED_ERROR);
        return;
      }

      // Uncancelled attempt failed after unmount (P2-5 + R5-P2-4): keep marker
      // until bounded remount reconcile GET verifies server state with backoff.
      if (
        pendingHandle.unmountedWhilePending &&
        !pendingHandle.detachedByForeignHydrate
      ) {
        const classified = classifyCrewError(error);
        if (classified.kind === "diagnosis_cancelled") {
          clearUnreconciledPendingStart(rec, {
            expectedAttemptId: attemptId,
            resetBackoff: true,
          });
          return;
        }
        if (rec.unreconciledPendingStart?.attemptId === attemptId) {
          recordUnreconciledStartError(rec, attemptId, error);
          triggerSyncReconcileIfNeeded(rec, remountOps);
          return;
        }
        if (
          rec.state.phase !== "ready" &&
          rec.pendingCompletedSyncJob === null
        ) {
          settleToFailed(rec, null, classified);
        }
        return;
      }

      if (isSupersededOrForeign) {
        return;
      }
      if (rec.pendingStart === pendingHandle) rec.pendingStart = null;
      const classified = classifyCrewError(error);
      if (classified.kind === "diagnosis_cancelled") {
        settleToIdle(rec, null);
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

    pendingHandle.settledFlag = true;
    // Pillar 1 (R7 I1): strict attempt ownership — a superseded attempt MUST
    // exit as a 100% pure no-op on 202 arrival without touching any state.
    if (
      records.get(scopeKey) !== rec ||
      attemptId !== rec.latestStartAttemptId
    ) {
      return;
    }

    const isCancelledAttempt = rec.cancelledStartAttemptIds.has(attemptId);
    const isActiveUnreplacedAttempt =
      !pendingHandle.detachedByForeignHydrate && rec.runToken === myToken;

    // Path A (R4-P1 + R6-P1): only while this attempt is still the latest local
    // start (`attemptId === latestStartAttemptId`) and was detached by a
    // foreign tab's overview hydration may a delayed 202 send a targeted cancel
    // for its own confirmed job_id.
    if (isCancelledAttempt && !isActiveUnreplacedAttempt) {
      const detachedCancel = pendingHandle.cancelIntent;
      if (started.kind === "accepted" && detachedCancel) {
        await cancelDetachedServerJob(
          rec,
          detachedCancel,
          started.response.diagnosis_job,
          reconcileOps,
        );
      } else {
        rec.cancelledStartAttemptIds.delete(attemptId);
        clearPendingCancelIntentForIntent(rec, detachedCancel);
      }
      return;
    }

    // Invariant (P2-5 + R7 P2 #7): fast unmount/remount (even after pre-202
    // probes exhausted) while uncancelled POST /diagnose was still in flight
    // MUST NOT drop the late-arriving 202 response.
    const isRecoverableUnmountedStart =
      !isCancelledAttempt &&
      pendingHandle.unmountedWhilePending &&
      !pendingHandle.detachedByForeignHydrate;

    const isRecoverableDetachedStart =
      !isCancelledAttempt &&
      pendingHandle.detachedByForeignHydrate &&
      started.kind === "accepted" &&
      !(
        rec.state.phase === "running" &&
        rec.state.job?.job_id === started.response.diagnosis_job.job_id
      ) &&
      !isJobAlreadyTerminated(rec, started.response.diagnosis_job.job_id) &&
      !isJobSettledOrSuperseded(
        rec,
        started.response.diagnosis_job.job_id,
        started.response.diagnosis_job,
      ) &&
      (isTerminalJobStatus(started.response.diagnosis_job.status) ||
        canAdoptRunningJob(rec, started.response.diagnosis_job));

    if (
      !isActiveUnreplacedAttempt &&
      !isRecoverableUnmountedStart &&
      !isRecoverableDetachedStart
    ) {
      return;
    }
    if (rec.pendingStart === pendingHandle) rec.pendingStart = null;

    let adoptToken = myToken;
    if (isRecoverableUnmountedStart || isRecoverableDetachedStart) {
      invalidateActivePoll(rec);
      rec.runToken += 1;
      adoptToken = rec.runToken;
    }

    const clearUnreconciledIfAttempt = (
      targetAttemptId: number,
      resetBackoff = true,
    ) => {
      clearUnreconciledPendingStart(rec, {
        expectedAttemptId: targetAttemptId,
        resetBackoff,
      });
    };

    if (started.kind === "accepted") {
      await settleAcceptedStartDiagnosis(
        rec,
        {
          accountId,
          adapter,
          adoptToken,
          attemptId,
          clearUnreconciledIfAttempt,
          crewStateVersion: started.response.crew_state_version,
          hasActiveConsumers: hasActiveConsumers(rec),
          isCancelledAttempt,
          isRecoverableUnmountedStart,
          pendingHandle,
          previousServerJobId,
          queryClient,
          serverJob: started.response.diagnosis_job,
          tenantId,
        },
        reconcileOps,
      );
      return;
    }

    settleSyncCompletedStartDiagnosis(
      rec,
      {
        accountId,
        attemptId,
        clearUnreconciledIfAttempt,
        optimisticJob,
        pendingHandle,
        queryClient,
        response: started.response,
        tenantId,
      },
      reconcileOps,
    );
  } finally {
    pendingHandle.settledFlag = true;
    pendingHandle.resolveSettled();
    // Pillar 1 (R7 I1): strict attempt ownership — a superseded attempt MUST
    // NEVER mutate `rec` in `finally` teardown.
    if (
      records.get(scopeKey) === rec &&
      attemptId === rec.latestStartAttemptId
    ) {
      if (rec.pendingStart === pendingHandle) rec.pendingStart = null;
      rec.cancelledStartAttemptIds.delete(attemptId);
      if (
        pendingHandle.cancelIntent &&
        !pendingHandle.cancelIntent.reconcilingAfterStartError
      ) {
        clearPendingCancelIntentForIntent(rec, pendingHandle.cancelIntent);
      }
    }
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
    if (pending.cancelIntent !== null) {
      await pending.cancelIntent.settled;
      return;
    }
    let resolveCancelSettled!: () => void;
    const cancelSettled = new Promise<void>((resolve) => {
      resolveCancelSettled = resolve;
    });
    const cancelIntent: PendingCancelIntent = {
      baselineJobId: pending.baselineJobId,
      cancelOptions: options,
      reconcilingAfterStartError: false,
      resolveSettled: resolveCancelSettled,
      settled: cancelSettled,
      startAttemptId: pending.attemptId,
    };
    rec.cancelledStartAttemptIds.add(pending.attemptId);
    rec.pendingCancelIntentsByAttempt.set(pending.attemptId, cancelIntent);
    pending.cancelIntent = cancelIntent;
    rec.pendingCancelIntent = cancelIntent;
    updateRecordState(rec, {
      cancelling: true,
      error: null,
      minimizedNotice: false,
    });
    await cancelIntent.settled;
    return;
  }

  if (rec.pendingCancelIntent !== null && isLocalJobId(currentJobId)) {
    await rec.pendingCancelIntent.settled;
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

function teardownScopeRecord(rec: InternalScopeRecord): void {
  resetScopeTransientState(rec);
  rec.runToken += 1;
  rec.pollingStopped = true;
}

export function resetCrewDiagnosisScope(scopeKey: string): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  teardownScopeRecord(rec);
  rec.state = createEmptyState(scopeKey);
  records.delete(scopeKey);
  emit();
}

export function setCrewDiagnosisPollIntervalForTests(ms: number): void {
  pollIntervalMs = ms;
}

export function getCrewDiagnosisActiveTimerCountForTests(
  scopeKey: string,
): number {
  const rec = records.get(scopeKey);
  if (!rec) return 0;
  return (
    (rec.pollTimer !== null ? 1 : 0) +
    (rec.noticeTimer !== null ? 1 : 0) +
    (rec.syncTimer !== null ? 1 : 0)
  );
}

export function resetCrewDiagnosisStoreForTests(): void {
  for (const rec of records.values()) {
    teardownScopeRecord(rec);
  }
  records.clear();
  clearUnresolvedOverviewFlightsForTests();
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  emit();
}
