import type { DesktopUpdateWaitingReason } from "../shared/api.js";

export interface CleanRestartDrainAck {
  readonly activeOperations: number;
  readonly activeModelInvokes: number;
}

export interface ConfirmCleanRestartDrainHooks {
  readonly enterUpdateDrain?: ((reason: string) => void) | undefined;
  readonly enterUpdateDrainConfirmed?:
    | ((reason: string) => Promise<CleanRestartDrainAck>)
    | undefined;
  readonly exitUpdateDrain?: (() => void) | undefined;
  readonly activeWorkCount: () => number;
}

export type CleanRestartDrainResult =
  | { readonly proceed: true; readonly armedFence: boolean }
  | {
      readonly proceed: false;
      readonly aborted: boolean;
      readonly activeOperations: number;
      readonly activeModelInvokes: number;
      readonly waitingReason?: DesktopUpdateWaitingReason;
    };

export interface PrepareCleanRestartOptions {
  readonly force: boolean;
  readonly surviveActiveWork: boolean;
  readonly requiresCleanRestart?: boolean;
  readonly assessSurvival?: () => Promise<
    | { readonly eligible: true }
    | {
        readonly eligible: false;
        readonly reason: Exclude<
          DesktopUpdateWaitingReason,
          "active_tasks" | "voice_active"
        >;
      }
  >;
  readonly drainHooks: ConfirmCleanRestartDrainHooks;
  readonly isStillEligible: () => boolean;
}

export type PrepareCleanRestartResult =
  | {
      readonly proceed: true;
      readonly cleanRestart: boolean;
      readonly armedFence: boolean;
    }
  | {
      readonly proceed: false;
      readonly aborted: boolean;
      readonly activeOperations: number;
      readonly activeModelInvokes: number;
      readonly waitingReason?: DesktopUpdateWaitingReason;
    };

/**
 * Resolves whether a Shell update requires a clean restart (terminating the
 * daemon rather than detaching it) and, for non-forced clean restarts,
 * synchronously confirms an admission drain fence before swapping the bundle.
 * If work (such as a scheduled background_routine or task run) raced in before
 * the daemon acknowledged the drain, releases the fence and defers the restart
 * so active work is never silently killed.
 */
export async function prepareCleanRestartInstall(
  options: PrepareCleanRestartOptions,
): Promise<PrepareCleanRestartResult> {
  let cleanRestart = false;
  let waitingReason: DesktopUpdateWaitingReason | undefined;
  if (!options.surviveActiveWork) {
    if (options.force || options.requiresCleanRestart) {
      cleanRestart = true;
      if (options.requiresCleanRestart) waitingReason = "breaking_update";
    } else if (options.assessSurvival) {
      const assessment = await options.assessSurvival();
      if (!assessment.eligible) {
        cleanRestart = true;
        waitingReason = assessment.reason;
      }
    }
  }
  if (!options.isStillEligible()) {
    return {
      proceed: false,
      aborted: true,
      activeOperations: 0,
      activeModelInvokes: 0,
    };
  }
  if (options.force || options.surviveActiveWork || !cleanRestart) {
    return { proceed: true, cleanRestart, armedFence: false };
  }
  const drain = await confirmCleanRestartDrain(
    options.drainHooks,
    options.isStillEligible,
    waitingReason,
  );
  if (!drain.proceed) return drain;
  return { proceed: true, cleanRestart: true, armedFence: drain.armedFence };
}

export interface ForceStopTasksHooks {
  readonly version: string;
  readonly runningCount: number;
  readonly modelInvokeCount: number;
  readonly stopTasksBeforeUpdate: () => Promise<{
    readonly runsCancelRequested?: number;
  } | void>;
  readonly log: {
    info(event: string, data?: Record<string, unknown>): void;
    warn(event: string, data?: Record<string, unknown>): void;
  };
}

export async function stopActiveTasksForForceInstall(
  hooks: ForceStopTasksHooks,
): Promise<number> {
  hooks.log.info("update.stopping_tasks_for_force_install", {
    version: hooks.version,
    running: hooks.runningCount,
    model_invokes: hooks.modelInvokeCount,
    reason: "update_install",
  });
  const stopResult = await hooks.stopTasksBeforeUpdate().catch((error) => {
    hooks.log.warn("update.stop_tasks_before_update_failed", {
      error: String(error),
    });
    return undefined;
  });
  return Math.max(hooks.runningCount, stopResult?.runsCancelRequested ?? 0);
}

export interface ApplyPlatformInstallHooks {
  readonly mode: "windows-archive" | "windows-setup" | "mac-swap";
  readonly cleanRestart: boolean;
  readonly prepareQuit?: (options: {
    readonly cleanRestart?: boolean;
    readonly reset?: boolean;
  }) => void;
  readonly runWindowsArchiveApply: () => Promise<void>;
  readonly runSetup: () => Promise<void>;
  readonly swap: () => Promise<void>;
  readonly recordInstalled: () => void;
  readonly quit: (options?: {
    readonly cleanRestart?: boolean;
  }) => Promise<void>;
  readonly restart: (options?: {
    readonly cleanRestart?: boolean;
  }) => Promise<void>;
}

export async function applyPlatformInstall(
  hooks: ApplyPlatformInstallHooks,
): Promise<void> {
  const { cleanRestart } = hooks;
  if (hooks.mode === "windows-archive" || hooks.mode === "windows-setup") {
    hooks.prepareQuit?.(cleanRestart ? { cleanRestart: true } : {});
    if (hooks.mode === "windows-archive") await hooks.runWindowsArchiveApply();
    else await hooks.runSetup();
    hooks.recordInstalled();
    await (cleanRestart ? hooks.quit({ cleanRestart: true }) : hooks.quit());
    return;
  }
  await hooks.swap();
  hooks.recordInstalled();
  await (cleanRestart
    ? hooks.restart({ cleanRestart: true })
    : hooks.restart());
}

export interface StagedInstallRunOptions {
  readonly version: string;
  readonly force: boolean;
  readonly surviveActiveWork: boolean;
  readonly waitSource: "auto" | "manual";
  readonly mode: "windows-archive" | "windows-setup" | "mac-swap";
  readonly requiresCleanRestart?: boolean | undefined;
  readonly assessSurvival?:
    | PrepareCleanRestartOptions["assessSurvival"]
    | undefined;
  readonly drainHooks: ConfirmCleanRestartDrainHooks;
  readonly isStillEligible: () => boolean;
  readonly isStopped: () => boolean;
  readonly runningCount: () => number;
  readonly modelInvokeCount: () => number;
  readonly stopTasksBeforeUpdate?:
    | ForceStopTasksHooks["stopTasksBeforeUpdate"]
    | undefined;
  readonly prepareQuit?: ApplyPlatformInstallHooks["prepareQuit"] | undefined;
  readonly runWindowsArchiveApply: () => Promise<void>;
  readonly runSetup: () => Promise<void>;
  readonly swap: () => Promise<void>;
  readonly recordInstalled: (interruptedRuns: number) => void;
  readonly quit: ApplyPlatformInstallHooks["quit"];
  readonly restart: ApplyPlatformInstallHooks["restart"];
  readonly log: ForceStopTasksHooks["log"];
  readonly onDeferred: (
    result: Extract<PrepareCleanRestartResult, { readonly proceed: false }>,
  ) => void;
  readonly onInstalling: (armedFence: boolean) => void;
  readonly onInstallError: (error: unknown) => void;
}

export async function executeStagedInstall(
  options: StagedInstallRunOptions,
): Promise<void> {
  const preflight = await prepareCleanRestartInstall({
    force: options.force,
    surviveActiveWork: options.surviveActiveWork,
    ...(options.requiresCleanRestart !== undefined
      ? { requiresCleanRestart: options.requiresCleanRestart }
      : {}),
    ...(options.assessSurvival
      ? { assessSurvival: options.assessSurvival }
      : {}),
    drainHooks: options.drainHooks,
    isStillEligible: options.isStillEligible,
  });
  if (!preflight.proceed) {
    if (!preflight.aborted) {
      options.log.info("update.clean_restart_deferred_active_work", {
        version: options.version,
        source: options.waitSource,
        active_operations: preflight.activeOperations,
        active_model_invokes: preflight.activeModelInvokes,
        ...(preflight.waitingReason
          ? { waiting_reason: preflight.waitingReason }
          : {}),
      });
    }
    options.onDeferred(preflight);
    return;
  }
  options.onInstalling(preflight.armedFence);
  options.log.info("update.installing", {
    version: options.version,
    reason: "update_install",
    ...(options.force ? { forced: true } : {}),
    ...(options.surviveActiveWork ? { survive_active_work: true } : {}),
  });
  let interruptedRuns = 0;
  if (
    options.force &&
    !options.surviveActiveWork &&
    options.drainHooks.activeWorkCount() > 0 &&
    options.stopTasksBeforeUpdate
  ) {
    interruptedRuns = await stopActiveTasksForForceInstall({
      version: options.version,
      runningCount: options.runningCount(),
      modelInvokeCount: options.modelInvokeCount(),
      stopTasksBeforeUpdate: options.stopTasksBeforeUpdate,
      log: options.log,
    });
    if (options.isStopped()) return;
  }
  try {
    await applyPlatformInstall({
      mode: options.mode,
      cleanRestart: preflight.cleanRestart,
      ...(options.prepareQuit ? { prepareQuit: options.prepareQuit } : {}),
      runWindowsArchiveApply: options.runWindowsArchiveApply,
      runSetup: options.runSetup,
      swap: options.swap,
      recordInstalled: () => options.recordInstalled(interruptedRuns),
      quit: options.quit,
      restart: options.restart,
    });
  } catch (error) {
    options.prepareQuit?.({ reset: true });
    options.onInstallError(error);
  }
}

export async function confirmCleanRestartDrain(
  hooks: ConfirmCleanRestartDrainHooks,
  isStillEligible: () => boolean,
  waitingReason?: DesktopUpdateWaitingReason,
): Promise<CleanRestartDrainResult> {
  if (hooks.enterUpdateDrainConfirmed) {
    const ack = await hooks.enterUpdateDrainConfirmed("update_install");
    if (!isStillEligible()) {
      hooks.exitUpdateDrain?.();
      return {
        proceed: false,
        aborted: true,
        activeOperations: ack.activeOperations,
        activeModelInvokes: ack.activeModelInvokes,
        ...(waitingReason ? { waitingReason } : {}),
      };
    }
    const live = hooks.activeWorkCount();
    if (ack.activeOperations + ack.activeModelInvokes > 0 || live > 0) {
      hooks.exitUpdateDrain?.();
      return {
        proceed: false,
        aborted: false,
        activeOperations: Math.max(ack.activeOperations, live),
        activeModelInvokes: ack.activeModelInvokes,
        ...(waitingReason ? { waitingReason } : {}),
      };
    }
    return { proceed: true, armedFence: true };
  }

  let armedFence = false;
  if (hooks.enterUpdateDrain) {
    hooks.enterUpdateDrain("update_install");
    armedFence = true;
  }
  const live = hooks.activeWorkCount();
  if (live > 0) {
    if (armedFence) hooks.exitUpdateDrain?.();
    return {
      proceed: false,
      aborted: false,
      activeOperations: live,
      activeModelInvokes: 0,
      ...(waitingReason ? { waitingReason } : {}),
    };
  }
  return { proceed: true, armedFence };
}
