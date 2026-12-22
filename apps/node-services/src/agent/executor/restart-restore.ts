import {
  encodeExecutionContextRef,
  type ExecutionContextRef,
  decodeExecutionContextKey,
} from "./context-ref.js";
import type { AgentLogger } from "../observability/agent-log.js";

export const RESTART_RESTORE_CONCURRENCY = 20;
export const RESTART_RESTORE_RETRY_DELAY_MS = 5_000;
/**
 * Grace window for a connected Local Computer whose target Runtime has not yet
 * finished cold-start diagnostics (typically 12-25s, or longer across a daemon
 * reload). Retries use exponential backoff and wake immediately on ready events.
 */
export const RESTART_RESTORE_RUNTIME_UNAVAILABLE_WINDOW_MS = 90_000;
export const RESTART_RESTORE_RUNTIME_UNAVAILABLE_INITIAL_DELAY_MS = 2_000;
export const RESTART_RESTORE_RUNTIME_UNAVAILABLE_MAX_DELAY_MS = 16_000;
/** TeamHub's recently-used window: a Context parked longer is no longer recent. */
export const RESTART_RESTORE_WINDOW_MS = 24 * 60 * 60 * 1000;

const MAX_RUNTIME_UNAVAILABLE_READY_WAKES = 16;
const ZERO_DELAY_RUNTIME_UNAVAILABLE_MAX_RETRIES = 8;

export type RestartRestoreAdmission =
  | {
      readonly status: "eligible";
      readonly computerId?: string;
      readonly runtimeType?: string;
    }
  | { readonly status: "ineligible" }
  | {
      readonly status: "offline";
      readonly computerId: string;
      readonly runtimeType?: string;
    }
  | {
      readonly status: "runtime_unavailable";
      readonly computerId: string;
      readonly runtimeType?: string;
    };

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
   * True when the Local Computer is online but the target Runtime is still
   * initializing (or mid-reconnect). Retried across the startup grace window
   * with exponential backoff and immediate Computer-ready wakeups.
   */
  isRuntimeUnavailableFailure?: (error: unknown) => boolean;
  /**
   * True when activation was permanently rejected as ineligible (e.g. HTTP 409
   * for a terminated Task) and must be skipped without retrying.
   */
  isIneligibleFailure?: (error: unknown) => boolean;
  subscribeLocalComputerReady(
    listener: (
      computerId: string,
      readyRuntimeTypes?: readonly string[],
    ) => void,
  ): () => void;
  logger: AgentLogger;
  signal: AbortSignal;
  concurrency?: number;
  retryDelayMs?: number;
  runtimeUnavailableWindowMs?: number;
  runtimeUnavailableInitialDelayMs?: number;
  runtimeUnavailableMaxDelayMs?: number;
  windowMs?: number;
}

type AttemptOutcome =
  | { readonly status: "restored" | "skipped" | "failed" | "ineligible" }
  | {
      readonly status: "offline" | "runtime_unavailable";
      readonly computerId: string;
      readonly runtimeType?: string;
    };

type WaitResult = "timeout" | "woken" | "stopped";

interface ActiveWait {
  readonly computerId?: string;
  readonly runtimeType?: string;
  readonly wakeOnReady: boolean;
  finish(result: WaitResult): void;
}

interface ParkedRestoreCandidate {
  readonly ref: Readonly<ExecutionContextRef>;
  readonly runtimeType?: string;
}

/**
 * Restores recently used Contexts after an Agent Service restart. Activation
 * only: no input is accepted, no Run starts, and no Computer is woken. Offline
 * Computers are parked and restored once when they become execution-ready,
 * until the recently-used window has passed since this restore started.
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

  // Offline candidates wait per Computer; one ready event restores each once.
  // The parked set is dropped when the recently-used window has passed.
  const windowMs = deps.windowMs ?? RESTART_RESTORE_WINDOW_MS;
  const runtimeUnavailableWindowMs =
    deps.runtimeUnavailableWindowMs ??
    RESTART_RESTORE_RUNTIME_UNAVAILABLE_WINDOW_MS;
  const runtimeUnavailableInitialDelayMs =
    deps.runtimeUnavailableInitialDelayMs ??
    RESTART_RESTORE_RUNTIME_UNAVAILABLE_INITIAL_DELAY_MS;
  const runtimeUnavailableMaxDelayMs =
    deps.runtimeUnavailableMaxDelayMs ??
    RESTART_RESTORE_RUNTIME_UNAVAILABLE_MAX_DELAY_MS;
  const parked = new Map<string, Map<string, ParkedRestoreCandidate>>();
  const activeWaits = new Set<ActiveWait>();
  const readyEpochs = new Map<string, number>();
  let anyReadyEpoch = 0;
  let unsubscribe: (() => void) | undefined;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  let initialPassDone = false;
  let pendingDeferred = 0;
  let activeRuntimeUnavailable = 0;
  let activeRestoreAttempts = 0;
  let abortListening = false;
  let stopped = false;

  const readyEpochIn = (
    epochs: ReadonlyMap<string, number>,
    anyEpoch: number,
    computerId?: string,
    runtimeType?: string,
  ): number => {
    if (computerId === undefined) return anyEpoch;
    const computerEpoch = epochs.get(computerId) ?? 0;
    if (runtimeType === undefined) return computerEpoch;
    return computerEpoch + (epochs.get(`${computerId}\0${runtimeType}`) ?? 0);
  };

  const readyEpoch = (computerId?: string, runtimeType?: string): number =>
    readyEpochIn(readyEpochs, anyReadyEpoch, computerId, runtimeType);

  const snapshotReadyEpochs = () => ({
    epochs: new Map(readyEpochs),
    anyEpoch: anyReadyEpoch,
  });

  const releaseSubscription = () => {
    unsubscribe?.();
    unsubscribe = undefined;
    clearTimeout(expiry);
    expiry = undefined;
  };
  const removeAbortListener = () => {
    if (!abortListening) return;
    abortListening = false;
    signal.removeEventListener("abort", stop);
  };
  const ensureAbortListener = () => {
    if (abortListening || signal.aborted || stopped) return;
    abortListening = true;
    signal.addEventListener("abort", stop, { once: true });
  };
  const stop = () => {
    stopped = true;
    releaseSubscription();
    parked.clear();
    for (const wait of [...activeWaits]) wait.finish("stopped");
    removeAbortListener();
  };
  const releaseIfIdle = () => {
    if (
      parked.size !== 0 ||
      pendingDeferred !== 0 ||
      activeRuntimeUnavailable !== 0 ||
      activeRestoreAttempts !== 0
    ) {
      return;
    }
    releaseSubscription();
    if (initialPassDone) removeAbortListener();
  };
  const ensureSubscription = () => {
    if (stopped || signal.aborted || performance.now() - startedAt >= windowMs)
      return;
    ensureAbortListener();
    unsubscribe ??= deps.subscribeLocalComputerReady(onComputerReady);
    if (expiry) return;
    expiry = setTimeout(
      stop,
      Math.max(0, windowMs - (performance.now() - startedAt)),
    );
    expiry.unref?.();
  };
  ensureAbortListener();

  const waitForRetry = (
    waitMs: number,
    wakeOnReady: boolean,
    computerId?: string,
    runtimeType?: string,
  ): Promise<WaitResult> => {
    if (stopped || signal.aborted) return Promise.resolve("stopped");
    if (wakeOnReady) ensureSubscription();
    return new Promise<WaitResult>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const entry: ActiveWait = {
        ...(computerId === undefined ? {} : { computerId }),
        ...(runtimeType === undefined ? {} : { runtimeType }),
        wakeOnReady,
        finish(result) {
          if (settled) return;
          settled = true;
          if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
          }
          activeWaits.delete(entry);
          resolve(result);
        },
      };
      activeWaits.add(entry);
      timer = setTimeout(() => entry.finish("timeout"), Math.max(0, waitMs));
      timer.unref?.();
    });
  };

  const attempt = async (
    ref: Readonly<ExecutionContextRef>,
  ): Promise<AttemptOutcome> => {
    let firstRuntimeUnavailableAt: number | undefined;
    let runtimeUnavailableTimerRetries = 0;
    let runtimeUnavailableWakeRetries = 0;
    let claimDegradeRetries = 0;
    let admitReadyRetries = 0;
    let recoverableRetries = 0;
    let trackingRuntimeUnavailable = false;
    activeRestoreAttempts += 1;
    try {
      for (;;) {
        if (stopped || signal.aborted) return { status: "skipped" };
        let computerId: string | undefined;
        let runtimeType: string | undefined;
        let readyEpochBefore = anyReadyEpoch;
        // Hold a concurrency slot only during the admission + restore attempt,
        // never while sleeping for a retry, so slow-probing runtimes do not
        // head-of-line block already-ready runtimes.
        const step = await limiter.run(
          async (): Promise<
            | {
                readonly done: true;
                readonly outcome: AttemptOutcome;
                readonly readyEpochAtReturn?: number;
              }
            | { readonly done: false; readonly retryImmediately: true }
            | { readonly done: false; readonly error: unknown }
          > => {
            if (stopped || signal.aborted) {
              return { done: true, outcome: { status: "skipped" } };
            }
            try {
              // Subscribe before the first admit so a ready transition arriving
              // while admit() is in flight is recorded and never lost before
              // parking.
              ensureSubscription();
              const epochsBeforeAdmit = snapshotReadyEpochs();
              // Re-admit every attempt: the Agent may have switched placement or
              // Computer since the Context was listed, parked, or last retried.
              const admission = await deps.admit(ref);
              if (stopped || signal.aborted) {
                return { done: true, outcome: { status: "skipped" } };
              }
              if (admission.status === "ineligible") {
                return { done: true, outcome: { status: "ineligible" } };
              }
              if (
                admission.status === "offline" ||
                admission.status === "runtime_unavailable"
              ) {
                const epochBefore = readyEpochIn(
                  epochsBeforeAdmit.epochs,
                  epochsBeforeAdmit.anyEpoch,
                  admission.computerId,
                  admission.runtimeType,
                );
                const epochNow = readyEpoch(
                  admission.computerId,
                  admission.runtimeType,
                );
                if (epochNow !== epochBefore && admitReadyRetries < 2) {
                  admitReadyRetries += 1;
                  return { done: false, retryImmediately: true };
                }
                return {
                  done: true,
                  outcome: admission,
                  readyEpochAtReturn: epochNow,
                };
              }
              computerId = admission.computerId;
              runtimeType = admission.runtimeType;
              const epochsBeforeRestore = snapshotReadyEpochs();
              readyEpochBefore = readyEpoch(computerId, runtimeType);
              const outcome = await deps.restore(ref);
              if (outcome.status === "runtime_unavailable") {
                // The target runtime degraded during claim; re-admit to see
                // whether it already recovered (eligible) or moved placement.
                const recheck = await deps.admit(ref);
                if (stopped || signal.aborted) {
                  return { done: true, outcome: { status: "skipped" } };
                }
                if (recheck.status === "ineligible") {
                  return { done: true, outcome: { status: "ineligible" } };
                }
                if (recheck.status === "eligible") {
                  computerId = recheck.computerId;
                  runtimeType = recheck.runtimeType;
                  if (claimDegradeRetries < 2) {
                    claimDegradeRetries += 1;
                    return { done: false, retryImmediately: true };
                  }
                  if (computerId !== undefined) {
                    return {
                      done: true,
                      outcome: {
                        status: "runtime_unavailable",
                        computerId,
                        ...(runtimeType === undefined ? {} : { runtimeType }),
                      },
                      readyEpochAtReturn: readyEpoch(computerId, runtimeType),
                    };
                  }
                  return { done: true, outcome: { status: "skipped" } };
                }
                const epochBeforeRecheckPlacement = readyEpochIn(
                  epochsBeforeRestore.epochs,
                  epochsBeforeRestore.anyEpoch,
                  recheck.computerId,
                  recheck.runtimeType,
                );
                const currentRecheckEpoch = readyEpoch(
                  recheck.computerId,
                  recheck.runtimeType,
                );
                if (
                  currentRecheckEpoch !== epochBeforeRecheckPlacement &&
                  claimDegradeRetries < 2
                ) {
                  claimDegradeRetries += 1;
                  return { done: false, retryImmediately: true };
                }
                return {
                  done: true,
                  outcome: recheck,
                  readyEpochAtReturn: currentRecheckEpoch,
                };
              }
              if (outcome.status !== "failed") {
                return { done: true, outcome: { status: outcome.status } };
              }
              return { done: false, error: outcome.error };
            } catch (thrown) {
              return { done: false, error: thrown };
            }
          },
        );
        if (step.done) {
          if (
            step.outcome.status === "offline" ||
            step.outcome.status === "runtime_unavailable"
          ) {
            if (
              step.readyEpochAtReturn !== undefined &&
              readyEpoch(step.outcome.computerId, step.outcome.runtimeType) !==
                step.readyEpochAtReturn &&
              claimDegradeRetries < 2
            ) {
              claimDegradeRetries += 1;
              continue;
            }
            // Park synchronously BEFORE exiting attempt's finally/releaseIfIdle
            // so there is zero microtask gap between checking readyEpoch,
            // registering in parked, and releasing temporary subscriptions.
            park(ref, step.outcome.computerId, step.outcome.runtimeType);
          }
          return step.outcome;
        }
        if ("retryImmediately" in step) {
          continue;
        }
        const { error } = step;
        if (stopped || signal.aborted) return { status: "skipped" };
        if (deps.isIneligibleFailure?.(error)) {
          return { status: "ineligible" };
        }
        if (deps.isRuntimeUnavailableFailure?.(error)) {
          const now = performance.now();
          if (!trackingRuntimeUnavailable) {
            trackingRuntimeUnavailable = true;
            activeRuntimeUnavailable += 1;
            ensureSubscription();
          }
          firstRuntimeUnavailableAt ??= now;
          const remainingGraceMs = Math.min(
            runtimeUnavailableWindowMs - (now - firstRuntimeUnavailableAt),
            windowMs - (now - startedAt),
          );
          // A runtime diagnostic / Computer ready event arrived while restore()
          // was running; retry immediately without sleeping through a backoff.
          if (
            remainingGraceMs > 0 &&
            readyEpoch(computerId, runtimeType) !== readyEpochBefore &&
            runtimeUnavailableWakeRetries < MAX_RUNTIME_UNAVAILABLE_READY_WAKES
          ) {
            runtimeUnavailableWakeRetries += 1;
            continue;
          }
          const canScheduleTimerRetry =
            remainingGraceMs > 0 &&
            (runtimeUnavailableInitialDelayMs > 0 ||
              runtimeUnavailableTimerRetries <
                ZERO_DELAY_RUNTIME_UNAVAILABLE_MAX_RETRIES);
          if (canScheduleTimerRetry) {
            const backoffMs = Math.min(
              runtimeUnavailableMaxDelayMs,
              runtimeUnavailableInitialDelayMs *
                2 ** Math.min(runtimeUnavailableTimerRetries, 10),
            );
            const wakeOnReady =
              runtimeUnavailableWakeRetries <
              MAX_RUNTIME_UNAVAILABLE_READY_WAKES;
            const waitResult = await waitForRetry(
              Math.min(backoffMs, remainingGraceMs),
              wakeOnReady,
              computerId,
              runtimeType,
            );
            if (waitResult === "stopped") return { status: "skipped" };
            if (waitResult === "woken") {
              runtimeUnavailableWakeRetries += 1;
            } else {
              runtimeUnavailableTimerRetries += 1;
            }
            continue;
          }
        } else if (
          recoverableRetries === 0 &&
          deps.isRecoverableFailure(error)
        ) {
          recoverableRetries += 1;
          const waitResult = await waitForRetry(
            deps.retryDelayMs ?? RESTART_RESTORE_RETRY_DELAY_MS,
            false,
          );
          if (waitResult === "stopped") return { status: "skipped" };
          continue;
        }
        logger.log("warn", "manager.restart_restore_failed", {
          contextKey: encodeExecutionContextRef(ref),
          error,
        });
        return { status: "failed" };
      }
    } finally {
      activeRestoreAttempts -= 1;
      if (trackingRuntimeUnavailable) {
        activeRuntimeUnavailable -= 1;
      }
      releaseIfIdle();
    }
  };

  const park = (
    ref: Readonly<ExecutionContextRef>,
    computerId: string,
    runtimeType?: string,
  ): void => {
    if (stopped || signal.aborted || performance.now() - startedAt >= windowMs)
      return;
    let waiting = parked.get(computerId);
    if (!waiting) {
      waiting = new Map();
      parked.set(computerId, waiting);
    }
    waiting.set(encodeExecutionContextRef(ref), {
      ref,
      ...(runtimeType === undefined ? {} : { runtimeType }),
    });
    ensureSubscription();
  };

  // attempt() parks offline and runtime-unavailable outcomes synchronously
  // before releasing its active attempt count, so deferred and initial passes
  // simply pass the outcome through.
  const settle = (
    _ref: Readonly<ExecutionContextRef>,
    outcome: AttemptOutcome,
  ): AttemptOutcome => {
    releaseIfIdle();
    return outcome;
  };

  const runtimeMatchesReady = (
    candidateRuntimeType: string | undefined,
    readyRuntimeTypes: readonly string[] | undefined,
  ): boolean =>
    readyRuntimeTypes === undefined ||
    candidateRuntimeType === undefined ||
    readyRuntimeTypes.includes(candidateRuntimeType);

  function onComputerReady(
    computerId: string,
    readyRuntimeTypes?: readonly string[],
  ): void {
    if (stopped || signal.aborted) return;
    if (readyRuntimeTypes === undefined) {
      readyEpochs.set(computerId, (readyEpochs.get(computerId) ?? 0) + 1);
    } else {
      for (const runtimeType of readyRuntimeTypes) {
        const key = `${computerId}\0${runtimeType}`;
        readyEpochs.set(key, (readyEpochs.get(key) ?? 0) + 1);
      }
    }
    anyReadyEpoch += 1;
    for (const wait of [...activeWaits]) {
      if (
        wait.wakeOnReady &&
        (wait.computerId === undefined || wait.computerId === computerId) &&
        runtimeMatchesReady(wait.runtimeType, readyRuntimeTypes)
      ) {
        wait.finish("woken");
      }
    }
    const waiting = parked.get(computerId);
    if (!waiting) return;
    const deferred: Readonly<ExecutionContextRef>[] = [];
    for (const [contextKey, candidate] of waiting) {
      if (!runtimeMatchesReady(candidate.runtimeType, readyRuntimeTypes)) {
        continue;
      }
      waiting.delete(contextKey);
      deferred.push(candidate.ref);
    }
    if (waiting.size === 0) {
      parked.delete(computerId);
    }
    if (deferred.length === 0) return;
    const deferredStartedAt = performance.now();
    pendingDeferred += 1;
    // One dispatch per ready event: a Context still offline or unavailable here
    // is parked again under its current Computer and waits for the next ready event.
    // attempt never throws: it logs and reports each Context's failure.
    void Promise.all(
      deferred.map(async (ref) => settle(ref, await attempt(ref))),
    )
      .then(
        (outcomes) => {
          if (stopped || signal.aborted) return;
          logger.log("info", "manager.restart_restore_deferred_restored", {
            computerId,
            count: deferred.length,
            restoredCount: outcomes.filter((o) => o.status === "restored")
              .length,
            ineligibleCount: outcomes.filter((o) => o.status === "ineligible")
              .length,
            offlineCount: outcomes.filter((o) => o.status === "offline").length,
            runtimeUnavailableCount: outcomes.filter(
              (o) => o.status === "runtime_unavailable",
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
  }

  try {
    await Promise.all(
      refs.map(async (ref) => {
        if (stopped || signal.aborted) return;
        count(settle(ref, await attempt(ref)).status);
      }),
    );
  } finally {
    initialPassDone = true;
    releaseIfIdle();
  }
  if (stopped || signal.aborted) return;
  logger.log("info", "manager.restart_restore_completed", {
    ...counts,
    durationMs: performance.now() - startedAt,
  });
};

export type ContextPreparationOutcome =
  | { readonly status: "restored" | "skipped" | "runtime_unavailable" }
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
