import { setTimeout as delay } from "node:timers/promises";
import type { AgentLogger } from "../observability/agent-log.js";
import {
  decodeExecutionContextKey,
  type ExecutionContextRef,
} from "./context-ref.js";
import { TeamHubRuntimeStateError } from "./teamhub-runtime-state-client.js";

export interface RestoreRetryState {
  readonly categoryAttempts?: ReadonlyMap<string, number>;
  readonly accumulatedWaitMs?: number;
  readonly readyGenBefore?: number;
  readonly overrideDelayMs?: number;
}

export interface FailUnavailableWaitingResult {
  readonly skippedRunning: boolean;
  readonly failedRunIds: readonly string[];
  readonly settledSteerCount: number;
  readonly remainingWaitingCount: number;
  readonly nextEligibleAt?: string;
  readonly retryAfterMs?: number;
  readonly suspended: boolean;
}

export type FailUnavailableWaitingHandler<TRuntimeSettings> = (input: {
  readonly ref: Readonly<ExecutionContextRef>;
  readonly runtime: Readonly<TRuntimeSettings>;
  readonly error: unknown;
  readonly minWaitMs: number;
  readonly suspendIfEmpty: boolean;
  readonly signal: AbortSignal;
}) => Promise<FailUnavailableWaitingResult | "unsupported" | "not_found">;

interface InFlightScope<TRuntimeSettings> {
  readonly scopeKey: string;
  readonly generation: number;
  readonly runtime: TRuntimeSettings;
}

interface ShortCircuitedRecord {
  readonly scopeKey: string;
  readonly generation: number;
}

/**
 * Tracks monotonic per-(computerId, runtimeType) readiness generations so a
 * ready transition firing during an in-flight activation or convergence is
 * never lost behind a backoff timer, without looping on the same generation.
 * Scope generations are ref-counted and reclaimed once idle so long-lived
 * processes never accumulate stale device/runtime keys.
 */
export class ReadyWakeGenerationTracker<TRuntimeSettings> {
  readonly #generations = new Map<string, number>();
  readonly #retainedScopes = new Map<string, number>();
  readonly #inFlight = new Map<
    string,
    Map<symbol, InFlightScope<TRuntimeSettings>>
  >();
  readonly #lastShortCircuited = new Map<string, ShortCircuitedRecord>();

  get trackedScopeCount(): number {
    return this.#generations.size;
  }

  retainScope(scopeKey: string | undefined): void {
    if (scopeKey === undefined) return;
    this.#retainedScopes.set(
      scopeKey,
      (this.#retainedScopes.get(scopeKey) ?? 0) + 1,
    );
  }

  releaseScope(scopeKey: string | undefined): void {
    if (scopeKey === undefined) return;
    const count = (this.#retainedScopes.get(scopeKey) ?? 0) - 1;
    if (count > 0) {
      this.#retainedScopes.set(scopeKey, count);
      return;
    }
    this.#retainedScopes.delete(scopeKey);
    this.#pruneScope(scopeKey);
  }

  current(scopeKey: string | undefined): number | undefined {
    return scopeKey === undefined
      ? undefined
      : (this.#generations.get(scopeKey) ?? 0);
  }

  inFlightGeneration(key: string, scopeKey?: string): number | undefined {
    const entries = this.#inFlight.get(key);
    if (!entries || entries.size === 0) return undefined;
    let earliest: number | undefined;
    for (const tracked of entries.values()) {
      if (scopeKey !== undefined && tracked.scopeKey !== scopeKey) continue;
      earliest =
        earliest === undefined
          ? tracked.generation
          : Math.min(earliest, tracked.generation);
    }
    return earliest;
  }

  bump(
    matches: (target: {
      readonly ref: Readonly<ExecutionContextRef>;
      readonly runtime: Readonly<TRuntimeSettings>;
    }) => boolean,
    readyScopeKeys?: readonly string[],
  ): void {
    const bumped = new Set<string>();
    const increment = (scopeKey: string): void => {
      if (bumped.has(scopeKey) || !this.#isScopeActive(scopeKey)) return;
      bumped.add(scopeKey);
      this.#generations.set(
        scopeKey,
        (this.#generations.get(scopeKey) ?? 0) + 1,
      );
    };
    if (readyScopeKeys) {
      for (const scopeKey of readyScopeKeys) increment(scopeKey);
    }
    for (const [key, entries] of this.#inFlight) {
      let decoded: ExecutionContextRef;
      try {
        decoded = decodeExecutionContextKey(key);
      } catch {
        // Ignore malformed context keys defensively.
        continue;
      }
      for (const tracked of entries.values()) {
        if (matches({ ref: decoded, runtime: tracked.runtime })) {
          increment(tracked.scopeKey);
        }
      }
    }
  }

  async track<T>(
    key: string,
    scopeKey: string | undefined,
    runtime: TRuntimeSettings,
    operation: () => Promise<T>,
  ): Promise<T> {
    if (!scopeKey) return operation();
    const token = Symbol("in-flight");
    const tracked: InFlightScope<TRuntimeSettings> = {
      scopeKey,
      generation: this.#generations.get(scopeKey) ?? 0,
      runtime,
    };
    let entries = this.#inFlight.get(key);
    if (!entries) {
      entries = new Map();
      this.#inFlight.set(key, entries);
    }
    entries.set(token, tracked);
    try {
      return await operation();
    } finally {
      entries.delete(token);
      if (entries.size === 0 && this.#inFlight.get(key) === entries) {
        this.#inFlight.delete(key);
      }
      this.#pruneScope(scopeKey);
    }
  }

  hasNewer(
    key: string,
    scopeKey: string | undefined,
    snapshotGen: number | undefined,
  ): boolean {
    if (snapshotGen === undefined || scopeKey === undefined) return false;
    const current = this.#generations.get(scopeKey) ?? 0;
    const last = this.#lastShortCircuited.get(key);
    return (
      current > snapshotGen &&
      !(
        last !== undefined &&
        last.scopeKey === scopeKey &&
        last.generation === current
      )
    );
  }

  markShortCircuited(key: string, scopeKey: string | undefined): void {
    if (scopeKey === undefined) return;
    const prev = this.#lastShortCircuited.get(key);
    const generation = this.#generations.get(scopeKey) ?? 0;
    this.#lastShortCircuited.set(key, { scopeKey, generation });
    if (prev && prev.scopeKey !== scopeKey) {
      this.#pruneScope(prev.scopeKey);
    }
  }

  clearKey(key: string): void {
    const prev = this.#lastShortCircuited.get(key);
    this.#lastShortCircuited.delete(key);
    if (prev) this.#pruneScope(prev.scopeKey);
  }

  clear(): void {
    this.#generations.clear();
    this.#retainedScopes.clear();
    this.#inFlight.clear();
    this.#lastShortCircuited.clear();
  }

  #isScopeActive(scopeKey: string): boolean {
    if ((this.#retainedScopes.get(scopeKey) ?? 0) > 0) return true;
    for (const entries of this.#inFlight.values()) {
      for (const tracked of entries.values()) {
        if (tracked.scopeKey === scopeKey) return true;
      }
    }
    for (const record of this.#lastShortCircuited.values()) {
      if (record.scopeKey === scopeKey) return true;
    }
    return false;
  }

  #pruneScope(scopeKey: string): void {
    if (!this.#isScopeActive(scopeKey)) {
      this.#generations.delete(scopeKey);
    }
  }
}

const DEFAULT_RECHECK_DELAY_MS = 30_000;
const MIN_RECHECK_DELAY_MS = 50;
const MAX_RECHECK_DELAY_MS = 86_400_000;
const CLOCK_SKEW_CUSHION_MS = 50;
const MAX_TRANSIENT_ATTEMPTS = 4;
const TRANSIENT_BASE_DELAY_MS = 500;

export const computeUnavailableRecheckDelayMs = (
  result: Pick<FailUnavailableWaitingResult, "retryAfterMs" | "nextEligibleAt">,
): number => {
  if (
    result.retryAfterMs !== undefined &&
    Number.isFinite(result.retryAfterMs)
  ) {
    return Math.max(
      MIN_RECHECK_DELAY_MS,
      Math.min(
        MAX_RECHECK_DELAY_MS,
        Math.ceil(result.retryAfterMs) + CLOCK_SKEW_CUSHION_MS,
      ),
    );
  }
  // Never subtract client Date.now() from server next_eligible_at: cross-host
  // clock skew would turn an omitted retry_after_ms into a spin or multi-minute
  // stall. Use a bounded local recheck interval instead.
  return DEFAULT_RECHECK_DELAY_MS;
};

export const convergeUnavailableWaitingWork = async <TRuntimeSettings>(input: {
  readonly key: string;
  readonly ref: Readonly<ExecutionContextRef>;
  readonly runtime: Readonly<TRuntimeSettings>;
  readonly error: unknown;
  readonly minWaitMs: number;
  readonly scopeKey: string | undefined;
  readonly readyGenBefore: number | undefined;
  readonly signal: AbortSignal;
  readonly readyTracker: ReadyWakeGenerationTracker<TRuntimeSettings>;
  readonly isRuntimeReady?: (runtime: Readonly<TRuntimeSettings>) => boolean;
  readonly failUnavailableWaiting: FailUnavailableWaitingHandler<TRuntimeSettings>;
  readonly logger: AgentLogger;
  readonly hasDeferredRestore: () => boolean;
  readonly onSuspended: () => Promise<void>;
  readonly onRecheckLater: (
    waitMs: number,
    minWaitMs: number,
    readyGenBefore: number | undefined,
  ) => Promise<void>;
  readonly onPauseConvergence: () => void | Promise<void>;
  readonly onRecoveredDuringConvergence: () => void;
}): Promise<void> => {
  input.readyTracker.retainScope(input.scopeKey);
  const genStart =
    input.readyGenBefore ?? input.readyTracker.current(input.scopeKey);
  const hasRecovered = () =>
    input.isRuntimeReady?.(input.runtime) === true ||
    input.readyTracker.hasNewer(input.key, input.scopeKey, genStart);
  let result:
    | FailUnavailableWaitingResult
    | "unsupported"
    | "not_found"
    | undefined;
  try {
    for (let attempt = 1; attempt <= MAX_TRANSIENT_ATTEMPTS; attempt += 1) {
      if (input.signal.aborted || hasRecovered()) return;
      try {
        result = await input.failUnavailableWaiting({
          ref: input.ref,
          runtime: input.runtime,
          error: input.error,
          minWaitMs: input.minWaitMs,
          suspendIfEmpty: true,
          signal: input.signal,
        });
        break;
      } catch (callError) {
        if (input.signal.aborted || hasRecovered()) return;
        const retryable =
          !(callError instanceof TeamHubRuntimeStateError) ||
          callError.retryable;
        if (!retryable || attempt >= MAX_TRANSIENT_ATTEMPTS) {
          input.logger.log(
            "warn",
            "activation.unavailable_waiting_convergence_failed",
            {
              error: callError,
              attempt,
            },
          );
          if (!hasRecovered()) await input.onPauseConvergence();
          return;
        }
        await delay(TRANSIENT_BASE_DELAY_MS * 2 ** (attempt - 1), undefined, {
          signal: input.signal,
        }).catch(() => undefined);
      }
    }
    if (!result || result === "not_found") return;
    if (result === "unsupported") {
      input.logger.log(
        "warn",
        "activation.unavailable_waiting_endpoint_unsupported",
        {
          error: input.error,
        },
      );
      if (!hasRecovered()) await input.onPauseConvergence();
      return;
    }
    if (result.skippedRunning) return;
    if (result.suspended && result.remainingWaitingCount === 0) {
      input.readyTracker.clearKey(input.key);
      await input.onSuspended();
      input.logger.log("warn", "activation.restore_suspended", {
        error: input.error,
        reason: "retry_exhausted",
        failedRunIds: result.failedRunIds,
        settledSteerCount: result.settledSteerCount,
      });
      return;
    }
    if (
      result.remainingWaitingCount > 0 &&
      (result.retryAfterMs !== undefined || result.nextEligibleAt)
    ) {
      // Never arm a future backoff timer if the target runtime already
      // recovered while the convergence RPC was in flight.
      if (input.signal.aborted || hasRecovered()) return;
      const waitMs = computeUnavailableRecheckDelayMs(result);
      await input.onRecheckLater(waitMs, input.minWaitMs, genStart);
    }
  } finally {
    const done =
      typeof result === "object" &&
      result !== null &&
      result.suspended &&
      result.remainingWaitingCount === 0;
    if (
      !input.signal.aborted &&
      result !== "not_found" &&
      !done &&
      !input.hasDeferredRestore() &&
      hasRecovered()
    ) {
      input.readyTracker.markShortCircuited(input.key, input.scopeKey);
      input.onRecoveredDuringConvergence();
    }
    input.readyTracker.releaseScope(input.scopeKey);
  }
};
