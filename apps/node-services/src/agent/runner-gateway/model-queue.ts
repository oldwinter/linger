import {
  INTERACTIVE_PRIORITY,
  isBackgroundModelCall,
  isFastBackgroundCall,
  isModelCallKind,
  isOfflineBatchModelCall,
  RunPriority,
  type ModelLease,
  type ModelLeaseResult,
} from "../../model-tasks.js";
import { ModelPlaces, type ModelPlace } from "./model-places.js";
import { logAgentEvent } from "../observability/agent-log.js";
import {
  AdaptiveLimit,
  BATCH_MIN_OUTPUT_TOKENS,
  Occupancy,
  type ConcurrencyRange,
  type ModelSignal,
} from "./adaptive-limit.js";
import {
  logModelQueueBatchObserved,
  logModelQueueFinished,
  logModelQueueLatencySampled,
  logModelQueueLimitChanged,
  logModelQueueProbeFailed,
} from "./model-queue-log.js";
import type { ModelQueueHealth } from "../../companion-health.js";
import {
  buildModelQueueHealth,
  endpointKey,
  isByokModelId,
} from "./model-queue-health.js";
import { ModelQueueLimitCache } from "./model-queue-limit-cache.js";
export { isByokModelId };
import {
  findRuntimeModel,
  type LocalRuntimeModelCatalog,
  type LocalRuntimeType,
} from "./local-computer-management.js";
import {
  isForegroundInteractiveWork,
  isHostUnderPressure,
  shouldDeferForHostPressure,
  type HostAdmissionGate,
} from "./host-admission.js";
import {
  CONSTRAINED_LOCAL_VRAM_MAX_BYTES,
  endpointLocality,
  endpointConcurrency,
  isWaiterAborted,
  priorityOf,
  safeNotifyQueuePosition,
  sameModelEndpoint,
  waiterCap,
  type EndpointLocality,
  type ModelWork,
} from "./model-queue-helpers.js";
export {
  CONSTRAINED_LOCAL_VRAM_MAX_BYTES,
  endpointLocality,
  endpointConcurrency,
  sameModelEndpoint,
  type ModelWork,
};
export interface ModelEndpoint {
  readonly computerId: string;
  readonly runtimeType: LocalRuntimeType;
  readonly model?: string;
}

/**
 * Resolves a caller-supplied model selector (including `"pi-default"` and
 * legacy local/BYOK Pi aliases) against the Computer's Runtime catalog so
 * operations, model invocations, and session compactions share one lane.
 */
export function resolveQueueEndpoint(
  computerId: string,
  runtimeType: LocalRuntimeType,
  requestedModel: string | undefined,
  catalog: LocalRuntimeModelCatalog,
): ModelEndpoint {
  const resolvedModel = requestedModel
    ? (findRuntimeModel(catalog, runtimeType, requestedModel)?.id ??
      requestedModel)
    : undefined;
  return {
    computerId,
    runtimeType,
    ...(resolvedModel ? { model: resolvedModel } : {}),
  };
}

/** How long interactive work waits for a place before the log says who
 * holds the places and why none of them yields. */
/** Raised when speculative work skips queueing on a busy single-slot endpoint. */
export class ModelQueueSkippedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelQueueSkippedError";
  }
}

export const INTERACTIVE_STALL_MS = 30_000;

/** Locality protection after a completed background chain step. */
export const CHAIN_NEXT_STEP_MS = 1_000;

/** Cache protection between interactive turns on constrained local models. */
export { CONSTRAINED_LOCAL_FOREGROUND_QUIET_MS } from "./model-queue-helpers.js";

const GATE_BACKOFF_INITIAL_MS = 5_000;
const GATE_BACKOFF_MAX_MS = 60_000;
/** Outcomes that prove a half-open recovery probe reached and completed on the endpoint. */
const HALF_OPEN_SUCCESS_OUTCOMES: ReadonlySet<string> = new Set([
  "completed",
  "output_limited",
  "operation.completed",
  "compacted",
  "nothing_to_compact",
]);
/** Maximum age of already-active matching background leases that may join a
 * freshly formed comparable batch cohort (e.g., Promise.all fan-out). */
const COHORT_JOIN_WINDOW_MS = 250;
/** Recent occupancy window inspected when an overload signal arrives so a
 * concurrent wave whose peers just finished still registers peak >= 2. */
const OVERLOAD_CONCURRENCY_WINDOW_MS = 5_000;

function isByokManagedRange(range: ConcurrencyRange): boolean {
  return Boolean(range.fixed) || range.strategy === "batch_tps";
}
interface Waiter {
  readonly affinity?: string;
  readonly enqueuedAt: number;
  readonly model?: string;
  readonly warmGroup?: string;
  readonly shareWarmGroup?: boolean;
  readonly kind: string;
  readonly key: string;
  readonly botId?: string;
  readonly batchKey?: string;
  readonly priority: () => number;
  readonly seq: number;
  readonly signal?: AbortSignal;
  readonly chain?: AbortSignal;
  readonly resumeLeaseId?: symbol;
  readonly onQueuePosition?: (queueAhead: number) => void;
  lastQueueAhead: number;
  loggedHostPressure?: boolean;
  readonly admit: (leaseId: symbol) => void;
  readonly reject: (error: unknown) => void;
  readonly onAbort: () => void;
}

interface ProbeWave {
  readonly target: number;
  /** True once the wave reached `target` concurrent units; further
   * admissions stay at steady-state admissionLimit until the wave finishes. */
  filled: boolean;
  /** Active leases belonging to this probe wave. */
  readonly leases: Set<symbol>;
}

interface BatchCohort {
  readonly mode: "baseline" | "trial";
  readonly batchKey: string;
  readonly concurrency: number;
  readonly targetSize: number;
  readonly readyAt: number;
  admitted: number;
  sampled: number;
  completed: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  lastEndedAt: number;
  readonly leases: Set<symbol>;
}

interface EndpointCooldownGate {
  cooldownUntil: number;
  backoffMs: number;
  halfOpenPending: boolean;
  halfOpenLeaseId?: symbol;
}

/** Maximum consecutive fast-background (`triage`) admissions allowed ahead of
 * an older waiting offline batch task before guaranteeing a batch turn so
 * continuous overlapping triage cannot starve `memory` / `wiki` / `agent_memory`. */
const MAX_FAST_LANE_STREAK_BEFORE_BATCH = 4;

interface EndpointState {
  readonly key: string;
  readonly endpoint: ModelEndpoint;
  readonly places: ModelPlaces;
  readonly active: number;
  model?: string;
  locality: EndpointLocality;
  wake?: { readonly at: number; readonly timer: ReturnType<typeof setTimeout> };
  /** Operations temporarily suspended while waiting on background tools. */
  suspended: number;
  /** Active units that are not yieldable background calls. */
  activeNonBackground: number;
  /** Consecutive fast-background (`triage`) admissions while an older offline batch waiter waited. */
  fastLaneStreak: number;
  /** Active foreground interactive leases (chat / approval / live voice). */
  readonly activeInteractiveLeases: Set<symbol>;
  /** Active yieldable background leases carrying a batchKey, with admit time. */
  readonly activeBatchLeases: Map<
    symbol,
    { readonly batchKey: string; readonly startedAt: number }
  >;
  probeWave?: ProbeWave;
  batchCohort?: BatchCohort;
  /** A timed request lies within its unit's place, so the history never
   * needs to outlive an idle endpoint. */
  readonly occupancy: Occupancy;
  readonly waiting: Waiter[];
  /** True once rejectWaiters ran for this computer so idle prune evicts its limit. */
  evictLimitOnPrune?: boolean;
}

/** Admits the highest ranked eligible waiter on each endpoint. Only active
 * leases contribute to occupancy measurements and preemption decisions. */
export class ModelQueue {
  readonly #endpoints = new Map<string, EndpointState>();
  /** Bounded cache of per-endpoint AdaptiveLimit, endpoint descriptors, and pause flags. */
  readonly #limitCache = new ModelQueueLimitCache<ModelEndpoint>();
  /** Shared BYOK overload cooldown gate per endpoint. */
  readonly #gates = new Map<string, EndpointCooldownGate>();
  readonly #botActive = new Map<string, number>();
  #seq = 0;

  constructor(
    private readonly concurrency: (endpoint: ModelEndpoint) => ConcurrencyRange,
    private readonly now: () => number = Date.now,
    private readonly onInteractiveWait?: (
      endpoint: ModelEndpoint,
      priority: number,
      count: number,
    ) => void,
    /** The Runs holding places on endpoint and why each cannot yield. */
    private readonly describeHolders?: (
      endpoint: ModelEndpoint,
    ) => readonly Record<string, unknown>[],
    /** Whether background calls on endpoint can be stopped for interactive work. */
    private readonly canYieldBackground: (
      endpoint: ModelEndpoint,
    ) => boolean = () => true,
    private readonly localityForEndpoint: (
      endpoint: ModelEndpoint,
    ) => EndpointLocality | number = () => 0,
    private readonly hostAdmission?: HostAdmissionGate,
    private readonly botDesiredConcurrency?: number,
  ) {}

  /** A model request on endpoint finished, whoever holds its place. Pass
   * `deferDrain: true` when the finishing call is about to release its lease
   * immediately afterward so a newly eligible probe wave starts after that
   * lease releases its active place. */
  observe(
    endpoint: ModelEndpoint,
    signal: ModelSignal,
    options?: { readonly deferDrain?: boolean },
  ): void {
    const key = endpointKey(endpoint);
    const limit = this.#limit(key, endpoint);
    if (limit.range.passthrough) return;
    const state = this.#endpoints.get(key);
    const active = state?.active ?? 0;
    const saturated = (state?.waiting.length ?? 0) > 0;
    const now = this.now();
    const ended =
      now -
      (signal.type === "latency" && Number.isFinite(signal.endedMsAgo)
        ? Math.max(0, signal.endedMsAgo)
        : 0);
    const started =
      signal.type === "latency"
        ? ended -
          (Number.isFinite(signal.latencyMs)
            ? Math.max(0, signal.latencyMs)
            : 0)
        : ended - OVERLOAD_CONCURRENCY_WINDOW_MS;
    const concurrency = state?.occupancy.over(
      started,
      ended,
      limit.probing,
    ) ?? {
      mean: 0,
      peak: 0,
    };
    const { change, probeFailure, latency } = limit.observe(signal, {
      concurrency,
      saturated,
      now,
    });
    if (state && limit.probing === undefined) state.probeWave = undefined;
    if (
      isByokManagedRange(limit.range) &&
      signal.type === "overload" &&
      !state?.evictLimitOnPrune
    ) {
      if (state?.batchCohort) state.batchCohort = undefined;
      this.#recordGateOverload(key, state, endpoint, signal, now);
    }
    if (state?.batchCohort && limit.range.strategy === "batch_tps") {
      if (signal.type === "latency") {
        if (
          signal.source === "call" &&
          signal.batchKey === state.batchCohort.batchKey
        ) {
          const outputTokens = signal.outputTokens ?? 0;
          if (outputTokens < BATCH_MIN_OUTPUT_TOKENS) {
            this.#abortBatchCohort(state, limit);
          } else {
            state.batchCohort.sampled += 1;
            state.batchCohort.totalInputTokens += signal.inputTokens ?? 0;
            state.batchCohort.totalOutputTokens += outputTokens;
            state.batchCohort.lastEndedAt = Math.max(
              state.batchCohort.lastEndedAt,
              ended,
            );
          }
        } else if (signal.source !== "call") {
          this.#abortBatchCohort(state, limit);
        }
      }
    }
    if (latency)
      logModelQueueLatencySampled(endpoint, latency, concurrency, {
        active,
        waiting: state?.waiting.length ?? 0,
        limit: limit.value,
        probing: limit.probing,
        ceiling: limit.ceiling,
      });
    if (probeFailure)
      logModelQueueProbeFailed(
        endpoint,
        limit.value,
        probeFailure,
        limit.ceiling,
      );
    if (change) {
      logModelQueueLimitChanged(endpoint, change, limit.ceiling);
      if (state && !options?.deferDrain) this.#drain(state);
      return;
    }
    if (
      state &&
      !options?.deferDrain &&
      ((!limit.probing && limit.canStartProbe(now)) ||
        now >= limit.nextRecoveryAt())
    )
      this.#drain(state);
  }

  /** Waits for the work's turn; aborting stops waiting. */
  async acquire(
    endpoint: ModelEndpoint,
    work: ModelWork,
    signal: AbortSignal,
    onQueueWait?: (queueAhead: number) => void,
  ): Promise<ModelLease> {
    const waitSignal =
      work.chain && work.chain !== signal
        ? AbortSignal.any([signal, work.chain])
        : signal;
    waitSignal.throwIfAborted();
    if (work.skipWhenSingleSlotBusy) {
      const state = this.#state(endpoint);
      const limit = this.#limit(state.key, state.endpoint);
      const now = this.now();
      state.places.reconcile(limit.value, now);
      const gate = isByokManagedRange(limit.range)
        ? this.#gates.get(state.key)
        : undefined;
      if (
        limit.value === 1 &&
        (state.active > 0 ||
          (gate !== undefined &&
            (now < gate.cooldownUntil || gate.halfOpenLeaseId !== undefined)))
      ) {
        this.#prune(state);
        throw new ModelQueueSkippedError(
          "Skipped speculative warmup on busy single-slot endpoint",
        );
      }
    }

    const queuedAt = this.now();
    const seq = this.#seq++;
    const state = this.#state(endpoint);
    state.evictLimitOnPrune = false;
    const limit = this.#limit(state.key, endpoint);
    if (limit.range.passthrough) {
      return this.#acquirePassthrough(state, work, queuedAt);
    }
    const { priority } = work;
    // A raise keeps the arrival order within the new priority.
    const unsubscribe =
      priority instanceof RunPriority
        ? priority.onRaise(() => this.#drain(state))
        : undefined;
    const value = () => priorityOf(work);
    let stall: ReturnType<typeof setTimeout> | undefined;
    const watchStall = () => {
      stall = setTimeout(() => {
        if (value() > INTERACTIVE_PRIORITY) return watchStall();
        logAgentEvent("warn", "model_queue.interactive_waiting", {
          kind: work.kind,
          key: work.key.slice(0, 200),
          priority: value(),
          computer_id: endpoint.computerId,
          runtime_type: endpoint.runtimeType,
          waited_ms: this.now() - queuedAt,
          active: state.active,
          waiting: state.waiting.length,
          limit: this.#limitCache.get(state.key)?.value,
          holders: this.describeHolders?.(endpoint) ?? [],
        });
      }, INTERACTIVE_STALL_MS);
      stall.unref?.();
    };
    if (priority instanceof RunPriority || priority <= INTERACTIVE_PRIORITY)
      watchStall();
    let leaseId: symbol;
    try {
      leaseId = await new Promise<symbol>((resolve, reject) => {
        const onAbort = () => {
          if (this.#removeWaiter(state, waiter)) {
            this.#notifyQueuePositions(state);
          }
          this.#drainAfterAbort(state);
          reject(waitSignal.reason);
        };
        const waiter: Waiter = {
          kind: work.kind,
          key: work.key,
          ...(work.botId ? { botId: work.botId } : {}),
          affinity: work.affinity,
          ...this.#waiterLocality(endpoint, queuedAt),
          ...(work.warmGroup ? { warmGroup: work.warmGroup } : {}),
          ...(work.shareWarmGroup ? { shareWarmGroup: true } : {}),
          ...(work.batchKey ? { batchKey: work.batchKey } : {}),
          priority: value,
          seq,
          signal: waitSignal,
          ...(work.chain ? { chain: work.chain } : {}),
          ...(onQueueWait ? { onQueuePosition: onQueueWait } : {}),
          lastQueueAhead: -1,
          admit: (id) => {
            if (waiter.lastQueueAhead > 0) safeNotifyQueuePosition(waiter, 0);
            resolve(id);
          },
          reject,
          onAbort,
        };
        state.waiting.push(waiter);
        waitSignal.addEventListener("abort", onAbort, { once: true });
        this.#drain(state);
      });
    } finally {
      clearTimeout(stall);
      unsubscribe?.();
    }
    return this.#lease(state, endpoint, work, queuedAt, seq, leaseId);
  }

  /** Waiting work first in line and blocked asks lower work holding places to
   * yield: interactive work clears a place, and non-background work trims
   * background calls left above its steady-state cap after a probe aborts. */
  recheckInteractiveWait(endpoint: ModelEndpoint): void {
    const state = this.#endpoints.get(endpointKey(endpoint));
    if (state?.waiting.length) this.#drain(state);
  }

  /** Re-evaluates the endpoint limit after models or local-model probe state change and wakes waiters. */
  refreshEndpoint(endpoint: ModelEndpoint): void {
    const keys = new Map<string, ModelEndpoint>();
    if (endpoint.model !== undefined) {
      keys.set(endpointKey(endpoint), endpoint);
    } else {
      const base = endpointKey(endpoint);
      const prefix = `${base}\n`;
      const matches = (key: string): boolean =>
        key === base || key.startsWith(prefix);
      for (const [key, state] of this.#endpoints) {
        if (matches(key)) keys.set(key, state.endpoint);
      }
      for (const [key, cachedEndpoint] of this.#limitCache.endpoints) {
        if (matches(key) && !keys.has(key)) keys.set(key, cachedEndpoint);
      }
      if (keys.size === 0) keys.set(base, endpoint);
    }
    for (const [key, target] of keys) {
      const state = this.#endpoints.get(key);
      if (state) {
        state.evictLimitOnPrune = false;
        const locality = this.#locality({ ...target, model: state.model });
        const becameLoaded =
          state.locality.hasLoadedModel === false &&
          locality.hasLoadedModel === true;
        if (
          !becameLoaded &&
          (locality.modelIdentity !== state.locality.modelIdentity ||
            locality.foregroundHoldMs !== state.locality.foregroundHoldMs ||
            locality.singleSlotForegroundHoldMs !==
              state.locality.singleSlotForegroundHoldMs)
        )
          state.places.invalidate();
        state.locality = locality;
        this.#drain(state);
        continue;
      }
      if (this.#limitCache.has(key)) {
        this.#limit(key, target);
      }
    }
  }

  /** Re-evaluates all endpoints on computerId after host memory pressure relaxes or load drops. */
  refreshComputer(computerId: string): void {
    for (const state of [...this.#endpoints.values()]) {
      if (state.endpoint.computerId !== computerId) continue;
      if (state.waiting.length > 0) {
        this.#drain(state);
      }
    }
  }

  pause(endpoint: ModelEndpoint): boolean {
    const key = endpointKey(endpoint);
    if (this.#limit(key, endpoint).range.passthrough) return false;
    const changed = !this.#limitCache.paused.has(key);
    this.#limitCache.paused.add(key);
    const state = this.#endpoints.get(key);
    if (state) {
      state.evictLimitOnPrune = false;
      this.#wakeAt(state, Infinity);
      this.#notifyQueuePositions(state);
    }
    return changed;
  }
  resume(endpoint: ModelEndpoint): boolean {
    const key = endpointKey(endpoint);
    if (!this.#limitCache.paused.has(key)) return false;
    if (this.#limit(key, endpoint).range.passthrough) return false;
    const changed = this.#limitCache.paused.delete(key);
    const state = this.#endpoints.get(key);
    if (state) {
      state.evictLimitOnPrune = false;
      if (changed) this.#drain(state);
    }
    return changed;
  }
  cancelWaiting(endpoint: ModelEndpoint, key: string): boolean {
    const endpointKeyValue = endpointKey(endpoint);
    const state = this.#endpoints.get(endpointKeyValue);
    if (!state) return false;
    if (this.#limit(endpointKeyValue, endpoint).range.passthrough) return false;
    const waiter = state.waiting.find((candidate) => candidate.key === key);
    if (!waiter) return false;
    this.#removeWaiter(state, waiter);
    waiter.reject(new DOMException("Model queue wait canceled", "AbortError"));
    this.#drainAfterAbort(state);
    return true;
  }
  healthSummary(computerId?: string): ModelQueueHealth {
    return buildModelQueueHealth({
      now: this.now(),
      computerId,
      states: this.#endpoints,
      paused: this.#limitCache.paused,
      limits: this.#limitCache.limits,
      limitEndpoints: this.#limitCache.endpoints,
      gates: this.#gates,
      ...(this.hostAdmission ? { hostAdmission: this.hostAdmission } : {}),
      ...(this.botDesiredConcurrency !== undefined
        ? { desiredConcurrency: this.botDesiredConcurrency }
        : {}),
      ...(this.botDesiredConcurrency !== undefined
        ? { botActive: this.#botActive }
        : {}),
    });
  }

  /** The Computer is gone; work waiting for it fails with error. */
  rejectWaiters(computerId: string, error: unknown): void {
    for (const state of [...this.#endpoints.values()]) {
      if (state.endpoint.computerId !== computerId) continue;
      for (const waiter of state.waiting.splice(0)) {
        waiter.signal?.removeEventListener("abort", waiter.onAbort);
        waiter.reject(error);
      }
      state.places.invalidate();
      this.#wakeAt(state, Infinity);
      this.#clearGate(state.key);
      state.evictLimitOnPrune = true;
      this.#prune(state);
    }
    for (const key of [...this.#gates.keys()]) {
      if (key.startsWith(`${computerId}\n`)) {
        this.#clearGate(key);
      }
    }
    this.#limitCache.disconnectComputer(computerId, this.now(), (key) =>
      this.#isLimitProtected(key),
    );
  }

  #locality(endpoint: ModelEndpoint): EndpointLocality {
    const locality = this.localityForEndpoint(endpoint);
    return typeof locality === "number"
      ? { foregroundHoldMs: locality }
      : locality;
  }

  #endpointModelIdentity(endpoint: ModelEndpoint): string | undefined {
    if (endpoint.runtimeType === "dsh") {
      const normalized = normalizeDshModelId(endpoint.model);
      return normalized || undefined;
    }
    return normalizeLocalPiModel(endpoint.model);
  }

  #waiterLocality(endpoint: ModelEndpoint, enqueuedAt: number) {
    return {
      model: this.#endpointModelIdentity(endpoint),
      enqueuedAt,
    };
  }

  #effectiveForegroundHoldMs(
    locality: EndpointLocality,
    limit: AdaptiveLimit | undefined,
  ): number {
    if (locality.foregroundHoldMs > 0) return locality.foregroundHoldMs;
    return limit?.value === 1 ? (locality.singleSlotForegroundHoldMs ?? 0) : 0;
  }

  #waiterLocalityDeadlineAt(
    state: EndpointState,
    waiter: Waiter,
    limit: AdaptiveLimit | undefined,
  ): number {
    const locality =
      waiter.model === state.model
        ? state.locality
        : this.#locality({ ...state.endpoint, model: waiter.model });
    const holdMs = this.#effectiveForegroundHoldMs(locality, limit);
    return waiter.enqueuedAt + Math.max(CHAIN_NEXT_STEP_MS, holdMs);
  }

  #state(endpoint: ModelEndpoint): EndpointState {
    const key = endpointKey(endpoint);
    let state = this.#endpoints.get(key);
    if (!state) {
      state = {
        key,
        endpoint,
        places: new ModelPlaces(),
        get active() {
          return this.places.activeLeases.size;
        },
        model: this.#endpointModelIdentity(endpoint),
        locality: this.#locality(endpoint),
        suspended: 0,
        activeNonBackground: 0,
        fastLaneStreak: 0,
        activeInteractiveLeases: new Set(),
        activeBatchLeases: new Map(),
        occupancy: new Occupancy(this.now()),
        waiting: [],
      };
      this.#endpoints.set(key, state);
    }
    return state;
  }

  #isLimitProtected(key: string): boolean {
    return this.#endpoints.has(key) || this.#gates.has(key);
  }

  /** The endpoint's limit; it starts over when its models change link. */
  #limit(key: string, endpoint: ModelEndpoint): AdaptiveLimit {
    const { limit, reset } = this.#limitCache.resolve(
      key,
      endpoint,
      this.concurrency(endpoint),
      this.now(),
      (candidateKey) => this.#isLimitProtected(candidateKey),
      this.#endpoints.size + this.#gates.size,
    );
    if (reset) this.#clearGate(key);
    return limit;
  }

  /** Immediately admits cloud and proxy work with zero queueing, zero
   * backpressure deferral, and zero adaptive throttling while retaining
   * lightweight active/suspended counters for health observability. */
  #acquirePassthrough(
    state: EndpointState,
    work: ModelWork,
    startedAt: number,
  ): ModelLease {
    const leaseId = Symbol();
    const nonBackground = !isBackgroundModelCall(work.kind);
    const owner = {
      affinity: work.affinity,
      chain: work.chain,
      model: state.model,
      priority: () => priorityOf(work),
    };
    const occupyNow = (now: number) => {
      const place = state.places.select(owner, Infinity, Infinity, now)!;
      state.places.occupy(place, leaseId, owner);
      if (nonBackground) state.activeNonBackground += 1;
      if (
        isForegroundInteractiveWork({
          kind: work.kind,
          priority: priorityOf(work),
        })
      ) {
        state.activeInteractiveLeases.add(leaseId);
      }
      state.occupancy.record(now, state.active);
    };
    occupyNow(startedAt);
    let result: ModelLeaseResult | undefined;
    let finished = false;
    let borrowers = 0;
    let suspended = false;
    let pendingSuspend = false;
    const performSuspend = () => {
      if (finished || result || suspended || borrowers > 0) return;
      pendingSuspend = false;
      suspended = true;
      state.places.finish(leaseId);
      state.activeInteractiveLeases.delete(leaseId);
      state.suspended += 1;
      if (nonBackground) state.activeNonBackground -= 1;
      state.occupancy.record(this.now(), state.active);
      if (state.waiting.length > 0) this.#drain(state);
    };
    const finish = () => {
      if (finished || !result || borrowers > 0) return;
      finished = true;
      pendingSuspend = false;
      if (suspended) {
        state.suspended -= 1;
      } else {
        state.places.finish(leaseId);
        state.activeInteractiveLeases.delete(leaseId);
        if (nonBackground) state.activeNonBackground -= 1;
        state.occupancy.record(this.now(), state.active);
      }
      logModelQueueFinished(
        state.endpoint,
        work,
        result,
        0,
        this.now() - startedAt,
        undefined,
      );
      if (state.waiting.length > 0) this.#drain(state);
      this.#prune(state);
    };
    return {
      get suspended() {
        return suspended;
      },
      queuedMs: 0,
      borrow() {
        if (result) throw new Error("The model lease was released");
        borrowers++;
        let held = true;
        return {
          release() {
            if (!held) return;
            held = false;
            borrowers--;
            if (result) finish();
            else if (pendingSuspend && borrowers === 0) performSuspend();
          },
        };
      },
      suspend: () => {
        if (result || suspended) return;
        if (borrowers > 0) {
          pendingSuspend = true;
          return;
        }
        performSuspend();
      },
      resume: (signal) => {
        if (result) return Promise.resolve();
        if (!suspended) {
          pendingSuspend = false;
          return Promise.resolve();
        }
        const waitSignal =
          work.chain && signal
            ? AbortSignal.any([work.chain, signal])
            : (signal ?? work.chain);
        if (waitSignal?.aborted) return Promise.reject(waitSignal.reason);
        suspended = false;
        state.suspended -= 1;
        occupyNow(this.now());
        return Promise.resolve();
      },
      release: (outcome) => {
        if (result) return;
        result = outcome;
        pendingSuspend = false;
        finish();
      },
    };
  }

  /** Admission already counted the unit as active. */
  #lease(
    state: EndpointState,
    endpoint: ModelEndpoint,
    work: ModelWork,
    queuedAt: number,
    seq: number,
    leaseId: symbol,
  ): ModelLease {
    const startedAt = this.now();
    const queuedMs = Math.max(0, Math.round(startedAt - queuedAt));
    const nonBackground = !isBackgroundModelCall(work.kind);
    let result: ModelLeaseResult | undefined;
    let finished = false;
    let warmUntil: number | undefined;
    let borrowers = 0;
    let suspended = false;
    let pendingSuspend = false;
    let botLeaseHeld = Boolean(work.botId);
    let pendingResume:
      | { promise: Promise<void>; cancel: () => void }
      | undefined;
    const performSuspend = () => {
      if (finished || result || suspended || borrowers > 0) return;
      pendingSuspend = false;
      suspended = true;
      state.places.finish(leaseId);
      state.activeBatchLeases.delete(leaseId);
      state.activeInteractiveLeases.delete(leaseId);
      state.suspended += 1;
      if (nonBackground) state.activeNonBackground -= 1;
      if (botLeaseHeld) {
        botLeaseHeld = false;
        this.#releaseBotLease(work.botId);
      }
      const gate = this.#gates.get(state.key);
      if (gate?.halfOpenLeaseId === leaseId) gate.halfOpenLeaseId = undefined;
      if (state.batchCohort?.leases.has(leaseId)) {
        const limit = this.#limitCache.get(state.key);
        if (limit) this.#abortBatchCohort(state, limit);
        else state.batchCohort = undefined;
      }
      this.#releaseProbeWaveLease(state, leaseId);
      state.occupancy.record(this.now(), state.active);
      this.#drain(state);
      if (
        this.botDesiredConcurrency !== undefined ||
        isHostUnderPressure(
          this.hostAdmission,
          state.endpoint.computerId,
          this.now(),
        )
      ) {
        this.refreshComputer(state.endpoint.computerId);
      }
    };
    const finish = () => {
      if (finished || !result || borrowers > 0) return;
      finished = true;
      pendingSuspend = false;
      if (suspended) {
        state.suspended -= 1;
        this.#releaseHalfOpenLease(state, leaseId, result.outcome);
      } else {
        const now = this.now();
        const limit =
          this.#limitCache.get(state.key) ?? this.#limit(state.key, endpoint);
        const locality =
          normalizeLocalPiModel(endpoint.model) === state.model
            ? state.locality
            : this.#locality(endpoint);
        const restoreInheritedWarm =
          !this.#gates.has(state.key) &&
          this.#effectiveForegroundHoldMs(locality, limit) > 0;
        state.places.finish(
          leaseId,
          warmUntil,
          () => this.#drainAfterAbort(state),
          restoreInheritedWarm,
          now,
        );
        state.activeBatchLeases.delete(leaseId);
        state.activeInteractiveLeases.delete(leaseId);
        if (nonBackground) state.activeNonBackground -= 1;
        this.#releaseHalfOpenLease(state, leaseId, result.outcome);
        this.#releaseBatchCohortLease(state, leaseId, result.outcome);
        this.#releaseProbeWaveLease(state, leaseId);
        state.occupancy.record(now, state.active);
      }
      if (botLeaseHeld) {
        botLeaseHeld = false;
        this.#releaseBotLease(work.botId);
      }
      logModelQueueFinished(
        state.endpoint,
        work,
        result,
        queuedMs,
        this.now() - startedAt,
        this.#limitCache.get(state.key)?.value,
      );
      this.#drain(state);
      if (
        this.botDesiredConcurrency !== undefined ||
        isHostUnderPressure(
          this.hostAdmission,
          state.endpoint.computerId,
          this.now(),
        )
      ) {
        this.refreshComputer(state.endpoint.computerId);
      }
    };
    return {
      get suspended() {
        return suspended;
      },
      queuedMs,
      borrow() {
        if (result) throw new Error("The model lease was released");
        borrowers++;
        let held = true;
        return {
          release() {
            if (!held) return;
            held = false;
            borrowers--;
            if (result) finish();
            else if (pendingSuspend && borrowers === 0) performSuspend();
          },
        };
      },
      suspend: () => {
        if (result) return;
        if (suspended) {
          if (pendingResume) {
            pendingResume.cancel();
            this.#drain(state);
          }
          return;
        }
        if (borrowers > 0) {
          pendingSuspend = true;
          return;
        }
        performSuspend();
      },
      resume: (signal, onQueueWait) => {
        if (result) return Promise.resolve();
        if (!suspended) {
          pendingSuspend = false;
          return Promise.resolve();
        }
        if (pendingResume) return pendingResume.promise;
        const waitSignal =
          work.chain && signal
            ? AbortSignal.any([work.chain, signal])
            : (signal ?? work.chain);
        if (waitSignal?.aborted) return Promise.reject(waitSignal.reason);

        let waiter!: Waiter & { cancel: () => void };
        const promise = new Promise<void>((resolve, reject) => {
          const unsubscribe =
            work.priority instanceof RunPriority
              ? work.priority.onRaise(() => this.#drain(state))
              : undefined;
          const clear = () => {
            unsubscribe?.();
            pendingResume = undefined;
          };
          waiter = {
            kind: work.kind,
            key: work.key,
            ...(work.botId ? { botId: work.botId } : {}),
            affinity: work.affinity,
            ...(work.warmGroup ? { warmGroup: work.warmGroup } : {}),
            ...(work.shareWarmGroup ? { shareWarmGroup: true } : {}),
            batchKey: work.batchKey,
            ...this.#waiterLocality(endpoint, this.now()),
            priority: () => priorityOf(work),
            seq,
            signal: waitSignal,
            chain: work.chain,
            ...(onQueueWait ? { onQueuePosition: onQueueWait } : {}),
            resumeLeaseId: leaseId,
            lastQueueAhead: -1,
            admit: () => {
              suspended = false;
              state.suspended -= 1;
              if (work.botId) botLeaseHeld = true;
              if (waiter.lastQueueAhead > 0) {
                waiter.lastQueueAhead = 0;
                waiter.onQueuePosition?.(0);
              }
              clear();
              resolve();
            },
            reject: (error) => {
              clear();
              reject(error);
            },
            onAbort: () => {
              if (this.#removeWaiter(state, waiter)) {
                this.#notifyQueuePositions(state);
              }
              waiter.reject(waitSignal?.reason);
              this.#drainAfterAbort(state);
            },
            cancel: () => {
              if (this.#removeWaiter(state, waiter)) {
                this.#notifyQueuePositions(state);
              }
              clear();
              resolve();
            },
          };
          state.waiting.push(waiter);
          waitSignal?.addEventListener("abort", waiter.onAbort, { once: true });
        });
        pendingResume = { promise, cancel: waiter.cancel };
        try {
          this.#drain(state);
        } catch (error) {
          if (pendingResume?.promise === promise) {
            this.#removeWaiter(state, waiter);
            waiter.reject(error);
          }
        }
        return promise;
      },
      release: (outcome) => {
        if (result) return;
        result = outcome;
        pendingSuspend = false;
        // An outstanding borrowed call still controls the model's prefix.
        if (!suspended && borrowers === 0) {
          const holdMs = this.#warmHoldMs(
            state,
            endpoint,
            work,
            outcome.outcome,
          );
          if (holdMs > 0) warmUntil = this.now() + holdMs;
        }
        if (pendingResume) {
          pendingResume.cancel();
          if (borrowers > 0) this.#drain(state);
        }
        finish();
      },
    };
  }

  #warmHoldMs(
    state: EndpointState,
    endpoint: ModelEndpoint,
    work: ModelWork,
    outcome: string,
  ): number {
    if (this.#gates.has(state.key)) return 0;
    const limit =
      this.#limitCache.get(state.key) ?? this.#limit(state.key, endpoint);
    const isSingleSlotVoiceLive =
      work.kind === "voice_live" && limit.value === 1;
    const warmOutcome =
      outcome === "completed" ||
      outcome === "operation.completed" ||
      (isSingleSlotVoiceLive &&
        (outcome === "failed" || outcome === "output_limited"));
    if (!warmOutcome) return 0;
    if (isBackgroundModelCall(work.kind)) {
      if (state.batchCohort !== undefined || limit.probing !== undefined)
        return 0;
      return work.chain ? CHAIN_NEXT_STEP_MS : 0;
    }
    if (
      priorityOf(work) > INTERACTIVE_PRIORITY ||
      (isModelCallKind(work.kind) && !work.affinity && !isSingleSlotVoiceLive)
    )
      return 0;
    const locality =
      normalizeLocalPiModel(endpoint.model) === state.model
        ? state.locality
        : this.#locality(endpoint);
    return this.#effectiveForegroundHoldMs(locality, limit);
  }

  /** All admission paths walk the same sorted queue. A protected place or a
   * soft cap can block one waiter without blocking the waiter behind it. */
  #next(
    state: EndpointState,
    limit: AdaptiveLimit,
    now: number,
    probeCap?: number,
  ) {
    let earliestTakeoverDeadline = Infinity;
    let hasWaitingOfflineBatch = false;
    let hasEligibleOfflineBatch = false;
    for (const waiter of state.waiting) {
      if (isWaiterAborted(waiter)) continue;
      if (this.#botAtCapacity(waiter)) continue;
      if (
        isOfflineBatchModelCall(waiter.kind) &&
        !shouldDeferForHostPressure(
          this.hostAdmission,
          this.#endpoints.values(),
          state.endpoint,
          waiter,
          now,
        )
      ) {
        hasWaitingOfflineBatch = true;
      }
      const cap = probeCap ?? waiterCap(limit, waiter);
      if (state.active >= cap) continue;
      if (isOfflineBatchModelCall(waiter.kind)) {
        hasEligibleOfflineBatch = true;
      }
      earliestTakeoverDeadline = Math.min(
        earliestTakeoverDeadline,
        this.#waiterLocalityDeadlineAt(state, waiter, limit),
      );
    }
    // Once the fast lane hits its aging streak while an offline batch waiter is
    // waiting (even on multi-slot endpoints where active >= softLimit prevents
    // immediate batch admission), stop refilling the fast lane so active slots
    // drain below softLimit and the aged batch waiter cannot starve.
    const deferFastBackgroundForBatch =
      state.fastLaneStreak >= MAX_FAST_LANE_STREAK_BEFORE_BATCH &&
      (hasEligibleOfflineBatch || hasWaitingOfflineBatch);
    for (const waiter of state.waiting) {
      if (isWaiterAborted(waiter)) continue;
      if (this.#botAtCapacity(waiter)) continue;
      if (deferFastBackgroundForBatch && isFastBackgroundCall(waiter.kind)) {
        continue;
      }
      const cap = probeCap ?? waiterCap(limit, waiter);
      if (state.active >= cap) continue;
      if (
        shouldDeferForHostPressure(
          this.hostAdmission,
          this.#endpoints.values(),
          state.endpoint,
          waiter,
          now,
        )
      ) {
        continue;
      }
      const place = state.places.select(
        waiter,
        Math.max(limit.value, cap),
        earliestTakeoverDeadline,
        now,
      );
      if (place !== undefined) return { waiter, place };
    }
    return undefined;
  }

  #wakeAt(state: EndpointState, at: number): void {
    if (state.wake?.at === at) return;
    clearTimeout(state.wake?.timer);
    state.wake = undefined;
    if (!Number.isFinite(at)) return;
    const timer = setTimeout(
      () => {
        state.wake = undefined;
        if (this.#endpoints.get(state.key) === state) this.#drain(state);
      },
      Math.max(0, at - this.now()),
    );
    timer.unref?.();
    state.wake = { at, timer };
  }

  #abortProbe(state: EndpointState, limit: AdaptiveLimit): void {
    state.probeWave = undefined;
    const aborted = limit.abortProbe();
    if (aborted !== undefined)
      logAgentEvent("info", "model_queue.probe_stopped", {
        computer_id: state.endpoint.computerId,
        runtime_type: state.endpoint.runtimeType,
        limit: limit.value,
        probing: aborted,
        outcome: "aborted",
      });
  }

  #abortBatchCohort(state: EndpointState, limit: AdaptiveLimit): void {
    state.batchCohort = undefined;
    if (limit.probing !== undefined) {
      this.#abortProbe(state, limit);
    }
  }

  #releaseBatchCohortLease(
    state: EndpointState,
    leaseId: symbol,
    outcome: string,
  ): void {
    const cohort = state.batchCohort;
    if (!cohort?.leases.has(leaseId)) return;
    cohort.leases.delete(leaseId);
    cohort.completed += 1;
    const limit = this.#limitCache.get(state.key);
    if (
      (outcome !== "completed" && outcome !== "output_limited") ||
      cohort.sampled < cohort.completed
    ) {
      if (limit) this.#abortBatchCohort(state, limit);
      else state.batchCohort = undefined;
      return;
    }
    if (cohort.completed === cohort.targetSize && cohort.leases.size === 0) {
      state.batchCohort = undefined;
      if (!limit) return;
      const now = this.now();
      const wallMs = Math.max(1, cohort.lastEndedAt - cohort.readyAt);
      const decision = limit.observeBatch({
        batchKey: cohort.batchKey,
        concurrency: cohort.concurrency,
        sampleCount: cohort.completed,
        totalInputTokens: cohort.totalInputTokens,
        totalOutputTokens: cohort.totalOutputTokens,
        wallMs,
        now,
      });
      logModelQueueBatchObserved(
        state.endpoint,
        cohort,
        wallMs,
        decision,
        limit.value,
      );
      if (decision.probeFailure) {
        logModelQueueProbeFailed(
          state.endpoint,
          limit.value,
          decision.probeFailure,
          limit.ceiling,
        );
      }
      if (decision.change) {
        logModelQueueLimitChanged(
          state.endpoint,
          decision.change,
          limit.ceiling,
        );
      }
    }
  }

  #recordGateOverload(
    key: string,
    state: EndpointState | undefined,
    endpoint: ModelEndpoint,
    signal: Extract<ModelSignal, { readonly type: "overload" }>,
    now: number,
  ): void {
    if (state) {
      state.places.invalidate();
      this.#wakeAt(state, Infinity);
    }
    const reason = signal.reason ?? "transient";
    let gate = this.#gates.get(key);
    if (!gate) {
      gate = {
        cooldownUntil: 0,
        backoffMs: GATE_BACKOFF_INITIAL_MS,
        halfOpenPending: false,
      };
      this.#gates.set(key, gate);
    }
    let delayMs: number;
    if (now < gate.cooldownUntil) {
      delayMs = gate.backoffMs;
    } else {
      if (gate.halfOpenPending) {
        gate.backoffMs = Math.min(gate.backoffMs * 2, GATE_BACKOFF_MAX_MS);
      } else {
        gate.backoffMs = GATE_BACKOFF_INITIAL_MS;
      }
      delayMs = gate.backoffMs;
    }
    gate.cooldownUntil = Math.max(gate.cooldownUntil, now + delayMs);
    gate.halfOpenPending = true;
    gate.halfOpenLeaseId = undefined;
    logAgentEvent("info", "model_queue.cooldown_activated", {
      computer_id: endpoint.computerId,
      runtime_type: endpoint.runtimeType,
      reason,
      cooldown_ms: Math.max(0, gate.cooldownUntil - now),
    });
    if (state && state.waiting.some((waiter) => !isWaiterAborted(waiter))) {
      this.#wakeAt(state, gate.cooldownUntil);
    } else if (state) {
      this.#prune(state);
    }
  }

  #releaseHalfOpenLease(
    state: EndpointState,
    leaseId: symbol,
    outcome: string,
  ): void {
    const gate = this.#gates.get(state.key);
    if (!gate || gate.halfOpenLeaseId !== leaseId) return;
    gate.halfOpenLeaseId = undefined;
    if (HALF_OPEN_SUCCESS_OUTCOMES.has(outcome)) {
      this.#clearGate(state.key, state.endpoint);
    }
  }

  #clearGate(key: string, endpoint?: ModelEndpoint): boolean {
    const gate = this.#gates.get(key);
    if (!gate) return false;
    this.#gates.delete(key);
    if (endpoint) {
      logAgentEvent("info", "model_queue.cooldown_cleared", {
        computer_id: endpoint.computerId,
        runtime_type: endpoint.runtimeType,
      });
    }
    return true;
  }

  #releaseProbeWaveLease(state: EndpointState, leaseId: symbol): void {
    if (!state.probeWave) return;
    state.probeWave.leases.delete(leaseId);
    if (state.probeWave.filled && state.probeWave.leases.size === 0) {
      const limit = this.#limitCache.get(state.key);
      if (limit) this.#abortProbe(state, limit);
      else state.probeWave = undefined;
    }
  }

  #removeWaiter(state: EndpointState, waiter: Waiter): boolean {
    waiter.signal?.removeEventListener("abort", waiter.onAbort);
    const index = state.waiting.indexOf(waiter);
    if (index < 0) return false;
    state.waiting.splice(index, 1);
    return true;
  }

  #admitWaiter(
    state: EndpointState,
    { waiter: next, place }: { waiter: Waiter; place: ModelPlace },
    now: number,
    halfOpenGate?: EndpointCooldownGate,
  ): symbol {
    const leaseId = next.resumeLeaseId ?? Symbol();
    if (halfOpenGate) halfOpenGate.halfOpenLeaseId = leaseId;
    if (state.model !== next.model) {
      state.model = next.model;
      state.locality = this.#locality({ ...state.endpoint, model: next.model });
    }
    state.places.occupy(place, leaseId, next, now);
    if (next.botId) {
      this.#botActive.set(
        next.botId,
        (this.#botActive.get(next.botId) ?? 0) + 1,
      );
    }
    if (isOfflineBatchModelCall(next.kind)) {
      state.fastLaneStreak = 0;
    } else if (isFastBackgroundCall(next.kind)) {
      const hasOlderOfflineBatch = state.waiting.some(
        (waiter) =>
          waiter !== next &&
          !isWaiterAborted(waiter) &&
          isOfflineBatchModelCall(waiter.kind) &&
          waiter.seq < next.seq,
      );
      if (hasOlderOfflineBatch) {
        state.fastLaneStreak += 1;
      } else if (
        !state.waiting.some(
          (waiter) =>
            waiter !== next &&
            !isWaiterAborted(waiter) &&
            isOfflineBatchModelCall(waiter.kind),
        )
      ) {
        state.fastLaneStreak = 0;
      }
    }
    if (isBackgroundModelCall(next.kind) && next.batchKey) {
      state.activeBatchLeases.set(leaseId, {
        batchKey: next.batchKey,
        startedAt: now,
      });
    } else if (!isBackgroundModelCall(next.kind)) {
      state.activeNonBackground += 1;
    }
    if (
      isForegroundInteractiveWork({
        kind: next.kind,
        priority: next.priority(),
      })
    ) {
      state.activeInteractiveLeases.add(leaseId);
    }
    state.occupancy.record(now, state.active);
    this.#removeWaiter(state, next);
    next.admit(leaseId);
    return leaseId;
  }

  #botAtCapacity(waiter: Waiter): boolean {
    if (!waiter.botId || this.botDesiredConcurrency === undefined) return false;
    const active = this.#botActive.get(waiter.botId) ?? 0;
    return active >= this.botDesiredConcurrency;
  }

  #releaseBotLease(botId: string | undefined): void {
    if (!botId) return;
    const active = (this.#botActive.get(botId) ?? 1) - 1;
    if (active > 0) this.#botActive.set(botId, active);
    else this.#botActive.delete(botId);
  }

  #prepareProbe(state: EndpointState, limit: AdaptiveLimit, now: number): void {
    if (
      isHostUnderPressure(this.hostAdmission, state.endpoint.computerId, now)
    ) {
      if (state.batchCohort) this.#abortBatchCohort(state, limit);
      if (limit.probing !== undefined) this.#abortProbe(state, limit);
      return;
    }
    const eligibleWaiting = state.waiting.filter(
      (waiter) => !isWaiterAborted(waiter),
    );
    // A resumed lease uses confirmed capacity and stays out of probe samples.
    const backgroundOnly =
      state.activeNonBackground === 0 &&
      !eligibleWaiting.some(
        (waiter) =>
          waiter.resumeLeaseId !== undefined ||
          !isBackgroundModelCall(waiter.kind),
      ) &&
      this.canYieldBackground(state.endpoint);
    if (limit.range.strategy === "batch_tps") {
      if (!backgroundOnly && state.batchCohort) {
        this.#abortBatchCohort(state, limit);
      }
      if (state.batchCohort?.mode === "trial" && limit.probing === undefined) {
        state.batchCohort = undefined;
      }
      if (
        backgroundOnly &&
        state.places.nextExpiry === Infinity &&
        !state.batchCohort &&
        limit.value < limit.range.max &&
        state.active + eligibleWaiting.length >= limit.value + 1
      ) {
        const targetSize = limit.value + 1;
        const firstKey = eligibleWaiting[0]?.batchKey;
        const neededWaiters = targetSize - state.active;
        let earliestActive = now;
        const activeMatch =
          state.activeBatchLeases.size === state.active &&
          [...state.activeBatchLeases.values()].every((entry) => {
            if (entry.startedAt < earliestActive) {
              earliestActive = entry.startedAt;
            }
            return (
              entry.batchKey === firstKey &&
              now - entry.startedAt <= COHORT_JOIN_WINDOW_MS
            );
          });
        if (
          firstKey &&
          neededWaiters > 0 &&
          activeMatch &&
          eligibleWaiting
            .slice(0, neededWaiters)
            .every(
              (waiter) =>
                isBackgroundModelCall(waiter.kind) &&
                waiter.batchKey === firstKey,
            )
        ) {
          const readyAt = state.active > 0 ? earliestActive : now;
          if (!limit.hasBatchBaseline(firstKey)) {
            state.batchCohort = {
              mode: "baseline",
              batchKey: firstKey,
              concurrency: limit.value,
              targetSize,
              readyAt,
              admitted: state.active,
              sampled: 0,
              completed: 0,
              totalInputTokens: 0,
              totalOutputTokens: 0,
              lastEndedAt: readyAt,
              leases: new Set(state.places.activeLeases.keys()),
            };
          } else if (limit.canStartBatchProbe(now, firstKey)) {
            const probing = limit.startProbe();
            if (probing !== undefined) {
              state.batchCohort = {
                mode: "trial",
                batchKey: firstKey,
                concurrency: probing,
                targetSize: probing,
                readyAt,
                admitted: state.active,
                sampled: 0,
                completed: 0,
                totalInputTokens: 0,
                totalOutputTokens: 0,
                lastEndedAt: readyAt,
                leases: new Set(state.places.activeLeases.keys()),
              };
              logAgentEvent("info", "model_queue.probe_started", {
                computer_id: state.endpoint.computerId,
                runtime_type: state.endpoint.runtimeType,
                strategy: "batch_tps",
                batch_key: firstKey,
                limit: limit.value,
                probing,
              });
            }
          }
        }
      }
    } else {
      if (!backgroundOnly && limit.probing !== undefined) {
        this.#abortProbe(state, limit);
      }
      if (limit.probing === undefined) state.probeWave = undefined;
      if (
        backgroundOnly &&
        state.places.nextExpiry === Infinity &&
        limit.probing === undefined &&
        state.active + eligibleWaiting.length >= limit.value + 1 &&
        limit.canStartProbe(now)
      ) {
        const probing = limit.startProbe();
        if (probing !== undefined) {
          state.probeWave = {
            target: probing,
            filled: state.active >= probing,
            leases: new Set(state.places.activeLeases.keys()),
          };
          logAgentEvent("info", "model_queue.probe_started", {
            computer_id: state.endpoint.computerId,
            runtime_type: state.endpoint.runtimeType,
            limit: limit.value,
            probing,
          });
        }
      }
    }
  }

  #drainAfterAbort(state: EndpointState): void {
    // Sibling steps sharing an aborting parent must see their own abort before
    // newly freed capacity can admit them.
    queueMicrotask(() => {
      if (this.#endpoints.get(state.key) === state) this.#drain(state);
    });
  }

  #drain(state: EndpointState): void {
    state.waiting.sort((a, b) => a.priority() - b.priority() || a.seq - b.seq);
    const limit = this.#limit(state.key, state.endpoint);
    const now = this.now();
    if (limit.range.passthrough) {
      if (state.batchCohort) this.#abortBatchCohort(state, limit);
      else if (limit.probing !== undefined) this.#abortProbe(state, limit);
      for (const waiter of [...state.waiting]) {
        if (isWaiterAborted(waiter)) continue;
        const place = state.places.select(waiter, Infinity, Infinity, now)!;
        this.#admitWaiter(state, { waiter, place }, now);
      }
      this.#wakeAt(state, Infinity);
      this.#notifyQueuePositions(state);
      this.#prune(state);
      return;
    }
    if (this.#limitCache.paused.has(state.key)) {
      this.#wakeAt(state, Infinity);
      this.#notifyQueuePositions(state);
      this.#prune(state);
      return;
    }
    const recovered = limit.recover(now);
    if (recovered) {
      logModelQueueLimitChanged(state.endpoint, recovered, limit.ceiling);
    }
    state.places.reconcile(limit.value, now);
    if (limit.value >= 2) {
      state.places.clearForegroundWarm((model) => {
        const locality =
          model === state.model
            ? state.locality
            : this.#locality({ ...state.endpoint, model });
        return locality.foregroundHoldMs === 0;
      });
    }
    const gate = isByokManagedRange(limit.range)
      ? this.#gates.get(state.key)
      : undefined;
    if (gate) {
      if (now < gate.cooldownUntil) {
        if (state.batchCohort) this.#abortBatchCohort(state, limit);
        if (state.waiting.some((waiter) => !isWaiterAborted(waiter)))
          this.#wakeAt(state, gate.cooldownUntil);
        this.#notifyQueuePositions(state);
        this.#prune(state);
        return;
      }
      if (gate.halfOpenPending) {
        if (state.batchCohort) this.#abortBatchCohort(state, limit);
        if (gate.halfOpenLeaseId !== undefined) {
          this.#wakeAt(state, Infinity);
          this.#notifyQueuePositions(state);
          this.#prune(state);
          return;
        }
        const next = this.#next(state, limit, now);
        // Pressure can outlast cooldown without another heartbeat or release.
        this.#wakeAt(
          state,
          next ? Infinity : this.#nextWakeAt(state, limit, now),
        );
        if (next) this.#admitWaiter(state, next, now, gate);
        this.#notifyQueuePositions(state);
        this.#requestYield(state, limit);
        this.#prune(state);
        return;
      }
    }
    this.#prepareProbe(state, limit, now);
    while (state.waiting.length > 0) {
      const cohort = state.batchCohort;
      if (cohort && cohort.admitted >= cohort.targetSize) break;
      const probeCap =
        cohort?.concurrency ??
        (state.probeWave && !state.probeWave.filled
          ? limit.probing
          : undefined);
      const next = this.#next(state, limit, now, probeCap);
      if (!next) break;
      if (cohort && next.waiter.batchKey !== cohort.batchKey) {
        this.#abortBatchCohort(state, limit);
        continue;
      }
      const hadWarm = state.places.nextExpiry !== Infinity;
      const leaseId = this.#admitWaiter(state, next, now);
      if (cohort) {
        cohort.admitted++;
        cohort.leases.add(leaseId);
      }
      if (state.probeWave && !state.probeWave.filled) {
        state.probeWave.leases.add(leaseId);
        if (state.active >= state.probeWave.target)
          state.probeWave.filled = true;
      }
      if (
        hadWarm &&
        state.places.nextExpiry === Infinity &&
        !state.batchCohort &&
        !state.probeWave &&
        state.waiting.length > 0
      ) {
        this.#prepareProbe(state, limit, now);
      }
    }
    this.#notifyQueuePositions(state);
    this.#wakeAt(state, this.#nextWakeAt(state, limit, now));
    this.#requestYield(state, limit);
    this.#prune(state);
  }

  #nextWakeAt(state: EndpointState, limit: AdaptiveLimit, now: number): number {
    let wakeAt = state.places.nextExpiry;
    if (Number.isFinite(wakeAt)) {
      for (const waiter of state.waiting) {
        const deadline = this.#waiterLocalityDeadlineAt(state, waiter, limit);
        if (
          !isWaiterAborted(waiter) &&
          state.active < waiterCap(limit, waiter) &&
          deadline > now
        ) {
          wakeAt = Math.min(wakeAt, deadline);
        }
      }
    }
    if (state.waiting.some((waiter) => !isWaiterAborted(waiter))) {
      wakeAt = Math.min(wakeAt, limit.nextRecoveryAt());
      if (this.hostAdmission) {
        wakeAt = Math.min(
          wakeAt,
          this.hostAdmission.stalenessExpiryAt(state.endpoint.computerId, now),
        );
      }
    }
    return wakeAt;
  }

  #requestYield(state: EndpointState, limit: AdaptiveLimit): void {
    if (!this.onInteractiveWait) return;
    for (const waiter of state.waiting) {
      if (isWaiterAborted(waiter)) continue;
      const priority = waiter.priority();
      const botCap =
        waiter.botId !== undefined && this.botDesiredConcurrency !== undefined
          ? this.botDesiredConcurrency
          : Infinity;
      const excess = state.active - Math.min(waiterCap(limit, waiter), botCap);
      if (priority <= INTERACTIVE_PRIORITY && excess >= 0) {
        this.onInteractiveWait(state.endpoint, priority, excess + 1);
        return;
      }
      if (
        isFastBackgroundCall(waiter.kind) &&
        state.fastLaneStreak < MAX_FAST_LANE_STREAK_BEFORE_BATCH &&
        excess >= 0
      ) {
        this.onInteractiveWait(state.endpoint, priority, excess + 1);
        return;
      }
      if (
        !isBackgroundModelCall(waiter.kind) &&
        state.activeNonBackground === 0 &&
        excess > 0
      ) {
        this.onInteractiveWait(state.endpoint, priority, excess);
        return;
      }
    }
  }

  #notifyQueuePositions(state: EndpointState): void {
    for (let index = 0; index < state.waiting.length; index += 1) {
      safeNotifyQueuePosition(state.waiting[index]!, index + 1);
    }
  }

  #prune(state: EndpointState): void {
    if (
      state.active === 0 &&
      state.suspended === 0 &&
      state.waiting.length === 0 &&
      state.places.nextExpiry === Infinity &&
      this.#endpoints.get(state.key) === state
    ) {
      const limit = this.#limitCache.get(state.key);
      if (limit) {
        if (state.batchCohort) this.#abortBatchCohort(state, limit);
        else this.#abortProbe(state, limit);
      } else {
        state.probeWave = undefined;
        state.batchCohort = undefined;
      }
      this.#wakeAt(state, Infinity);
      this.#endpoints.delete(state.key);
      const isProtected = (key: string) => this.#isLimitProtected(key);
      if (state.evictLimitOnPrune) {
        this.#limitCache.disconnectKey(state.key, this.now(), isProtected);
      } else {
        this.#limitCache.touch(
          state.key,
          this.now(),
          isProtected,
          this.#endpoints.size + this.#gates.size,
        );
      }
    }
  }
}
import {
  normalizeDshModelId,
  normalizeLocalPiModel,
} from "@linger/service-kit/local-pi-model";
