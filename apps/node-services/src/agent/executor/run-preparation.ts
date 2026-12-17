import type { AgentLogger } from "../observability/agent-log.js";
import type { AntigravityModelRecoveryBudget } from "../runner-gateway/runner-operation.js";
import type { ContextRuntimeStatePort } from "./context-runtime-state.js";
import type { ToolRunContext } from "./types.js";

export interface RunPreparationOptions {
  readonly onLoadingLocalModel?: () => void;
  readonly recoveryBudget?: AntigravityModelRecoveryBudget;
}

export type PrepareNextRun = (
  signal: AbortSignal,
  options?: RunPreparationOptions,
) => Promise<boolean>;

export type ActiveRunObserver = (
  context: ToolRunContext | null,
  recoveryBudget?: AntigravityModelRecoveryBudget,
) => void;

/** A provider attempt can end without settling the durable Run. Keep the
 * catalog budget alive across those attempts, even if another Run intervenes. */
export class RunPreparation {
  readonly #budgets = new Map<string, AntigravityModelRecoveryBudget>();
  readonly #observe: ActiveRunObserver | undefined;
  readonly #logger: AgentLogger;
  readonly #antigravity: boolean;
  readonly prepareNextRun?: PrepareNextRun;

  constructor({
    runtimeName,
    logger,
    state,
    onActiveRunContextChanged,
    prepareNextRun,
  }: {
    readonly runtimeName?: string;
    readonly logger: AgentLogger;
    readonly state: ContextRuntimeStatePort;
    readonly onActiveRunContextChanged?: ActiveRunObserver;
    readonly prepareNextRun?: PrepareNextRun;
  }) {
    this.#logger = logger;
    this.#observe = onActiveRunContextChanged;
    this.#antigravity = runtimeName === "antigravity";
    if (prepareNextRun) {
      this.prepareNextRun = (signal, options) =>
        this.#budgets.size === 0
          ? prepareNextRun(signal, options)
          : this.#prepareRetry(state, prepareNextRun, signal, options);
    }
  }

  async #prepareRetry(
    state: ContextRuntimeStatePort,
    prepare: PrepareNextRun,
    signal: AbortSignal,
    options?: RunPreparationOptions,
  ) {
    // Only a requeued Run needs a preview. Single-Run in-memory adapters
    // can omit peekQueuedRun.
    const queued = await state.peekQueuedRun?.();
    const budget = queued
      ? this.#budgets.get(queued.runId)
      : this.#budgets.size === 1
        ? this.#budgets.values().next().value
        : undefined;
    return prepare(
      signal,
      budget ? { ...options, recoveryBudget: budget } : options,
    );
  }

  report(context: ToolRunContext | null): void {
    try {
      if (context && this.#antigravity) {
        const budget = this.#budgets.get(context.runId) ?? { consumed: false };
        this.#budgets.set(context.runId, budget);
        this.#observe?.(context, budget);
      } else {
        this.#observe?.(context);
      }
    } catch (error) {
      this.#logger.log("warn", "local_run.log_context_failed", {
        ...(context ? { runId: context.runId } : {}),
        error,
      });
    }
  }

  settle(runId: string): void {
    this.#budgets.delete(runId);
  }

  clear(): void {
    this.#budgets.clear();
  }
}
