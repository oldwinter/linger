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

  constructor(private readonly hooks: RuntimeRecoveryCoordinatorHooks) {}

  get promise(): Promise<void> | null {
    return this.#inFlight;
  }

  isBusy(): boolean {
    return this.#inFlight !== null || this.#pending !== null;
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
        if (this.#inFlight === recovery) {
          this.#inFlight = null;
        }
        this.hooks.onActivityChanged();
        const pending = this.#pending;
        if (
          pending !== null &&
          this.#inFlight === null &&
          this.hooks.canContinue()
        ) {
          this.#pending = null;
          this.#start(pending);
        }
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
    if (budgetExhausted) {
      this.#resetAfterTerminalFailure();
    }
    if (cleanupFailure) {
      throw new Error("Runtime recovery cleanup failed", {
        cause: cleanupFailure,
      });
    }
    if (!this.hooks.canContinue()) {
      return;
    }
    if (budgetExhausted) {
      const runtimeType = isSupportedLocalRuntimeType(
        request.runtime.runtimeName,
      )
        ? request.runtime.runtimeName
        : undefined;
      await this.hooks.failQueuedRun(
        new RuntimeExecutionError({
          code: "computer_unavailable",
          ...(runtimeType ? { runtime_type: runtimeType } : {}),
          detail:
            "stage=runtime_replacement; code=runtime_replacement_budget_exhausted",
        }),
      );
      return;
    }
    const mode = await this.hooks.resolveActivationMode();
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
          this.hooks.isActivationCancelled(error) ||
          error instanceof ContextRuntimeCleanupError
        ) {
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
          this.#resetAfterTerminalFailure();
          await this.hooks.failQueuedRun(error);
        }
      }
    }
  }

  #resetAfterTerminalFailure(): void {
    this.#consecutiveReplacements = 0;
    this.#pending = null;
  }
}
