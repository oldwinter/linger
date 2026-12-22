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

/**
 * Tracks monotonic per-(computerId, runtimeType) readiness generations so a
 * ready transition firing during an in-flight activation is never lost behind
 * a backoff timer, without looping on the same generation.
 */
export class ReadyWakeGenerationTracker<TRuntimeSettings> {
  readonly #generations = new Map<string, number>();
  readonly #inFlight = new Map<string, InFlightScope<TRuntimeSettings>>();
  readonly #lastShortCircuited = new Map<string, number>();

  current(scopeKey: string | undefined): number | undefined {
    return scopeKey === undefined
      ? undefined
      : (this.#generations.get(scopeKey) ?? 0);
  }

  inFlightGeneration(key: string): number | undefined {
    return this.#inFlight.get(key)?.generation;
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
      if (bumped.has(scopeKey)) return;
      bumped.add(scopeKey);
      this.#generations.set(
        scopeKey,
        (this.#generations.get(scopeKey) ?? 0) + 1,
      );
    };
    if (readyScopeKeys) {
      for (const scopeKey of readyScopeKeys) increment(scopeKey);
    }
    for (const [key, tracked] of this.#inFlight) {
      try {
        if (
          matches({
            ref: decodeExecutionContextKey(key),
            runtime: tracked.runtime,
          })
        ) {
          increment(tracked.scopeKey);
        }
      } catch {
        // Ignore malformed context keys defensively.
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
    const prev = this.#inFlight.get(key);
    const tracked: InFlightScope<TRuntimeSettings> = {
      scopeKey,
      generation: this.#generations.get(scopeKey) ?? 0,
      runtime,
    };
    this.#inFlight.set(key, tracked);
    try {
      return await operation();
    } finally {
      if (this.#inFlight.get(key) === tracked) {
        if (prev) this.#inFlight.set(key, prev);
        else this.#inFlight.delete(key);
      }
    }
  }

  hasNewer(
    key: string,
    scopeKey: string | undefined,
    snapshotGen: number | undefined,
  ): boolean {
    if (snapshotGen === undefined || scopeKey === undefined) return false;
    const current = this.#generations.get(scopeKey) ?? 0;
    return (
      current > snapshotGen && this.#lastShortCircuited.get(key) !== current
    );
  }

  markShortCircuited(key: string, scopeKey: string | undefined): void {
    if (scopeKey !== undefined) {
      this.#lastShortCircuited.set(key, this.#generations.get(scopeKey) ?? 0);
    }
  }

  clearKey(key: string): void {
    this.#lastShortCircuited.delete(key);
  }

  clear(): void {
    this.#generations.clear();
    this.#inFlight.clear();
    this.#lastShortCircuited.clear();
  }
}

const DEFAULT_RECHECK_DELAY_MS = 30_000;
const MIN_RECHECK_DELAY_MS = 50;
const MAX_RECHECK_DELAY_MS = 86_400_000;
const CLOCK_SKEW_CUSHION_MS = 50;
const MAX_TRANSIENT_ATTEMPTS = 4;
const TRANSIENT_BASE_DELAY_MS = 500;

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
  readonly onRecheckLater: (waitMs: number, minWaitMs: number) => Promise<void>;
  readonly onRecoveredDuringConvergence: () => void;
}): Promise<void> => {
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
        if (input.signal.aborted) return;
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
    if (result.remainingWaitingCount > 0 && result.nextEligibleAt) {
      const parsedMs = Date.parse(result.nextEligibleAt);
      const waitMs = Number.isNaN(parsedMs)
        ? DEFAULT_RECHECK_DELAY_MS
        : Math.max(
            MIN_RECHECK_DELAY_MS,
            Math.min(
              MAX_RECHECK_DELAY_MS,
              parsedMs - Date.now() + CLOCK_SKEW_CUSHION_MS,
            ),
          );
      await input.onRecheckLater(waitMs, input.minWaitMs);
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
  }
};
