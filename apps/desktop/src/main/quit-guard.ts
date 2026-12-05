export interface QuitEvent {
  preventDefault(): void;
}

export interface QuitGuardOptions {
  readonly isBusy: () => boolean;
  readonly isAutomaticQuit: () => boolean;
  readonly confirmBusyQuit: () => Promise<boolean>;
  readonly stopTasksBeforeQuit?: () => Promise<void>;
  readonly prepareQuit: () => "quit" | "update" | void;
  readonly stopHost: (reason: "quit" | "update") => Promise<void>;
  readonly requestAppQuit: () => void;
  readonly relaunchIfNeeded: () => void | Promise<void>;
  readonly exitApp: () => void;
  // Maximum time to wait for graceful teardown before exiting anyway so a
  // wedged shutdown step cannot leave a zombie Desktop process.
  readonly shutdownTimeoutMs?: number;
  readonly onShutdownError?: (
    stage: "stop_tasks" | "stop_host" | "relaunch" | "timeout",
    error: unknown,
  ) => void;
}

const DEFAULT_SHUTDOWN_TIMEOUT_MS = 35_000;

export interface QuitGuard {
  requestQuit(): Promise<void>;
  handleBeforeQuit(event: QuitEvent): void;
}

/**
 * Coordinates every quit entry point (Tray Quit, Cmd+Q, Dock/App menu Quit,
 * updater restarts, and installer `--quit`) through one confirmation and
 * shutdown sequence.
 */
export function createQuitGuard(options: QuitGuardOptions): QuitGuard {
  let quitting = false;
  let confirming = false;
  let confirmed = false;
  let stopTasksOnQuit = false;

  const requestQuit = async (): Promise<void> => {
    if (quitting || confirming) return;
    let shouldStopTasks = false;
    if (options.isBusy() && !options.isAutomaticQuit()) {
      confirming = true;
      let proceed: boolean;
      try {
        proceed = await options.confirmBusyQuit();
      } catch {
        return;
      } finally {
        confirming = false;
      }
      if (!proceed || quitting) return;
      shouldStopTasks = true;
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
    if (!automatic && !confirmed && options.isBusy()) {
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
    const runShutdown = async (): Promise<void> => {
      if (shouldStopTasks && options.stopTasksBeforeQuit) {
        try {
          await options.stopTasksBeforeQuit();
        } catch (error) {
          options.onShutdownError?.("stop_tasks", error);
        }
      }
      try {
        await options.stopHost(stopReason);
      } catch (error) {
        options.onShutdownError?.("stop_host", error);
      }
      try {
        await options.relaunchIfNeeded();
      } catch (error) {
        options.onShutdownError?.("relaunch", error);
      }
    };
    const timeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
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
    if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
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
    void runShutdown().finally(finishExit);
  };

  return { requestQuit, handleBeforeQuit };
}
