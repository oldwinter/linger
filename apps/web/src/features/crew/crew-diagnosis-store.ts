import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import {
  crewOverviewQueryKey,
  isIncomingOverviewStale,
  isLocalJobId,
  isTerminalJobStatus,
  markTerminalJobConsumed,
  mergeOverviewWithFreshness,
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
  cancelDetachedServerJob,
  clearPendingCancelIntent,
  executeServerCancel,
  reconcilePendingCancelAfterStartError,
  settleAcceptedStartDiagnosis,
  settleSyncCompletedStartDiagnosis,
  type DiagnosisCancelOptions,
  type DiagnosisReconcileOps,
  type DiagnosisScopeStateShape,
  type PendingCancelIntent,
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

interface UnreconciledPendingStartMarker {
  readonly attempt: PendingStartState;
  readonly attemptId: number;
  readonly baselineJobId: string | null;
  inFlightReconcile: boolean;
  lastReconciledMountEpoch: number;
  reconciledAfterSettle: boolean;
}

interface InternalScopeRecord extends ReconcileScopeRecord {
  pollEpoch: number;
  mountEpoch: number;
  nextOverviewReqSeq: number;
  lastAcceptedOverviewSeq: number;
  inFlightOverview: InFlightOverviewRequest | null;
  queuedPollAfterInFlight: QueuedPollRequest | null;
  rescheduleOnPollFinish: boolean;
  unreconciledPendingStart: UnreconciledPendingStartMarker | null;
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
      activeTenantId: null,
      cancelledStartAttemptIds: new Set<number>(),
      completedSyncJobId: null,
      completedSyncRetries: 0,
      consecutivePollErrors: 0,
      consumedTerminalJobIds: new Set<string>(),
      dialogConsumers: 0,
      hostConsumers: 0,
      inFlightOverview: null,
      lastAcceptedOverviewSeq: 0,
      missingJobPolls: 0,
      mountEpoch: 0,
      nextOverviewReqSeq: 0,
      nextStartAttemptId: 0,
      noticeTimer: null,
      pendingCancelIntent: null,
      pendingStart: null,
      pollEpoch: 0,
      pollTimer: null,
      pollingStopped: false,
      queuedPollAfterInFlight: null,
      rescheduleOnPollFinish: false,
      runToken: 0,
      state: createEmptyState(scopeKey),
      supersededJobIds: new Set<string>(),
      unreconciledPendingStart: null,
    };
    records.set(scopeKey, rec);
  }
  return rec;
}

function asInternalRecord(rec: ReconcileScopeRecord): InternalScopeRecord {
  return rec as InternalScopeRecord;
}

function hasActiveConsumers(rec: InternalScopeRecord): boolean {
  return rec.hostConsumers > 0 || rec.dialogConsumers > 0;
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

function clearUnreconciledPendingStartForAttempt(
  rec: InternalScopeRecord,
  attemptId: number,
): void {
  if (rec.unreconciledPendingStart?.attemptId === attemptId) {
    rec.unreconciledPendingStart = null;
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
    rec.state.phase !== "running" ||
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

  if (queued && rec.runToken === queued.token) {
    scheduleNextPoll(rec.state.scopeKey, queued.token, queued.delayMs);
    return;
  }
  if (
    options?.shouldScheduleNext &&
    options.expectedToken !== undefined &&
    rec.runToken === options.expectedToken
  ) {
    scheduleNextPoll(
      rec.state.scopeKey,
      options.expectedToken,
      options.nextDelayMs,
    );
    return;
  }
  // Invariant (P2-5): when an old GET unwinds while active consumers are
  // mounted and the scope is still `running`, seamlessly schedule the next
  // poll so rapid unmount/remount never strands `running` after 1 GET.
  if (
    (needsReschedule || hasActiveConsumers(rec)) &&
    rec.state.phase === "running" &&
    !rec.pollingStopped &&
    rec.pendingStart === null &&
    rec.pendingCancelIntent === null &&
    !rec.state.cancelling &&
    rec.pollTimer === null
  ) {
    scheduleNextPoll(rec.state.scopeKey, rec.runToken);
    return;
  }
  triggerUnreconciledPendingStartIfNeeded(rec);
}

function ensureRunningPollScheduled(
  rec: InternalScopeRecord,
  delayOverrideMs?: number,
): void {
  if (
    rec.state.phase !== "running" ||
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
    onFlightSettled: onScopeFlightSettled,
    tenantId,
    waitForInFlight: options?.waitForInFlight ?? isCancelReconcile,
  });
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
    rec.state.phase !== "running" ||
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
      if (rec.state.phase === "running" && !rec.pollingStopped) {
        shouldScheduleNext = true;
      }
      return;
    }

    const overview = outcome.overview;
    rec.consecutivePollErrors = 0;

    // Invariant (F1): validate freshness BEFORE writing to QueryClient cache.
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
      rec.runToken === expectedToken &&
      rec.pollEpoch === myEpoch &&
      rec.state.phase === "running" &&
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

async function reconcileUnreconciledPendingStart(
  scopeKey: string,
  marker: UnreconciledPendingStartMarker,
  startedMountEpoch: number,
): Promise<void> {
  const rec = records.get(scopeKey);
  if (
    !rec ||
    rec.unreconciledPendingStart !== marker ||
    !hasActiveConsumers(rec) ||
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
  // Snapshot whether the start attempt had ALREADY settled before this GET
  // was dispatched (P2-5): only a post-settle GET may clear the marker on an
  // empty overview, preventing rapid double/triple remounts from dropping it.
  const attemptSettledBeforeGet = marker.attempt.settledFlag;

  let shouldRetryOnReturn = false;
  try {
    const fetched = await fetchOverviewSingleFlight(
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
      shouldRetryOnReturn = hasActiveConsumers(rec);
      return;
    }
    if (fetched.kind !== "ok") return;

    const overview = fetched.overview;
    const cached = queryClient.getQueryData<CrewOverview>(
      crewOverviewQueryKey(tenantId, accountId),
    );
    if (isIncomingOverviewStale(rec, cached, overview)) return;

    marker.lastReconciledMountEpoch = startedMountEpoch;
    if (attemptSettledBeforeGet) {
      marker.reconciledAfterSettle = true;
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
      reconcileOps,
    );

    const foundRealNewJob = Boolean(
      applied.accepted &&
      overview.diagnosis_job &&
      overview.diagnosis_job.job_id !== marker.baselineJobId,
    );
    if (foundRealNewJob) {
      marker.attempt.detachedByForeignHydrate = true;
      if (rec.unreconciledPendingStart === marker) {
        rec.unreconciledPendingStart = null;
      }
    } else if (
      attemptSettledBeforeGet &&
      rec.unreconciledPendingStart === marker
    ) {
      rec.unreconciledPendingStart = null;
    }

    if (rec.runToken === expectedToken && rec.state.phase === "running") {
      scheduleNextPoll(scopeKey, expectedToken, applied.retryDelayMs);
    }
  } finally {
    marker.inFlightReconcile = false;
    if (
      rec.unreconciledPendingStart === marker &&
      (shouldRetryOnReturn ||
        rec.mountEpoch !== startedMountEpoch ||
        (marker.attempt.settledFlag && !marker.reconciledAfterSettle))
    ) {
      triggerUnreconciledPendingStartIfNeeded(rec);
    }
  }
}

function triggerUnreconciledPendingStartIfNeeded(
  rec: InternalScopeRecord,
): void {
  const marker = rec.unreconciledPendingStart;
  if (
    !marker ||
    marker.inFlightReconcile ||
    !hasActiveConsumers(rec) ||
    rec.pendingStart !== null ||
    rec.pendingCancelIntent !== null ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    return;
  }
  const needsMountReconcile =
    marker.lastReconciledMountEpoch !== rec.mountEpoch;
  const needsPostSettleReconcile =
    marker.attempt.settledFlag && !marker.reconciledAfterSettle;
  if (!needsMountReconcile && !needsPostSettleReconcile) {
    return;
  }
  marker.inFlightReconcile = true;
  void reconcileUnreconciledPendingStart(
    rec.state.scopeKey,
    marker,
    rec.mountEpoch,
  );
}

function cleanupWhenAllConsumersUnmounted(rec: InternalScopeRecord): void {
  if (hasActiveConsumers(rec)) return;
  invalidateActivePoll(rec);
  clearNoticeTimer(rec);
  rec.pollingStopped = true;

  // Invariant (F6 + P2-5): order-independent cleanup once all mounted
  // consumers (both host and dialog) have unmounted. Clear the visible local_*
  // placeholder, keep the in-flight startAttempt alive (do NOT bump runToken),
  // and record `unreconciledPendingStart` so remounts reconcile without
  // dropping a late-arriving 202 or losing the marker across double remounts.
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
      rec.unreconciledPendingStart = {
        attempt: pending,
        attemptId: pending.attemptId,
        baselineJobId: pending.baselineJobId,
        inFlightReconcile: false,
        lastReconciledMountEpoch: -1,
        reconciledAfterSettle: false,
      };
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
  bindScopeRuntime(rec, runtime);
  rec.hostConsumers += 1;
  rec.mountEpoch += 1;
  rec.pollingStopped = false;
  ensureRunningPollScheduled(rec);
  triggerUnreconciledPendingStartIfNeeded(rec);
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
    bindScopeRuntime(rec, runtime);
    rec.dialogConsumers += 1;
    rec.mountEpoch += 1;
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
    ensureRunningPollScheduled(rec);
    triggerUnreconciledPendingStartIfNeeded(rec);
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
  bindScopeRuntime(rec, { accountId, adapter, queryClient, tenantId });
  rec.pollingStopped = false;

  const applied = applyOverviewJobUpdate(
    rec,
    overview,
    { source: "hydrate" },
    reconcileOps,
  );
  if (
    applied.accepted &&
    rec.unreconciledPendingStart &&
    overview.diagnosis_job &&
    overview.diagnosis_job.job_id !== rec.unreconciledPendingStart.baselineJobId
  ) {
    rec.unreconciledPendingStart.attempt.detachedByForeignHydrate = true;
    rec.unreconciledPendingStart = null;
  }
  if (applied.advanced) {
    invalidateActivePoll(rec);
  }
  if (
    rec.state.phase === "running" &&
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
  triggerUnreconciledPendingStartIfNeeded(rec);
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

  invalidateActivePoll(rec, { forceCancelReconcile: true });
  clearNoticeTimer(rec);
  rec.unreconciledPendingStart = null;
  clearPendingCancelIntent(rec);

  if (rec.pendingStart) {
    const oldPending = rec.pendingStart;
    rec.pendingStart = null;
    if (
      oldPending.cancelIntent &&
      rec.pendingCancelIntent === oldPending.cancelIntent
    ) {
      rec.pendingCancelIntent = null;
    }
    oldPending.resolveSettled();
  }

  rec.runToken += 1;
  rec.nextStartAttemptId += 1;
  rec.pollingStopped = false;
  rec.consecutivePollErrors = 0;
  rec.missingJobPolls = 0;
  rec.completedSyncJobId = null;
  rec.completedSyncRetries = 0;
  const myToken = rec.runToken;
  const attemptId = rec.nextStartAttemptId;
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
      const isCancelledAttempt = rec.cancelledStartAttemptIds.has(attemptId);
      const isCurrentScopeRecord = records.get(scopeKey) === rec;
      const isSupersededOrForeign =
        !isCurrentScopeRecord ||
        pendingHandle.detachedByForeignHydrate ||
        attemptId !== rec.nextStartAttemptId ||
        rec.runToken !== myToken;

      if (isCancelledAttempt) {
        if (isSupersededOrForeign) {
          // Path B (R4-P1): superseded by a newer start (J3) or foreign J2;
          // silently clean up this attempt without calling cancel or touching J2/J3.
          rec.cancelledStartAttemptIds.delete(attemptId);
          clearPendingCancelIntent(rec, pendingHandle.cancelIntent);
          return;
        }
        if (rec.pendingStart === pendingHandle) rec.pendingStart = null;
        const classified = classifyCrewError(error);
        if (classified.kind === "diagnosis_cancelled") {
          rec.cancelledStartAttemptIds.delete(attemptId);
          clearPendingCancelIntent(rec, pendingHandle.cancelIntent);
          settleToIdle(rec, null);
          return;
        }
        if (pendingHandle.cancelIntent !== null) {
          await reconcilePendingCancelAfterStartError(
            rec,
            pendingHandle.cancelIntent,
            myToken,
            reconcileOps,
          );
          return;
        }
        rec.cancelledStartAttemptIds.delete(attemptId);
        settleToFailed(rec, null, {
          code: "CREW_CANCEL_UNCONFIRMED",
          kind: "network",
          retryable: true,
        });
        return;
      }

      // Uncancelled attempt failed after unmount (P2-5): keep marker until a
      // post-settle reconcile GET verifies server state.
      if (
        pendingHandle.unmountedWhilePending &&
        isCurrentScopeRecord &&
        !pendingHandle.detachedByForeignHydrate &&
        attemptId === rec.nextStartAttemptId
      ) {
        const classified = classifyCrewError(error);
        if (classified.kind === "diagnosis_cancelled") {
          clearUnreconciledPendingStartForAttempt(rec, attemptId);
          return;
        }
        triggerUnreconciledPendingStartIfNeeded(rec);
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
    const isCancelledAttempt = rec.cancelledStartAttemptIds.has(attemptId);
    const isCurrentScopeRecord = records.get(scopeKey) === rec;
    const isActiveUnreplacedAttempt =
      isCurrentScopeRecord &&
      !pendingHandle.detachedByForeignHydrate &&
      attemptId === rec.nextStartAttemptId &&
      rec.runToken === myToken;

    // Path A (R4-P1): even if a foreign job J2 hydrated or a newer start J3
    // superseded this attempt before 202 returned, target ONLY our exact
    // confirmed `job_id` (J1) without ever touching J2 or J3.
    if (isCancelledAttempt && !isActiveUnreplacedAttempt) {
      const detachedCancel = pendingHandle.cancelIntent;
      if (
        isCurrentScopeRecord &&
        started.kind === "accepted" &&
        detachedCancel
      ) {
        await cancelDetachedServerJob(
          rec,
          detachedCancel,
          started.response.diagnosis_job,
          reconcileOps,
        );
      } else {
        rec.cancelledStartAttemptIds.delete(attemptId);
        clearPendingCancelIntent(rec, detachedCancel);
      }
      return;
    }

    // Invariant (P2-5): fast unmount/remount while uncancelled POST /diagnose
    // was still in flight must NOT drop the late-arriving 202 response.
    const isRecoverableUnmountedStart =
      !isCancelledAttempt &&
      pendingHandle.unmountedWhilePending &&
      isCurrentScopeRecord &&
      !pendingHandle.detachedByForeignHydrate &&
      attemptId === rec.nextStartAttemptId;

    if (!isActiveUnreplacedAttempt && !isRecoverableUnmountedStart) {
      return;
    }
    if (rec.pendingStart === pendingHandle) rec.pendingStart = null;

    let adoptToken = myToken;
    if (isRecoverableUnmountedStart) {
      invalidateActivePoll(rec);
      rec.runToken += 1;
      adoptToken = rec.runToken;
    }

    const clearUnreconciledIfAttempt = (targetAttemptId: number) => {
      clearUnreconciledPendingStartForAttempt(rec, targetAttemptId);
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
    if (rec.pendingStart === pendingHandle) rec.pendingStart = null;
    rec.cancelledStartAttemptIds.delete(attemptId);
    if (
      pendingHandle.cancelIntent &&
      !pendingHandle.cancelIntent.reconcilingAfterStartError
    ) {
      clearPendingCancelIntent(rec, pendingHandle.cancelIntent);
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
  invalidateActivePoll(rec, { forceCancelReconcile: true });
  clearNoticeTimer(rec);
  rec.runToken += 1;
  rec.pollingStopped = true;
  rec.unreconciledPendingStart = null;
  rec.cancelledStartAttemptIds.clear();
  clearPendingCancelIntent(rec);
  if (rec.pendingStart) {
    const pending = rec.pendingStart;
    rec.pendingStart = null;
    if (pending.cancelIntent) {
      clearPendingCancelIntent(rec, pending.cancelIntent);
      pending.cancelIntent = null;
    }
    pending.detachedByForeignHydrate = false;
    pending.resolveSettled();
  }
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

export function resetCrewDiagnosisStoreForTests(): void {
  for (const rec of records.values()) {
    teardownScopeRecord(rec);
  }
  records.clear();
  clearUnresolvedOverviewFlightsForTests();
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  emit();
}
