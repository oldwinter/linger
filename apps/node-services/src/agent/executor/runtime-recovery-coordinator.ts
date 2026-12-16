import {
  ContextRuntimeCleanupError,
  type ActivatedContextRuntime,
} from "./activation.js";
import {
  isSupportedLocalRuntimeType,
  RuntimeExecutionError,
} from "./provider.js";

export const MAX_PRE_RUN_RUNTIME_REPLACEMENTS = 3;
const MAX_RECOVERY_ACTIVATION_ATTEMPTS = 2;

export interface PendingRuntimeRecovery {
  readonly kind: "replace" | "session_recovery";
  readonly runtime: ActivatedContextRuntime;
  readonly wakeLocalModel?: boolean;
}

export interface RuntimeRecoveryCoordinatorHooks {
  readonly isActiveTarget: (runtime: ActivatedContextRuntime) => boolean;
  readonly canContinue: () => boolean;
  readonly isActivationCancelled: (error: unknown) => boolean;
  readonly deactivate: (runtime: ActivatedContextRuntime) => Promise<void>;
  readonly resolveActivationMode: () => Promise<"start" | "resume">;
  readonly beginActivation: (
    mode: "start" | "resume",
    options?: { readonly wakeLocalModel?: boolean },
  ) => Promise<void>;
  readonly failQueuedRun: (error: unknown) => Promise<void>;
  readonly log: (
    level: "info" | "warn" | "error",
    event: string,
    fields?: Record<string, unknown>,
  ) => void;
  readonly onActivityChanged: () => void;
}

/**
 * Serializes hot-runtime recovery requests for one ContextExecutor without
 * swallowing drifts emitted during an in-flight recovery, and caps consecutive
 * pre-claim replacements across reactivations.
 */
export class RuntimeRecoveryCoordinator {
  #inFlight: Promise<void> | null = null;
  #pending: PendingRuntimeRecovery | null = null;
  #consecutiveReplacements = 0;
  #terminalFailureSequence = 0;
  #lastTerminalFailure: Error | null = null;

  constructor(private readonly hooks: RuntimeRecoveryCoordinatorHooks) {}

  get promise(): Promise<void> | null {
    return this.#inFlight;
  }

  get terminalFailureSequence(): number {
    return this.#terminalFailureSequence;
  }

  assertNotTerminatedSince(observedSequence: number): void {
    if (this.#terminalFailureSequence !== observedSequence) {
      throw (
        this.#lastTerminalFailure ??
        new Error("Runtime recovery terminated with failure")
      );
    }
  }

  isBusy(): boolean {
    return this.#inFlight !== null || this.#pending !== null;
  }

  async waitForIdle(): Promise<void> {
    while (this.#inFlight !== null || this.#pending !== null) {
      const current = this.#inFlight;
      if (current === null) {
        return;
      }
      await current;
    }
  }

  async coordinateStart(params: {
    readonly observedTerminalFailureSeq: number;
    readonly isStopped: () => boolean;
    readonly createCancelledError: () => Error;
    readonly hasActivatedRuntime: () => boolean;
    readonly isProviderReady: () => boolean;
    readonly getDeactivationPromise: () => Promise<boolean> | null;
    readonly getActivationPromise: () => Promise<void> | null;
    readonly getUnreleasedRuntimeError: () => ContextRuntimeCleanupError | null;
    readonly failBlockedRuns: () => Promise<void>;
    readonly discardStaleRuntimeSession: () => Promise<void>;
    readonly beginActivation: (mode: "start" | "resume") => Promise<void>;
  }): Promise<void> {
    const checkPreconditions = (): void => {
      if (params.isStopped()) throw params.createCancelledError();
      this.assertNotTerminatedSince(params.observedTerminalFailureSeq);
    };
    const rejectUnreleased = async (error: ContextRuntimeCleanupError) => {
      await params.failBlockedRuns();
      throw error;
    };
    const hasPendingTransition = (): boolean =>
      this.isBusy() ||
      params.isProviderReady() ||
      params.getDeactivationPromise() !== null ||
      params.getActivationPromise() !== null;
    checkPreconditions();
    if (!params.hasActivatedRuntime() && !this.isBusy()) {
      this.resetBudget();
    }
    for (;;) {
      if (this.isBusy()) {
        await this.waitForIdle();
      }
      checkPreconditions();
      if (params.isProviderReady()) return;
      const deactivation = params.getDeactivationPromise();
      if (deactivation) {
        try {
          await deactivation;
        } catch (error) {
          checkPreconditions();
          const unreleased = params.getUnreleasedRuntimeError();
          if (unreleased) return rejectUnreleased(unreleased);
          throw error;
        }
        continue;
      }
      const activation = params.getActivationPromise();
      if (activation) {
        await activation;
        if (params.isProviderReady()) return;
        continue;
      }
      if (this.isBusy()) continue;
      const unreleasedBeforePrepare = params.getUnreleasedRuntimeError();
      if (unreleasedBeforePrepare)
        return rejectUnreleased(unreleasedBeforePrepare);
      await params.discardStaleRuntimeSession();
      checkPreconditions();
      if (hasPendingTransition()) continue;
      const mode = await this.hooks.resolveActivationMode();
      checkPreconditions();
      if (hasPendingTransition()) continue;
      const unreleased = params.getUnreleasedRuntimeError();
      if (unreleased) return rejectUnreleased(unreleased);
      await params.beginActivation(mode);
      return;
    }
  }

  resetBudget(): void {
    this.#consecutiveReplacements = 0;
  }

  clearPending(): void {
    this.#pending = null;
  }

  enqueue(request: PendingRuntimeRecovery): void {
    if (this.#inFlight) {
      this.#pending = request;
      return;
    }
    this.#start(request);
  }

  #start(initial: PendingRuntimeRecovery): void {
    const recovery = this.#runLoop(initial)
      .catch((error: unknown) => {
        this.hooks.log("error", "runtime.recovery.failed", { error });
      })
      .finally(() => {
        if (this.#inFlight !== recovery) {
          return;
        }
        const pending = this.#pending;
        if (pending !== null && this.hooks.canContinue()) {
          this.#pending = null;
          this.#start(pending);
          return;
        }
        this.#pending = null;
        this.#inFlight = null;
        this.hooks.onActivityChanged();
      });
    this.#inFlight = recovery;
  }

  async #runLoop(initial: PendingRuntimeRecovery): Promise<void> {
    let next: PendingRuntimeRecovery | null = initial;
    while (next !== null) {
      const current = next;
      next = null;
      await this.#runStep(current);
      if (!this.hooks.canContinue()) {
        this.#pending = null;
        return;
      }
      if (this.#pending !== null) {
        next = this.#pending;
        this.#pending = null;
      }
    }
  }

  async #runStep(request: PendingRuntimeRecovery): Promise<void> {
    if (!this.hooks.isActiveTarget(request.runtime)) {
      return;
    }
    const startedAt = Date.now();
    const runtimeType = isSupportedLocalRuntimeType(request.runtime.runtimeName)
      ? request.runtime.runtimeName
      : undefined;
    const budgetExhausted =
      request.kind === "replace" &&
      ++this.#consecutiveReplacements > MAX_PRE_RUN_RUNTIME_REPLACEMENTS;
    if (budgetExhausted) {
      this.hooks.log("error", "runtime.recovery.replacement_budget_exhausted", {
        replacements: this.#consecutiveReplacements,
        maxReplacements: MAX_PRE_RUN_RUNTIME_REPLACEMENTS,
      });
    }
    let cleanupFailure: unknown;
    try {
      await this.hooks.deactivate(request.runtime);
    } catch (error) {
      cleanupFailure = error;
    }
    if (cleanupFailure) {
      const cleanupError =
        cleanupFailure instanceof ContextRuntimeCleanupError
          ? cleanupFailure
          : new ContextRuntimeCleanupError([cleanupFailure]);
      this.hooks.log("error", "runtime.recovery.cleanup_failed", {
        error: cleanupFailure,
        budgetExhausted,
      });
      try {
        if (this.hooks.canContinue()) {
          await this.hooks.failQueuedRun(
            new RuntimeExecutionError(
              {
                code: "execution_failed",
                ...(runtimeType ? { runtime_type: runtimeType } : {}),
                detail:
                  "stage=runtime_replacement; code=runtime_cleanup_failed",
              },
              { cause: cleanupFailure },
            ),
          );
        }
      } finally {
        this.#recordTerminalFailure(cleanupError);
        this.#resetAfterTerminalFailure();
      }
      return;
    }
    if (!this.hooks.canContinue()) {
      return;
    }
    if (budgetExhausted) {
      const exhaustionError = new RuntimeExecutionError({
        code: "execution_failed",
        ...(runtimeType ? { runtime_type: runtimeType } : {}),
        detail:
          "stage=runtime_replacement; code=runtime_replacement_budget_exhausted",
      });
      try {
        await this.hooks.failQueuedRun(exhaustionError);
      } finally {
        this.#recordTerminalFailure(exhaustionError);
        this.#resetAfterTerminalFailure();
      }
      return;
    }
    let mode: "start" | "resume";
    try {
      mode = await this.hooks.resolveActivationMode();
    } catch (error) {
      if (
        !this.hooks.canContinue() ||
        this.hooks.isActivationCancelled(error)
      ) {
        return;
      }
      this.hooks.log("error", "runtime.recovery.resolve_mode_failed", {
        error,
      });
      try {
        await this.hooks.failQueuedRun(error);
      } finally {
        this.#recordTerminalFailure(error);
        this.#resetAfterTerminalFailure();
      }
      return;
    }
    const activationOptions = request.wakeLocalModel
      ? { wakeLocalModel: true as const }
      : undefined;
    for (
      let attempt = 1;
      attempt <= MAX_RECOVERY_ACTIVATION_ATTEMPTS;
      attempt += 1
    ) {
      try {
        await this.hooks.beginActivation(mode, activationOptions);
        this.hooks.log("info", "runtime.recovery.completed", {
          attempt,
          durationMs: Date.now() - startedAt,
        });
        return;
      } catch (error) {
        if (
          !this.hooks.canContinue() ||
          this.hooks.isActivationCancelled(error)
        ) {
          return;
        }
        if (error instanceof ContextRuntimeCleanupError) {
          this.hooks.log("error", "runtime.recovery.cleanup_failed", {
            attempt,
            error,
          });
          try {
            await this.hooks.failQueuedRun(error);
          } finally {
            this.#recordTerminalFailure(error);
            this.#resetAfterTerminalFailure();
          }
          return;
        }
        this.hooks.log(
          attempt < MAX_RECOVERY_ACTIVATION_ATTEMPTS ? "warn" : "error",
          "runtime.recovery.activation_failed",
          {
            attempt,
            maxAttempts: MAX_RECOVERY_ACTIVATION_ATTEMPTS,
            error,
          },
        );
        if (attempt === MAX_RECOVERY_ACTIVATION_ATTEMPTS) {
          try {
            await this.hooks.failQueuedRun(error);
          } finally {
            this.#recordTerminalFailure(error);
            this.#resetAfterTerminalFailure();
          }
        }
      }
    }
  }

  #recordTerminalFailure(error: unknown): void {
    this.#lastTerminalFailure =
      error instanceof Error
        ? error
        : new Error("Runtime recovery terminated with failure", {
            cause: error,
          });
    this.#terminalFailureSequence += 1;
  }

  #resetAfterTerminalFailure(): void {
    this.#consecutiveReplacements = 0;
    this.#pending = null;
  }
}
