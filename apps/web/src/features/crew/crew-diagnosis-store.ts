import type { QueryClient } from "@tanstack/react-query";
import { useSyncExternalStore } from "react";

import {
  canAdoptRunningJob,
  crewOverviewQueryKey,
  isIncomingOverviewStale,
  isJobSettledOrSuperseded,
  isLocalJobId,
  isTerminalJobStatus,
  markJobSuperseded,
  markTerminalJobConsumed,
  mergeOverviewWithFreshness,
  patchOverviewDiagnosisJobIfFresh,
  writeOverviewCacheIfFresh,
} from "./crew-diagnosis-freshness";
import {
  applyOverviewJobUpdate,
  buildDiagnosisStartSignature,
  cancelDetachedServerJob,
  clearPendingCancelIntent,
  executeServerCancel,
  reconcileDetachedPendingCancelAfterStartError,
  reconcilePendingCancelAfterStartError,
  settleTerminalServerJob,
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

type OverviewFlightOutcome =
  | { readonly kind: "ok"; readonly overview: CrewOverview }
  | { readonly kind: "error"; readonly error: unknown };

interface InFlightOverviewRequest {
  readonly adapter: CrewApiAdapter;
  readonly controller: AbortController;
  readonly isCancelReconcile: boolean;
  readonly owner: "poll" | "query" | "reconcile";
  readonly runToken: number;
  readonly seq: number;
  invalidated: boolean;
  waiters: number;
  readonly settled: Promise<OverviewFlightOutcome>;
}

interface UnreconciledPendingStartMarker {
  readonly baselineJobId: string | null;
}

interface InternalScopeRecord extends ReconcileScopeRecord {
  pollEpoch: number;
  nextStartAttemptId: number;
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
const MAX_QUERY_INVALIDATION_RETRIES = 3;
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
      completedSyncJobId: null,
      completedSyncRetries: 0,
      consecutivePollErrors: 0,
      consumedTerminalJobIds: new Set<string>(),
      dialogConsumers: 0,
      hostConsumers: 0,
      inFlightOverview: null,
      lastAcceptedOverviewSeq: 0,
      missingJobPolls: 0,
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

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("Aborted", "AbortError");
  }
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort?: () => void,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbort?.();
    return Promise.reject(createAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      onAbort?.();
      reject(createAbortError());
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", handleAbort);
        resolve(value);
      },
      (reason) => {
        signal.removeEventListener("abort", handleAbort);
        reject(reason);
      },
    );
  });
}

function startOverviewFlight(
  rec: InternalScopeRecord,
  options: {
    readonly adapter: CrewApiAdapter;
    readonly isCancelReconcile: boolean;
    readonly owner: "poll" | "query" | "reconcile";
    readonly tenantId: string;
  },
): InFlightOverviewRequest {
  rec.nextOverviewReqSeq += 1;
  const seq = rec.nextOverviewReqSeq;
  const controller = new AbortController();
  let resolveSettled!: (outcome: OverviewFlightOutcome) => void;
  const settled = new Promise<OverviewFlightOutcome>((resolve) => {
    resolveSettled = resolve;
  });

  const flight: InFlightOverviewRequest = {
    adapter: options.adapter,
    controller,
    invalidated: false,
    isCancelReconcile: options.isCancelReconcile,
    owner: options.owner,
    runToken: rec.runToken,
    seq,
    settled,
    waiters: 1,
  };
  rec.inFlightOverview = flight;

  void (async () => {
    let outcome: OverviewFlightOutcome;
    try {
      const overview = await options.adapter.getOverview(
        options.tenantId,
        controller.signal,
      );
      outcome = { kind: "ok", overview };
    } catch (error) {
      outcome = { error, kind: "error" };
    }
    if (rec.inFlightOverview === flight) {
      rec.inFlightOverview = null;
    }
    resolveSettled(outcome);
    if (flight.waiters === 0) {
      onInFlightOverviewSettled(rec);
    }
  })();

  return flight;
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
  const flight = internal.inFlightOverview;
  if (flight) {
    if (flight.isCancelReconcile && !options?.forceCancelReconcile) {
      return;
    }
    flight.invalidated = true;
    flight.controller.abort();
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
    rec.pendingStart !== null ||
    rec.pendingCancelIntent !== null ||
    rec.state.cancelling
  ) {
    return;
  }
  if (rec.inFlightOverview !== null) {
    // True per-scope single-flight (F3 + P2-2): queue follow-up until the
    // active GET settles.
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

function onInFlightOverviewSettled(
  rec: InternalScopeRecord,
  options?: {
    readonly expectedToken?: number;
    readonly nextDelayMs?: number;
    readonly shouldScheduleNext?: boolean;
  },
): void {
  if (rec.inFlightOverview !== null) return;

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
  }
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
  if (rec.inFlightOverview !== null) {
    rec.rescheduleOnPollFinish = true;
    scheduleNextPoll(
      rec.state.scopeKey,
      rec.runToken,
      delayOverrideMs ?? (rec.inFlightOverview.invalidated ? 0 : undefined),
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
  const joinFreshInFlight = options?.joinFreshInFlight ?? false;
  const waitForInFlight = options?.waitForInFlight ?? isCancelReconcile;

  if (
    joinFreshInFlight &&
    rec.inFlightOverview !== null &&
    !rec.inFlightOverview.invalidated &&
    rec.inFlightOverview.adapter === adapter &&
    rec.inFlightOverview.runToken === expectedToken
  ) {
    const existing = rec.inFlightOverview;
    existing.waiters += 1;
    const outcome = await existing.settled;
    existing.waiters = Math.max(0, existing.waiters - 1);
    if (rec.runToken !== expectedToken || existing.invalidated) {
      if (existing.waiters === 0) onInFlightOverviewSettled(rec);
      return { kind: "aborted" };
    }
    if (outcome.kind === "error") {
      if (existing.waiters === 0) onInFlightOverviewSettled(rec);
      return { error: outcome.error, kind: "error" };
    }
    rec.lastAcceptedOverviewSeq = Math.max(
      rec.lastAcceptedOverviewSeq,
      existing.seq,
    );
    if (existing.waiters === 0) onInFlightOverviewSettled(rec);
    return { kind: "ok", overview: outcome.overview };
  }

  invalidateActivePoll(rec, { forceCancelReconcile: isCancelReconcile });

  if (rec.inFlightOverview !== null) {
    if (waitForInFlight) {
      while (rec.inFlightOverview !== null) {
        await rec.inFlightOverview.settled;
        if (rec.runToken !== expectedToken) return { kind: "aborted" };
      }
    } else {
      await Promise.resolve();
      if (rec.runToken !== expectedToken) return { kind: "aborted" };
      if (rec.inFlightOverview !== null) return { kind: "busy" };
    }
  }
  if (rec.runToken !== expectedToken) return { kind: "aborted" };

  rec.pollEpoch += 1;
  const myEpoch = rec.pollEpoch;
  const flight = startOverviewFlight(rec, {
    adapter,
    isCancelReconcile,
    owner: "reconcile",
    tenantId,
  });

  const outcome = await flight.settled;
  flight.waiters = Math.max(0, flight.waiters - 1);

  let result: SingleFlightOverviewResult;
  if (
    rec.runToken !== expectedToken ||
    (!isCancelReconcile && rec.pollEpoch !== myEpoch) ||
    flight.invalidated ||
    flight.controller.signal.aborted
  ) {
    result = { kind: "aborted" };
  } else if (outcome.kind === "error") {
    result = { error: outcome.error, kind: "error" };
  } else {
    rec.lastAcceptedOverviewSeq = Math.max(
      rec.lastAcceptedOverviewSeq,
      flight.seq,
    );
    result = { kind: "ok", overview: outcome.overview };
  }

  if (flight.waiters === 0) {
    onInFlightOverviewSettled(rec);
  }
  return result;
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

function acceptQueryOverview(
  rec: InternalScopeRecord,
  queryClient: QueryClient,
  queryKey: ReturnType<typeof crewOverviewQueryKey>,
  seq: number,
  overview: CrewOverview,
): CrewOverview {
  const cached = queryClient.getQueryData<CrewOverview>(queryKey);
  if (cached && seq < rec.lastAcceptedOverviewSeq) {
    return cached;
  }
  const merged = mergeOverviewWithFreshness(rec, cached, overview);
  if (merged === overview) {
    rec.lastAcceptedOverviewSeq = Math.max(rec.lastAcceptedOverviewSeq, seq);
  }
  return merged;
}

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
  const queryKey = crewOverviewQueryKey(tenantId, accountId);
  const rec = getOrCreateRecord(scopeKey);
  bindScopeRuntime(rec, { accountId, adapter, queryClient, tenantId });

  let invalidationRetries = 0;

  while (true) {
    if (signal?.aborted) {
      throw createAbortError();
    }

    const existing = rec.inFlightOverview;
    if (existing && (existing.invalidated || existing.adapter !== adapter)) {
      await raceWithAbortSignal(existing.settled, signal);
      continue;
    }

    const flight =
      existing ??
      startOverviewFlight(rec, {
        adapter,
        isCancelReconcile: false,
        owner: "query",
        tenantId,
      });
    if (existing) {
      flight.waiters += 1;
    }

    let callerAborted = false;
    let outcome: OverviewFlightOutcome;
    try {
      outcome = await raceWithAbortSignal(flight.settled, signal, () => {
        callerAborted = true;
        flight.waiters = Math.max(0, flight.waiters - 1);
        if (flight.waiters === 0 && !flight.isCancelReconcile) {
          flight.controller.abort();
        }
      });
    } finally {
      if (!callerAborted) {
        flight.waiters = Math.max(0, flight.waiters - 1);
      }
      if (flight.waiters === 0 && rec.inFlightOverview === null) {
        onInFlightOverviewSettled(rec);
      }
    }

    if (signal?.aborted) throw createAbortError();

    if (flight.invalidated) {
      const cached = queryClient.getQueryData<CrewOverview>(queryKey);
      if (
        outcome.kind === "ok" &&
        cached &&
        isIncomingOverviewStale(rec, cached, outcome.overview)
      ) {
        return cached;
      }
      invalidationRetries += 1;
      if (invalidationRetries <= MAX_QUERY_INVALIDATION_RETRIES) {
        continue;
      }
      if (cached) return cached;
      if (outcome.kind === "ok") return outcome.overview;
      throw outcome.error;
    }

    if (outcome.kind === "error") {
      throw outcome.error;
    }
    return acceptQueryOverview(
      rec,
      queryClient,
      queryKey,
      flight.seq,
      outcome.overview,
    );
  }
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
  if (rec.inFlightOverview !== null) {
    if (
      !rec.inFlightOverview.invalidated &&
      rec.inFlightOverview.adapter === adapter &&
      rec.inFlightOverview.runToken === expectedToken
    ) {
      clearPollTimer(rec);
      rec.pollEpoch += 1;
      flight = rec.inFlightOverview;
      flight.waiters += 1;
    } else {
      scheduleNextPoll(scopeKey, expectedToken, 0);
      return;
    }
  } else {
    clearPollTimer(rec);
    rec.pollEpoch += 1;
    flight = startOverviewFlight(rec, {
      adapter,
      isCancelReconcile: false,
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
): Promise<void> {
  const rec = records.get(scopeKey);
  if (
    !rec ||
    !hasActiveConsumers(rec) ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    if (rec && !rec.unreconciledPendingStart) {
      rec.unreconciledPendingStart = marker;
    }
    return;
  }

  const adapter = rec.activeAdapter;
  const queryClient = rec.activeQueryClient;
  const tenantId = rec.activeTenantId;
  const accountId = rec.activeAccountId;
  const expectedToken = rec.runToken;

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
  if (rec.runToken !== expectedToken) return;
  if (fetched.kind === "aborted") {
    if (!hasActiveConsumers(rec)) {
      rec.unreconciledPendingStart = marker;
    }
    return;
  }
  if (fetched.kind !== "ok") return;

  const overview = fetched.overview;
  const cached = queryClient.getQueryData<CrewOverview>(
    crewOverviewQueryKey(tenantId, accountId),
  );
  if (isIncomingOverviewStale(rec, cached, overview)) return;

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
  if (rec.runToken === expectedToken && rec.state.phase === "running") {
    scheduleNextPoll(scopeKey, expectedToken, applied.retryDelayMs);
  }
}

function triggerUnreconciledPendingStartIfNeeded(
  rec: InternalScopeRecord,
): void {
  if (
    !rec.unreconciledPendingStart ||
    !hasActiveConsumers(rec) ||
    rec.pendingStart !== null ||
    rec.pendingCancelIntent !== null ||
    !rec.activeAdapter ||
    !rec.activeQueryClient ||
    !rec.activeTenantId
  ) {
    return;
  }
  const marker = rec.unreconciledPendingStart;
  rec.unreconciledPendingStart = null;
  void reconcileUnreconciledPendingStart(rec.state.scopeKey, marker);
}

function cleanupWhenAllConsumersUnmounted(rec: InternalScopeRecord): void {
  if (hasActiveConsumers(rec)) return;
  invalidateActivePoll(rec);
  clearNoticeTimer(rec);
  rec.pollingStopped = true;

  // Invariant (F6 + P2-5): order-independent cleanup once all mounted
  // consumers (both host and dialog) have unmounted. Clear any uncancelled
  // local_* placeholder, detach its hanging pendingStart, and mark
  // `unreconciledPendingStart` so remounting within React Query's staleTime
  // still forces a real server reconciliation GET.
  if (
    rec.state.phase === "running" &&
    isLocalJobId(rec.state.job?.job_id) &&
    rec.pendingCancelIntent === null &&
    !rec.pendingStart?.cancelIntent
  ) {
    if (rec.pendingStart) {
      rec.unreconciledPendingStart = {
        baselineJobId: rec.pendingStart.baselineJobId,
      };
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

export function retainCrewDiagnosisScopeHost(
  scopeKey: string,
  runtime?: CrewScopeRuntimeBinding,
): void {
  const rec = getOrCreateRecord(scopeKey);
  bindScopeRuntime(rec, runtime);
  rec.hostConsumers += 1;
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
    if (oldPending.cancelIntent) {
      clearPendingCancelIntent(rec, oldPending.cancelIntent);
      oldPending.cancelIntent = null;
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

  const signature = buildDiagnosisStartSignature({
    focusAreas,
    focusPrompt,
    reopenSuggestionId,
    templateLens,
  });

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
    signature,
    token: myToken,
  };
  rec.pendingStart = pendingHandle;

  const lens = signature.templateLens;
  const normalizedAreas = signature.focusAreas;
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
      if (pendingHandle.detachedByForeignHydrate) {
        const detachedCancel = pendingHandle.cancelIntent;
        if (detachedCancel) {
          await reconcileDetachedPendingCancelAfterStartError(
            rec,
            detachedCancel,
            reconcileOps,
          );
        }
        return;
      }
      if (rec.runToken !== myToken) {
        if (pendingHandle.cancelIntent) {
          clearPendingCancelIntent(rec, pendingHandle.cancelIntent);
        }
        return;
      }
      if (rec.pendingStart === pendingHandle) rec.pendingStart = null;
      const classified = classifyCrewError(error);
      if (classified.kind === "diagnosis_cancelled") {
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

    // Invariant (P1): even if a foreign different-parameter job J2 hydrated
    // before our 202 returned, NEVER drop our own J1 202 response when the
    // user requested cancel for J1 -- send targeted cancel({ job_id: J1 }).
    if (pendingHandle.detachedByForeignHydrate) {
      const detachedCancel = pendingHandle.cancelIntent;
      if (detachedCancel) {
        if (started.kind === "accepted") {
          await cancelDetachedServerJob(
            rec,
            detachedCancel,
            started.response.diagnosis_job,
            reconcileOps,
          );
        } else {
          clearPendingCancelIntent(rec, detachedCancel);
        }
      }
      return;
    }

    if (rec.runToken !== myToken) {
      const residualCancel = pendingHandle.cancelIntent;
      if (
        residualCancel &&
        started.kind === "accepted" &&
        started.response.diagnosis_job.job_id !==
          residualCancel.confirmedJobId &&
        !isJobSettledOrSuperseded(rec, started.response.diagnosis_job.job_id)
      ) {
        await cancelDetachedServerJob(
          rec,
          residualCancel,
          started.response.diagnosis_job,
          reconcileOps,
        );
      }
      return;
    }
    if (rec.pendingStart === pendingHandle) rec.pendingStart = null;

    if (started.kind === "accepted") {
      const serverJob = started.response.diagnosis_job;
      if (previousServerJobId && previousServerJobId !== serverJob.job_id) {
        markJobSuperseded(rec, previousServerJobId);
      }
      if (isJobSettledOrSuperseded(rec, serverJob.job_id, serverJob)) {
        clearPendingCancelIntent(rec, pendingHandle.cancelIntent);
        return;
      }

      patchOverviewDiagnosisJobIfFresh(
        queryClient,
        tenantId,
        accountId,
        serverJob,
        started.response.crew_state_version,
        rec,
      );

      if (isTerminalJobStatus(serverJob.status)) {
        try {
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
        } finally {
          clearPendingCancelIntent(rec, pendingHandle.cancelIntent);
        }
        return;
      }

      if (!canAdoptRunningJob(rec, serverJob)) {
        clearPendingCancelIntent(rec, pendingHandle.cancelIntent);
        return;
      }
      writeTrackedSessionJobId(scopeKey, serverJob.job_id);
      if (pendingHandle.cancelIntent !== null) {
        const cancelIntent = pendingHandle.cancelIntent;
        cancelIntent.confirmedJobId = serverJob.job_id;
        updateRecordState(rec, {
          cancelling: true,
          error: null,
          job: serverJob,
          phase: "running",
        });
        try {
          await executeServerCancel(
            rec,
            cancelIntent.cancelOptions,
            serverJob.job_id,
            reconcileOps,
            myToken,
          );
        } finally {
          clearPendingCancelIntent(rec, cancelIntent);
        }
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
    clearPendingCancelIntent(rec, pendingHandle.cancelIntent);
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
    if (
      pendingHandle.cancelIntent &&
      !pendingHandle.cancelIntent.reconcilingAfterStartError &&
      !pendingHandle.cancelIntent.executingServerCancel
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
      confirmedJobId: null,
      executingServerCancel: false,
      reconcilingAfterStartError: false,
      resolveSettled: resolveCancelSettled,
      settled: cancelSettled,
      signature: pending.signature,
      startAttemptId: pending.attemptId,
    };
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

export function resetCrewDiagnosisScope(scopeKey: string): void {
  const rec = records.get(scopeKey);
  if (!rec) return;
  invalidateActivePoll(rec, { forceCancelReconcile: true });
  clearNoticeTimer(rec);
  rec.runToken += 1;
  rec.pollingStopped = true;
  rec.unreconciledPendingStart = null;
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
  rec.state = createEmptyState(scopeKey);
  records.delete(scopeKey);
  emit();
}

export function setCrewDiagnosisPollIntervalForTests(ms: number): void {
  pollIntervalMs = ms;
}

export function resetCrewDiagnosisStoreForTests(): void {
  for (const rec of records.values()) {
    invalidateActivePoll(rec, { forceCancelReconcile: true });
    clearNoticeTimer(rec);
    rec.runToken += 1;
    rec.unreconciledPendingStart = null;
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
  records.clear();
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS;
  emit();
}
