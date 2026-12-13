import { setTimeout as delay } from "node:timers/promises";
import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
  decodeExecutionContextKey,
} from "./context-ref.js";
import type { AgentLogger } from "../observability/agent-log.js";
import { LocalRuntimeAdmissionUnavailableError } from "../runner-gateway/local-computer-management.js";

export const RESTART_RESTORE_CONCURRENCY = 20;
export const RESTART_RESTORE_RETRY_DELAY_MS = 5_000;
/**
 * Grace window to wait for a connected Local Computer's runtime diagnostics
 * (e.g. cold probes after daemon startup or a mid-startup reconnect) before
 * failing Contexts whose target Runtime is still unavailable.
 */
export const RESTART_RESTORE_RUNTIME_READY_GRACE_MS = 60_000;
export const RESTART_RESTORE_RUNTIME_RETRY_INITIAL_DELAY_MS = 2_000;
export const RESTART_RESTORE_RUNTIME_RETRY_MAX_DELAY_MS = 10_000;
export const RESTART_RESTORE_RUNTIME_MAX_RETRY_ATTEMPTS = 8;
/** TeamHub's recently-used window: a Context parked longer is no longer recent. */
export const RESTART_RESTORE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type RestartRestoreAdmission =
  | { readonly status: "eligible" }
  | { readonly status: "ineligible" }
  | { readonly status: "offline"; readonly computerId: string }
  | { readonly status: "runtime_unavailable"; readonly computerId: string };

export interface RestartRestoreDeps {
  /** Read-only TeamHub list of recently used Context keys, most recent first. */
  listRecentlyUsed(signal: AbortSignal): Promise<readonly string[]>;
  restore(
    ref: Readonly<ExecutionContextRef>,
  ): Promise<ContextPreparationOutcome>;
  /** Never waits for a Computer: an offline one is parked until it is ready. */
  admit(ref: Readonly<ExecutionContextRef>): Promise<RestartRestoreAdmission>;
  isRecoverableFailure(error: unknown): boolean;
  /**
   * Deterministic residency/eligibility conflict (such as TeamHub HTTP 409
   * AGENT_RUNTIME_CONFLICT after CAS checks): treat as ineligible without
   * waiting to retry or warning.
   */
  isIneligibleFailure?: (error: unknown) => boolean;
  /**
   * Transient runtime-not-ready failure (such as
   * LocalRuntimeAdmissionUnavailableError while a connected daemon finishes
   * initial runtime diagnostics): wait/retry within the runtime-ready grace
   * window instead of abandoning after a single 5s retry.
   */
  isRuntimeUnavailableFailure?: (error: unknown) => boolean;
  subscribeLocalComputerReady(
    listener: (computerId: string) => void,
  ): () => void;
  logger: AgentLogger;
  signal: AbortSignal;
  concurrency?: number;
  retryDelayMs?: number;
  runtimeReadyGraceMs?: number;
  windowMs?: number;
}

type AttemptOutcome =
  | { readonly status: "restored" | "skipped" | "failed" | "ineligible" }
  | { readonly status: "offline"; readonly computerId: string }
  | {
      readonly status: "runtime_unavailable";
      readonly computerId: string;
      readonly deadlineAt: number;
      readonly error?: unknown;
    };

interface RuntimeWaitEntry {
  readonly ref: Readonly<ExecutionContextRef>;
  readonly deadlineAt: number;
  readonly lastError?: unknown;
}

const computeRuntimeRetryDelayMs = (
  retryAttempt: number,
  remainingMs: number,
  configuredRetryDelayMs?: number,
): number => {
  if (configuredRetryDelayMs !== undefined) {
    if (configuredRetryDelayMs <= 0) return 0;
    const backedOff =
      configuredRetryDelayMs * 2 ** Math.min(retryAttempt - 1, 4);
    const cap = Math.max(
      configuredRetryDelayMs,
      RESTART_RESTORE_RUNTIME_RETRY_MAX_DELAY_MS,
    );
    return Math.min(remainingMs, Math.min(backedOff, cap));
  }
  const backedOff =
    RESTART_RESTORE_RUNTIME_RETRY_INITIAL_DELAY_MS *
    2 ** Math.min(retryAttempt - 1, 4);
  return Math.min(
    remainingMs,
    Math.min(backedOff, RESTART_RESTORE_RUNTIME_RETRY_MAX_DELAY_MS),
  );
};

/**
 * Restores recently used Contexts after an Agent Service restart. Activation
 * only: no input is accepted, no Run starts, and no Computer is woken. Offline
 * Computers are parked and restored once when they become execution-ready,
 * until the recently-used window has passed since this restore started.
 * Connected Computers whose target Runtime diagnostics are not ready yet are
 * parked for up to `runtimeReadyGraceMs` (woken immediately when diagnostics
 * report the Runtime ready) so cold probes and startup reconnects do not
 * prematurely fail the batch, while permanently unavailable runtimes still
 * settle after the grace window expires.
 * Each Context's failure is logged once, here; the returned promise never
 * rejects for a Context.
 */
export const restoreRecentlyUsedContexts = async (
  deps: RestartRestoreDeps,
): Promise<void> => {
  const { logger, signal } = deps;
  if (signal.aborted) return;
  const startedAt = performance.now();
  let keys: readonly string[];
  try {
    keys = await deps.listRecentlyUsed(signal);
  } catch (error) {
    if (!signal.aborted)
      logger.log("warn", "manager.restart_restore_list_failed", { error });
    return;
  }
  const limiter = new ConcurrencyLimiter(
    deps.concurrency ?? RESTART_RESTORE_CONCURRENCY,
    "restartRestoreConcurrency",
  );
  const counts = {
    candidateCount: 0,
    restoredCount: 0,
    skippedCount: 0,
    ineligibleCount: 0,
    offlineCount: 0,
    runtimeUnavailableCount: 0,
    failedCount: 0,
  };
  const count = (status: AttemptOutcome["status"]) => {
    if (status === "restored") counts.restoredCount += 1;
    else if (status === "failed") counts.failedCount += 1;
    else if (status === "ineligible") counts.ineligibleCount += 1;
    else if (status === "offline") counts.offlineCount += 1;
    else if (status === "runtime_unavailable")
      counts.runtimeUnavailableCount += 1;
    else counts.skippedCount += 1;
  };
  const refs: Readonly<ExecutionContextRef>[] = [];
  for (const key of keys) {
    try {
      refs.push(decodeExecutionContextKey(key));
    } catch {
      counts.skippedCount += 1;
    }
  }
  counts.candidateCount = refs.length;

  // Offline candidates wait per Computer until the recently-used window passes;
  // runtime-unavailable candidates wait per Computer up to runtimeReadyGraceMs
  // and wake immediately when runtime diagnostics update.
  const windowMs = deps.windowMs ?? RESTART_RESTORE_WINDOW_MS;
  const runtimeReadyGraceMs =
    deps.runtimeReadyGraceMs ?? RESTART_RESTORE_RUNTIME_READY_GRACE_MS;
  const parkedOffline = new Map<
    string,
    Map<string, Readonly<ExecutionContextRef>>
  >();
  const parkedRuntimeWait = new Map<string, Map<string, RuntimeWaitEntry>>();
  const readyGeneration = new Map<string, number>();
  const runtimeSleepWaiters = new Set<() => void>();
  let unsubscribe: (() => void) | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let runtimeExpiry: ReturnType<typeof setTimeout> | undefined;
  let initialPassDone = false;
  let pendingDeferred = 0;
  let abortListening = false;
  const hasParked = () => parkedOffline.size > 0 || parkedRuntimeWait.size > 0;
  const clearRuntimeExpiry = () => {
    clearTimeout(runtimeExpiry);
    runtimeExpiry = undefined;
  };
  const scheduleRuntimeExpiry = () => {
    clearRuntimeExpiry();
    if (signal.aborted || parkedRuntimeWait.size === 0) return;
    let earliest = Number.POSITIVE_INFINITY;
    for (const waiting of parkedRuntimeWait.values()) {
      for (const entry of waiting.values()) {
        if (entry.deadlineAt < earliest) earliest = entry.deadlineAt;
      }
    }
    if (!Number.isFinite(earliest)) return;
    const remainingMs = Math.max(0, earliest - performance.now());
    runtimeExpiry = setTimeout(onRuntimeGraceExpired, remainingMs);
    runtimeExpiry.unref?.();
  };
  const releaseSubscription = () => {
    unsubscribe?.();
    unsubscribe = undefined;
    clearTimeout(expiry);
    expiry = undefined;
    clearRuntimeExpiry();
    for (const wake of [...runtimeSleepWaiters]) wake();
    runtimeSleepWaiters.clear();
  };
  const removeAbortListener = () => {
    if (!abortListening) return;
    abortListening = false;
    signal.removeEventListener("abort", stop);
  };
  const ensureAbortListener = () => {
    if (abortListening || signal.aborted) return;
    abortListening = true;
    signal.addEventListener("abort", stop, { once: true });
  };
  const stop = () => {
    parkedOffline.clear();
    parkedRuntimeWait.clear();
    releaseSubscription();
    removeAbortListener();
  };
  const releaseIfIdle = () => {
    if (hasParked()) return;
    if (!initialPassDone || pendingDeferred > 0) return;
    releaseSubscription();
    removeAbortListener();
  };
  const ensureSubscription = () => {
    if (signal.aborted) return;
    ensureAbortListener();
    unsubscribe ??= deps.subscribeLocalComputerReady(onComputerReady);
    if (expiry) return;
    const remainingWindowMs = Math.max(
      0,
      windowMs - (performance.now() - startedAt),
    );
    expiry = setTimeout(stop, remainingWindowMs);
    expiry.unref?.();
  };
  const waitForRuntimeRetry = (
    delayMs: number,
  ): Promise<"woken" | "aborted"> => {
    if (signal.aborted) return Promise.resolve("aborted");
    if (delayMs <= 0) return Promise.resolve("woken");
    return new Promise((resolve) => {
      const finish = (reason: "woken" | "aborted") => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        runtimeSleepWaiters.delete(onWake);
        resolve(reason);
      };
      const onWake = () => finish("woken");
      const onAbort = () => finish("aborted");
      const timer = setTimeout(onWake, delayMs);
      timer.unref?.();
      signal.addEventListener("abort", onAbort, { once: true });
      runtimeSleepWaiters.add(onWake);
    });
  };
  ensureAbortListener();
  if (refs.length > 0) ensureSubscription();

  const attempt = async (
    ref: Readonly<ExecutionContextRef>,
    existingRuntimeDeadlineAt?: number,
    fallbackRuntimeError?: unknown,
  ): Promise<AttemptOutcome> => {
    let runtimeDeadlineAt = existingRuntimeDeadlineAt;
    let runtimeRetryAttempt = 0;
    let readyReAdmissionCount = 0;
    for (let attemptNumber = 1; ; attemptNumber += 1) {
      let error: unknown;
      const readySnapshot = new Map(readyGeneration);
      try {
        // Re-admit every attempt: the Agent may have switched placement or
        // Computer since the Context was listed, parked, or last retried.
        const admission = await deps.admit(ref);
        if (signal.aborted) return { status: "skipped" };
        if (admission.status === "ineligible") return { status: "ineligible" };
        if (admission.status === "offline") {
          if (
            (readyGeneration.get(admission.computerId) ?? 0) !==
              (readySnapshot.get(admission.computerId) ?? 0) &&
            readyReAdmissionCount < 2
          ) {
            readyReAdmissionCount += 1;
            continue;
          }
          return admission;
        }
        if (admission.status === "runtime_unavailable") {
          if (
            (readyGeneration.get(admission.computerId) ?? 0) !==
              (readySnapshot.get(admission.computerId) ?? 0) &&
            readyReAdmissionCount < 2
          ) {
            readyReAdmissionCount += 1;
            continue;
          }
          const now = performance.now();
          const deadlineAt =
            runtimeDeadlineAt ??
            Math.min(startedAt + windowMs, now + runtimeReadyGraceMs);
          if (now < deadlineAt) {
            return {
              status: "runtime_unavailable",
              computerId: admission.computerId,
              deadlineAt,
              ...(fallbackRuntimeError === undefined
                ? {}
                : { error: fallbackRuntimeError }),
            };
          }
          error =
            fallbackRuntimeError ?? new LocalRuntimeAdmissionUnavailableError();
        } else {
          const outcome = await deps.restore(ref);
          if (outcome.status === "failed") {
            error = outcome.error;
          } else if (outcome.status === "restored") {
            return { status: "restored" };
          } else {
            if (signal.aborted) return { status: "skipped" };
            const rechecked = await deps.admit(ref);
            if (signal.aborted) return { status: "skipped" };
            if (rechecked.status === "ineligible") {
              return { status: "ineligible" };
            }
            if (rechecked.status === "offline") return rechecked;
            if (rechecked.status === "runtime_unavailable") {
              const now = performance.now();
              const deadlineAt =
                runtimeDeadlineAt ??
                Math.min(startedAt + windowMs, now + runtimeReadyGraceMs);
              if (now < deadlineAt) {
                return {
                  status: "runtime_unavailable",
                  computerId: rechecked.computerId,
                  deadlineAt,
                  ...(fallbackRuntimeError === undefined
                    ? {}
                    : { error: fallbackRuntimeError }),
                };
              }
              error =
                fallbackRuntimeError ??
                new LocalRuntimeAdmissionUnavailableError();
            } else {
              return { status: "skipped" };
            }
          }
        }
      } catch (thrown) {
        error = thrown;
      }
      if (signal.aborted) return { status: "skipped" };
      if (deps.isIneligibleFailure?.(error)) {
        return { status: "ineligible" };
      }
      const runtimeUnavailable =
        deps.isRuntimeUnavailableFailure?.(error) === true;
      if (runtimeUnavailable) {
        const now = performance.now();
        const deadlineAt =
          runtimeDeadlineAt ??
          Math.min(startedAt + windowMs, now + runtimeReadyGraceMs);
        runtimeDeadlineAt = deadlineAt;
        if (now < deadlineAt) {
          try {
            const rechecked = await deps.admit(ref);
            if (signal.aborted) return { status: "skipped" };
            if (rechecked.status === "ineligible") {
              return { status: "ineligible" };
            }
            if (rechecked.status === "offline") return rechecked;
            if (rechecked.status === "runtime_unavailable") {
              if (performance.now() < deadlineAt) {
                return {
                  status: "runtime_unavailable",
                  computerId: rechecked.computerId,
                  deadlineAt,
                  error,
                };
              }
            } else {
              const remainingMs = deadlineAt - performance.now();
              if (
                remainingMs > 0 &&
                runtimeRetryAttempt < RESTART_RESTORE_RUNTIME_MAX_RETRY_ATTEMPTS
              ) {
                runtimeRetryAttempt += 1;
                const retryDelayMs = computeRuntimeRetryDelayMs(
                  runtimeRetryAttempt,
                  remainingMs,
                  deps.retryDelayMs,
                );
                const waitResult = await waitForRuntimeRetry(retryDelayMs);
                if (waitResult === "aborted" || signal.aborted) {
                  return { status: "skipped" };
                }
                continue;
              }
            }
          } catch {
            // Fall through and log the original runtime-unavailable failure.
          }
        }
      } else {
        const recoverable =
          attemptNumber === 1 && deps.isRecoverableFailure(error);
        if (recoverable) {
          try {
            await delay(
              deps.retryDelayMs ?? RESTART_RESTORE_RETRY_DELAY_MS,
              undefined,
              {
                signal,
                ref: false,
              },
            );
          } catch {
            return { status: "skipped" };
          }
          continue;
        }
      }
      logger.log("warn", "manager.restart_restore_failed", {
        contextKey: encodeExecutionContextRef(ref),
        error,
      });
      return { status: "failed" };
    }
  };

  const parkOffline = (
    ref: Readonly<ExecutionContextRef>,
    computerId: string,
  ): void => {
    if (signal.aborted || performance.now() - startedAt >= windowMs) return;
    const key = encodeExecutionContextRef(ref);
    const runtimeWaiting = parkedRuntimeWait.get(computerId);
    if (runtimeWaiting?.delete(key) && runtimeWaiting.size === 0) {
      parkedRuntimeWait.delete(computerId);
      scheduleRuntimeExpiry();
    }
    let waiting = parkedOffline.get(computerId);
    if (!waiting) {
      waiting = new Map();
      parkedOffline.set(computerId, waiting);
    }
    waiting.set(key, ref);
    ensureSubscription();
  };

  const parkRuntimeWait = (
    ref: Readonly<ExecutionContextRef>,
    computerId: string,
    deadlineAt: number,
    lastError?: unknown,
  ): void => {
    if (signal.aborted || performance.now() - startedAt >= windowMs) return;
    const key = encodeExecutionContextRef(ref);
    const offlineWaiting = parkedOffline.get(computerId);
    if (offlineWaiting?.delete(key) && offlineWaiting.size === 0) {
      parkedOffline.delete(computerId);
    }
    let waiting = parkedRuntimeWait.get(computerId);
    if (!waiting) {
      waiting = new Map();
      parkedRuntimeWait.set(computerId, waiting);
    }
    waiting.set(key, {
      ref,
      deadlineAt,
      ...(lastError === undefined ? {} : { lastError }),
    });
    ensureSubscription();
    scheduleRuntimeExpiry();
  };

  // Shared by the first pass and deferred restores: offline and
  // runtime-unavailable outcomes are parked again under their current Computer.
  const settle = (
    ref: Readonly<ExecutionContextRef>,
    outcome: AttemptOutcome,
  ): AttemptOutcome => {
    if (outcome.status === "offline") parkOffline(ref, outcome.computerId);
    else if (outcome.status === "runtime_unavailable") {
      parkRuntimeWait(
        ref,
        outcome.computerId,
        outcome.deadlineAt,
        outcome.error,
      );
    }
    return outcome;
  };

  const dispatchDeferredBatch = (
    computerId: string,
    entries: readonly {
      readonly ref: Readonly<ExecutionContextRef>;
      readonly runtimeDeadlineAt?: number;
      readonly lastError?: unknown;
    }[],
  ): void => {
    const deferredStartedAt = performance.now();
    pendingDeferred += 1;
    // One dispatch per wake: a Context still offline or runtime-unavailable
    // here is parked again under its current Computer until ready or expired.
    // attempt never throws: it logs and reports each Context's failure.
    void Promise.all(
      entries.map((entry) =>
        limiter.run(async () =>
          settle(
            entry.ref,
            await attempt(entry.ref, entry.runtimeDeadlineAt, entry.lastError),
          ),
        ),
      ),
    )
      .then(
        (outcomes) => {
          if (signal.aborted) return;
          logger.log("info", "manager.restart_restore_deferred_restored", {
            computerId,
            count: entries.length,
            restoredCount: outcomes.filter((o) => o.status === "restored")
              .length,
            skippedCount: outcomes.filter((o) => o.status === "skipped").length,
            ineligibleCount: outcomes.filter((o) => o.status === "ineligible")
              .length,
            deferredCount: outcomes.filter(
              (o) =>
                o.status === "offline" || o.status === "runtime_unavailable",
            ).length,
            failedCount: outcomes.filter((o) => o.status === "failed").length,
            durationMs: performance.now() - deferredStartedAt,
          });
        },
        (error: unknown) => {
          logger.log("error", "manager.restart_restore_crashed", { error });
        },
      )
      .finally(() => {
        pendingDeferred -= 1;
        releaseIfIdle();
      });
  };

  function onComputerReady(computerId: string): void {
    if (signal.aborted) return;
    readyGeneration.set(computerId, (readyGeneration.get(computerId) ?? 0) + 1);
    for (const wake of [...runtimeSleepWaiters]) wake();
    const waitingOffline = parkedOffline.get(computerId);
    const waitingRuntime = parkedRuntimeWait.get(computerId);
    if (!waitingOffline && !waitingRuntime) return;
    // Removed before dispatch: a later reconnect never repeats this restore.
    parkedOffline.delete(computerId);
    parkedRuntimeWait.delete(computerId);
    scheduleRuntimeExpiry();
    const entries: Array<{
      readonly ref: Readonly<ExecutionContextRef>;
      readonly runtimeDeadlineAt?: number;
      readonly lastError?: unknown;
    }> = [];
    const seenKeys = new Set<string>();
    if (waitingOffline) {
      for (const [key, ref] of waitingOffline) {
        seenKeys.add(key);
        entries.push({ ref });
      }
    }
    if (waitingRuntime) {
      for (const [key, entry] of waitingRuntime) {
        if (seenKeys.has(key)) continue;
        entries.push({
          ref: entry.ref,
          runtimeDeadlineAt: entry.deadlineAt,
          ...(entry.lastError === undefined
            ? {}
            : { lastError: entry.lastError }),
        });
      }
    }
    dispatchDeferredBatch(computerId, entries);
  }

  function onRuntimeGraceExpired(): void {
    clearRuntimeExpiry();
    if (signal.aborted || parkedRuntimeWait.size === 0) {
      releaseIfIdle();
      return;
    }
    const now = performance.now();
    const expiredByComputer = new Map<string, RuntimeWaitEntry[]>();
    for (const [computerId, waiting] of [...parkedRuntimeWait]) {
      const expired: RuntimeWaitEntry[] = [];
      for (const [key, entry] of [...waiting]) {
        if (entry.deadlineAt <= now) {
          expired.push(entry);
          waiting.delete(key);
        }
      }
      if (waiting.size === 0) parkedRuntimeWait.delete(computerId);
      if (expired.length > 0) expiredByComputer.set(computerId, expired);
    }
    scheduleRuntimeExpiry();
    if (expiredByComputer.size === 0) {
      releaseIfIdle();
      return;
    }
    for (const [computerId, expired] of expiredByComputer) {
      dispatchDeferredBatch(
        computerId,
        expired.map((entry) => ({
          ref: entry.ref,
          runtimeDeadlineAt: 0,
          ...(entry.lastError === undefined
            ? {}
            : { lastError: entry.lastError }),
        })),
      );
    }
  }

  try {
    await Promise.all(
      refs.map((ref) =>
        limiter.run(async () => {
          if (signal.aborted) return;
          count(settle(ref, await attempt(ref)).status);
        }),
      ),
    );
  } finally {
    initialPassDone = true;
    releaseIfIdle();
  }
  if (signal.aborted) return;
  logger.log("info", "manager.restart_restore_completed", {
    ...counts,
    durationMs: performance.now() - startedAt,
  });
};

export type ContextPreparationOutcome =
  | { readonly status: "restored" | "skipped" }
  | { readonly status: "failed"; readonly error: unknown };

/** Runs at most `limit` operations at once; waiters go by lowest priority. */
export class ConcurrencyLimiter {
  readonly limit: number;
  #active = 0;
  readonly #waiters: Array<{ resolve: () => void; priority: () => number }> =
    [];

  constructor(limit: number, optionName: string) {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new TypeError(`${optionName} must be a positive safe integer`);
    }
    this.limit = limit;
  }

  async run<T>(
    operation: () => Promise<T>,
    priority: () => number = () => 0,
  ): Promise<T> {
    await this.#acquire(priority);
    try {
      return await operation();
    } finally {
      this.#release();
    }
  }

  #acquire(priority: () => number): Promise<void> {
    if (this.#active < this.limit) {
      this.#active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve) => this.#waiters.push({ resolve, priority }));
  }

  #release(): void {
    // Re-evaluate at dispatch: a message can arrive after startup sorting.
    let selected = 0;
    for (let index = 1; index < this.#waiters.length; index += 1) {
      if (
        this.#waiters[index]!.priority() < this.#waiters[selected]!.priority()
      )
        selected = index;
    }
    const [next] = this.#waiters.splice(selected, 1);
    if (next) {
      next.resolve();
      return;
    }
    this.#active -= 1;
  }
}
