import type { QuitApplyResult } from "./quit-update-apply.js";

export interface QuitEvent {
  preventDefault(): void;
}

export type QuitShutdownStage =
  | "report_shutdown_cause"
  | "detach_daemon"
  | "stop_tasks"
  | "prepare_shutdown"
  | "stop_local_models"
  | "stop_host"
  | "stop_local_services"
  | "apply_waiting_update"
  | "relaunch"
  | "timeout";

export interface QuitShutdownBudgets {
  // Parallel pre-host teardown: busy-quit task cancellation, V2 release
  // orchestrator shutdown prep, and local model unloading via the live Daemon.
  readonly preHostMs: number;
  // ModuleHost teardown (closes windows, terminates ComputerDaemon, tears down IPC/tray).
  readonly hostStopMs: number;
  // Dedicated budget reserved for local background service teardown (`--stop`).
  readonly localServicesMs: number;
  // Relaunch scheduling budget (macOS LaunchServices or Electron relaunch).
  readonly relaunchMs: number;
  // Final safety margin before the hard watchdog forces app.exit(0).
  readonly safetyMarginMs: number;
}

export const DEFAULT_QUIT_SHUTDOWN_BUDGETS: QuitShutdownBudgets = {
  preHostMs: 8_000,
  hostStopMs: 8_000,
  localServicesMs: 20_000,
  relaunchMs: 3_000,
  safetyMarginMs: 2_000,
};

export function resolveQuitShutdownBudgets(
  overrides?: Partial<QuitShutdownBudgets>,
): QuitShutdownBudgets {
  const clamp = (value: number | undefined, fallback: number): number =>
    value !== undefined && Number.isFinite(value)
      ? Math.max(0, Math.round(value))
      : fallback;
  return {
    preHostMs: clamp(
      overrides?.preHostMs,
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.preHostMs,
    ),
    hostStopMs: clamp(
      overrides?.hostStopMs,
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    ),
    localServicesMs: clamp(
      overrides?.localServicesMs,
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.localServicesMs,
    ),
    relaunchMs: clamp(
      overrides?.relaunchMs,
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.relaunchMs,
    ),
    safetyMarginMs: clamp(
      overrides?.safetyMarginMs,
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.safetyMarginMs,
    ),
  };
}

export function totalQuitShutdownBudgetMs(
  budgets: QuitShutdownBudgets = DEFAULT_QUIT_SHUTDOWN_BUDGETS,
): number {
  return (
    budgets.preHostMs +
    budgets.hostStopMs +
    budgets.localServicesMs +
    budgets.relaunchMs +
    budgets.safetyMarginMs
  );
}

// Explicitly bound to the sum of stage budgets (41_000 ms) so worst-case
// pre-host + host teardown can never starve stopLocalServicesOnQuit().
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = totalQuitShutdownBudgetMs(
  DEFAULT_QUIT_SHUTDOWN_BUDGETS,
);

export interface QuitDeadlineBudget {
  readonly startedAt: number;
  readonly deadlineAt: number;
  readonly totalTimeoutMs: number;
  readonly budgets: QuitShutdownBudgets;
  remainingMs(): number;
  allocate(stageCapMs: number, reserveAfterMs: number): number;
}

export function createQuitDeadlineBudget(
  options: {
    readonly budgets?: Partial<QuitShutdownBudgets>;
    readonly totalTimeoutMs?: number;
    readonly now?: () => number;
  } = {},
): QuitDeadlineBudget {
  const now = options.now ?? (() => Date.now());
  const budgets = resolveQuitShutdownBudgets(options.budgets);
  const sumMs = totalQuitShutdownBudgetMs(budgets);
  const totalTimeoutMs =
    options.totalTimeoutMs !== undefined &&
    Number.isFinite(options.totalTimeoutMs)
      ? Math.max(0, Math.round(options.totalTimeoutMs))
      : sumMs;
  const startedAt = now();
  const deadlineAt = startedAt + totalTimeoutMs;
  const remainingMs = (): number => Math.max(0, deadlineAt - now());
  const allocate = (stageCapMs: number, reserveAfterMs: number): number => {
    const remaining = remainingMs();
    const available = Math.max(0, remaining - Math.max(0, reserveAfterMs));
    return Math.min(Math.max(0, stageCapMs), available);
  };
  return {
    startedAt,
    deadlineAt,
    totalTimeoutMs,
    budgets,
    remainingMs,
    allocate,
  };
}

export interface QuitGuardOptions {
  readonly isBusy: () => boolean;
  readonly getWaitingShellVersion?: () => string | undefined;
  readonly isAutomaticQuit: () => boolean;
  readonly confirmBusyQuit: (options?: {
    readonly waitingShellVersion?: string;
  }) => Promise<boolean>;
  // Busy-quit task cancellation: notifies the live Daemon to prepare its
  // structured stop-tasks shutdown reason and cancels active Room Runs WITHOUT
  // terminating the Daemon yet, so `stopLocalModels` can reuse the live Daemon.
  readonly stopTasksBeforeQuit?: (budgetMs?: number) => Promise<void>;
  readonly prepareQuit: () => "quit" | "update" | void;
  // Best-effort reports structured shutdown cause (`manual_quit` vs update) to
  // TeamHub before host teardown. Skipped on L1 live-Daemon detach updates.
  readonly reportShutdownCause?: (
    context: {
      readonly stopReason: "quit" | "update";
      readonly automatic: boolean;
      readonly shouldStopTasks: boolean;
    },
    budgetMs?: number,
  ) => void | Promise<void>;
  // Stops future V2 transitions and waits boundedly for an active apply,
  // recovery, or rollback to settle before host teardown.
  readonly prepareShutdown?: (budgetMs: number) => Promise<void>;
  // Detaches the live socket-managed Computer Daemon before `stopHost` during
  // an update restart so running sessions survive shell updates uninterrupted.
  // Only invoked when stopReason === "update" and not stopping tasks.
  readonly detachDaemonForUpdate?: (budgetMs: number) => Promise<void>;
  // Unloads local models through the live Go Computer Daemon before `stopHost`
  // terminates the Daemon. Only invoked when stopReason === "quit".
  readonly stopLocalModels?: (budgetMs: number) => Promise<void>;
  readonly stopHost: (
    reason: "quit" | "update",
    budgetMs?: number,
  ) => Promise<void>;
  // Stops local background services (`--stop`) after `stopHost` has closed
  // windows and terminated the Daemon. Only invoked when stopReason === "quit",
  // and guaranteed its reserved `localServicesMs` budget.
  readonly stopLocalServices?: (budgetMs: number) => Promise<void>;
  // Applies a staged shell update waiting for explicit quit after local
  // models, daemon tasks, and local services have stopped. Returns
  // "deferred-external" when a detached Windows helper owns relaunch.
  readonly applyWaitingUpdateOnQuit?: () => Promise<QuitApplyResult>;
  readonly requestAppQuit: () => void;
  readonly relaunchIfNeeded: () => void | Promise<void>;
  readonly exitApp: () => void;
  // Optional stage budget overrides; defaults to DEFAULT_QUIT_SHUTDOWN_BUDGETS.
  readonly shutdownBudgets?: Partial<QuitShutdownBudgets>;
  // Maximum time to wait for graceful teardown before exiting anyway so a
  // wedged shutdown step cannot leave a zombie Desktop process. Defaults to
  // the explicit sum of `shutdownBudgets` (41_000 ms).
  readonly shutdownTimeoutMs?: number;
  readonly onShutdownError?: (stage: QuitShutdownStage, error: unknown) => void;
}

export interface QuitGuard {
  requestQuit(): Promise<void>;
  handleBeforeQuit(event: QuitEvent): void;
}

/**
 * Coordinates every quit entry point (Tray Quit, Cmd+Q, Dock/App menu Quit,
 * updater restarts, and installer `--quit`) through one confirmation and
 * deadline-budgeted shutdown sequence.
 */
export function createQuitGuard(options: QuitGuardOptions): QuitGuard {
  let quitting = false;
  let confirming = false;
  let confirmed = false;
  let stopTasksOnQuit = false;

  const requestQuit = async (): Promise<void> => {
    if (quitting || confirming) return;
    let shouldStopTasks = false;
    const isBusy = options.isBusy();
    const waitingShellVersion = options.getWaitingShellVersion?.();
    if (
      (isBusy || waitingShellVersion !== undefined) &&
      !options.isAutomaticQuit()
    ) {
      confirming = true;
      let proceed: boolean;
      try {
        proceed = await options.confirmBusyQuit(
          waitingShellVersion !== undefined
            ? { waitingShellVersion }
            : undefined,
        );
      } catch {
        return;
      } finally {
        confirming = false;
      }
      if (!proceed || quitting) return;
      shouldStopTasks = isBusy;
    }
    confirmed = true;
    stopTasksOnQuit = shouldStopTasks;
    options.requestAppQuit();
  };

  const handleBeforeQuit = (event: QuitEvent): void => {
    if (quitting) {
      event.preventDefault();
      return;
    }
    const automatic = options.isAutomaticQuit();
    if (!automatic && confirming) {
      event.preventDefault();
      return;
    }
    if (
      !automatic &&
      !confirmed &&
      (options.isBusy() || options.getWaitingShellVersion?.() !== undefined)
    ) {
      event.preventDefault();
      void requestQuit();
      return;
    }
    const shouldStopTasks = !automatic && stopTasksOnQuit;
    quitting = true;
    confirmed = false;
    stopTasksOnQuit = false;
    event.preventDefault();
    const preparedReason = options.prepareQuit();
    const stopReason = preparedReason ?? (automatic ? "update" : "quit");

    const baseBudgets = resolveQuitShutdownBudgets(options.shutdownBudgets);
    const defaultTotalMs = totalQuitShutdownBudgetMs(baseBudgets);
    const timeoutMs = options.shutdownTimeoutMs ?? defaultTotalMs;
    const boundedTotal = timeoutMs > 0 && Number.isFinite(timeoutMs);

    const hasReportShutdownCause = Boolean(options.reportShutdownCause);
    const hasDetachDaemon = Boolean(
      stopReason === "update" &&
      !shouldStopTasks &&
      options.detachDaemonForUpdate,
    );
    const hasStopTasks = Boolean(
      shouldStopTasks && options.stopTasksBeforeQuit,
    );
    const hasPrepareShutdown = Boolean(options.prepareShutdown);
    const hasStopLocalModels = Boolean(
      stopReason === "quit" && options.stopLocalModels,
    );
    const hasPreHost =
      hasReportShutdownCause ||
      hasDetachDaemon ||
      hasStopTasks ||
      hasPrepareShutdown ||
      hasStopLocalModels;
    const hasLocalServices = Boolean(
      stopReason === "quit" && options.stopLocalServices,
    );

    // When an explicit shutdownTimeoutMs is smaller than the active stage sum,
    // scale active stage caps proportionally when multi-stage coordination is
    // active, or defer to the outer watchdog when only stopHost runs.
    const activeSumMs =
      (hasPreHost ? baseBudgets.preHostMs : 0) +
      baseBudgets.hostStopMs +
      (hasLocalServices ? baseBudgets.localServicesMs : 0) +
      baseBudgets.relaunchMs +
      baseBudgets.safetyMarginMs;
    const tightHostOnlyOverride =
      boundedTotal &&
      options.shutdownTimeoutMs !== undefined &&
      !hasPreHost &&
      !hasLocalServices &&
      timeoutMs < activeSumMs;
    const scale =
      boundedTotal &&
      !tightHostOnlyOverride &&
      activeSumMs > 0 &&
      timeoutMs < activeSumMs
        ? timeoutMs / activeSumMs
        : 1;
    const effectiveBudgets: QuitShutdownBudgets =
      scale < 1
        ? {
            preHostMs: Math.floor(baseBudgets.preHostMs * scale),
            hostStopMs: Math.floor(baseBudgets.hostStopMs * scale),
            localServicesMs: Math.floor(baseBudgets.localServicesMs * scale),
            relaunchMs: Math.floor(baseBudgets.relaunchMs * scale),
            safetyMarginMs: Math.floor(baseBudgets.safetyMarginMs * scale),
          }
        : baseBudgets;

    const deadline = createQuitDeadlineBudget({
      budgets: effectiveBudgets,
      ...(boundedTotal ? { totalTimeoutMs: timeoutMs } : {}),
    });

    let exited = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const finishExit = (): void => {
      if (exited) return;
      exited = true;
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
      options.exitApp();
    };
    if (boundedTotal) {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = undefined;
        options.onShutdownError?.(
          "timeout",
          new Error(`Quit teardown timed out after ${timeoutMs}ms`),
        );
        finishExit();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }

    const runStageWithBudget = async (
      stage: Exclude<QuitShutdownStage, "timeout">,
      task: () => void | Promise<void>,
      stageTimeoutMs: number | undefined,
    ): Promise<void> => {
      let execution: Promise<void>;
      try {
        execution = Promise.resolve(task());
      } catch (error) {
        options.onShutdownError?.(stage, error);
        return;
      }
      if (stageTimeoutMs === undefined || !Number.isFinite(stageTimeoutMs)) {
        try {
          await execution;
        } catch (error) {
          options.onShutdownError?.(stage, error);
        }
        return;
      }
      // Absorb late rejections after a stage times out so they never surface as
      // unhandled rejections once teardown has moved to the next phase.
      execution.catch(() => {});
      let timedOut = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const clampedMs = Math.max(0, stageTimeoutMs);
      const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve("timeout");
        }, clampedMs);
        timer.unref?.();
      });
      try {
        const outcome = await Promise.race([
          execution.then(() => "done" as const),
          timeout,
        ]);
        if (outcome === "timeout") {
          options.onShutdownError?.(
            stage,
            new Error(`Quit stage "${stage}" timed out after ${clampedMs}ms`),
          );
        }
      } catch (error) {
        if (!timedOut) {
          options.onShutdownError?.(stage, error);
        }
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };

    const localServicesReserve = hasLocalServices
      ? effectiveBudgets.localServicesMs
      : 0;
    const relaunchReserve = effectiveBudgets.relaunchMs;
    const safetyReserve = effectiveBudgets.safetyMarginMs;

    const runShutdown = async (): Promise<void> => {
      if (hasPreHost) {
        const preHostBudget = boundedTotal
          ? deadline.allocate(
              effectiveBudgets.preHostMs,
              effectiveBudgets.hostStopMs +
                localServicesReserve +
                relaunchReserve +
                safetyReserve,
            )
          : effectiveBudgets.preHostMs;
        const preHostStageTimeout = boundedTotal ? preHostBudget : undefined;
        const preHostTasks: Promise<void>[] = [];
        if (hasReportShutdownCause && options.reportShutdownCause) {
          const reportCause = options.reportShutdownCause;
          preHostTasks.push(
            runStageWithBudget(
              "report_shutdown_cause",
              () =>
                reportCause(
                  { stopReason, automatic, shouldStopTasks },
                  preHostBudget,
                ),
              preHostStageTimeout,
            ),
          );
        }
        if (hasDetachDaemon && options.detachDaemonForUpdate) {
          const detachDaemon = options.detachDaemonForUpdate;
          preHostTasks.push(
            runStageWithBudget(
              "detach_daemon",
              () => detachDaemon(preHostBudget),
              preHostStageTimeout,
            ),
          );
        }
        // Kick off stopTasksBeforeQuit synchronously first so busy quit arms
        // the live Daemon's shutdown reason before stopLocalModels starts,
        // while keeping the Daemon alive so stopLocalModels reuses it.
        if (hasStopTasks && options.stopTasksBeforeQuit) {
          const stopTasks = options.stopTasksBeforeQuit;
          preHostTasks.push(
            runStageWithBudget(
              "stop_tasks",
              () => stopTasks(preHostBudget),
              preHostStageTimeout,
            ),
          );
        }
        if (hasPrepareShutdown && options.prepareShutdown) {
          const prepareShutdown = options.prepareShutdown;
          preHostTasks.push(
            runStageWithBudget(
              "prepare_shutdown",
              () => prepareShutdown(preHostBudget),
              preHostStageTimeout,
            ),
          );
        }
        if (hasStopLocalModels && options.stopLocalModels) {
          const stopLocalModels = options.stopLocalModels;
          preHostTasks.push(
            runStageWithBudget(
              "stop_local_models",
              () => stopLocalModels(preHostBudget),
              preHostStageTimeout,
            ),
          );
        }
        await Promise.all(preHostTasks);
      }
      if (exited) return;

      const hostBudget = tightHostOnlyOverride
        ? deadline.remainingMs()
        : boundedTotal
          ? deadline.allocate(
              effectiveBudgets.hostStopMs,
              localServicesReserve + relaunchReserve + safetyReserve,
            )
          : effectiveBudgets.hostStopMs;
      const hostStageTimeout =
        boundedTotal && !tightHostOnlyOverride ? hostBudget : undefined;
      await runStageWithBudget(
        "stop_host",
        () => options.stopHost(stopReason, hostBudget),
        hostStageTimeout,
      );
      if (exited) return;

      if (hasLocalServices && options.stopLocalServices) {
        const stopLocalServices = options.stopLocalServices;
        const servicesBudget = boundedTotal
          ? deadline.allocate(
              effectiveBudgets.localServicesMs,
              relaunchReserve + safetyReserve,
            )
          : effectiveBudgets.localServicesMs;
        const servicesStageTimeout = boundedTotal ? servicesBudget : undefined;
        await runStageWithBudget(
          "stop_local_services",
          () => stopLocalServices(servicesBudget),
          servicesStageTimeout,
        );
        if (exited) return;
      }

      let skipRelaunch = false;
      if (stopReason === "quit" && options.applyWaitingUpdateOnQuit) {
        const applyWaitingUpdate = options.applyWaitingUpdateOnQuit;
        const applyBudget = boundedTotal
          ? deadline.allocate(
              Math.max(effectiveBudgets.relaunchMs, 10_000),
              safetyReserve,
            )
          : undefined;
        await runStageWithBudget(
          "apply_waiting_update",
          async () => {
            const result = await applyWaitingUpdate();
            if (result === "deferred-external") {
              skipRelaunch = true;
            }
          },
          applyBudget,
        );
        if (exited) return;
      }

      if (!skipRelaunch) {
        const relaunchBudget = tightHostOnlyOverride
          ? deadline.remainingMs()
          : boundedTotal
            ? deadline.allocate(effectiveBudgets.relaunchMs, safetyReserve)
            : effectiveBudgets.relaunchMs;
        const relaunchStageTimeout =
          boundedTotal && !tightHostOnlyOverride ? relaunchBudget : undefined;
        await runStageWithBudget(
          "relaunch",
          () => options.relaunchIfNeeded(),
          relaunchStageTimeout,
        );
      }
    };

    void runShutdown().finally(finishExit);
  };

  return { requestQuit, handleBeforeQuit };
}
