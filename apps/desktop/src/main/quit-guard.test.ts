import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_QUIT_SHUTDOWN_BUDGETS,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  createQuitDeadlineBudget,
  createQuitGuard,
  totalQuitShutdownBudgetMs,
  type QuitGuardOptions,
  type QuitShutdownStage,
} from "./quit-guard.js";

const flush = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

function setup(
  overrides: Partial<{
    busy: boolean;
    automatic: boolean;
    confirm: () => Promise<boolean>;
    stopTasksBeforeQuit: () => Promise<void>;
    stopHost: (reason: "quit" | "update") => Promise<void>;
  }> = {},
) {
  const state = {
    busy: overrides.busy ?? false,
    automatic: overrides.automatic ?? false,
  };
  const confirmBusyQuit = vi.fn(overrides.confirm ?? (async () => true));
  const stopTasksBeforeQuit = vi.fn(
    overrides.stopTasksBeforeQuit ?? (async () => {}),
  );
  const prepareQuit = vi.fn();
  const stopHost = vi.fn(
    overrides.stopHost ?? (async (_reason: "quit" | "update") => {}),
  );
  const relaunchIfNeeded = vi.fn();
  const exitApp = vi.fn();
  const requestAppQuit = vi.fn(() => {
    guard.handleBeforeQuit({ preventDefault: vi.fn() });
  });
  const options: QuitGuardOptions = {
    isBusy: () => state.busy,
    isAutomaticQuit: () => state.automatic,
    confirmBusyQuit,
    stopTasksBeforeQuit,
    prepareQuit,
    stopHost,
    requestAppQuit,
    relaunchIfNeeded,
    exitApp,
  };
  const guard = createQuitGuard(options);
  return {
    state,
    guard,
    confirmBusyQuit,
    stopTasksBeforeQuit,
    prepareQuit,
    stopHost,
    requestAppQuit,
    relaunchIfNeeded,
    exitApp,
  };
}

describe("createQuitGuard", () => {
  it("intercepts Cmd+Q / before-quit when tasks are running and aborts cleanly when cancelled", async () => {
    const f = setup({ busy: true, confirm: async () => false });
    const event = { preventDefault: vi.fn() };

    f.guard.handleBeforeQuit(event);
    await flush();

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(f.confirmBusyQuit).toHaveBeenCalledOnce();
    expect(f.prepareQuit).not.toHaveBeenCalled();
    expect(f.requestAppQuit).not.toHaveBeenCalled();
    expect(f.stopHost).not.toHaveBeenCalled();
    expect(f.exitApp).not.toHaveBeenCalled();

    // Pressing Cmd+Q again later prompts again cleanly.
    const secondEvent = { preventDefault: vi.fn() };
    f.guard.handleBeforeQuit(secondEvent);
    await flush();
    expect(secondEvent.preventDefault).toHaveBeenCalledOnce();
    expect(f.confirmBusyQuit).toHaveBeenCalledTimes(2);
    expect(f.exitApp).not.toHaveBeenCalled();
  });

  it("proceeds without looping when Cmd+Q / before-quit is confirmed during running tasks", async () => {
    const f = setup({ busy: true, confirm: async () => true });
    const event = { preventDefault: vi.fn() };

    f.guard.handleBeforeQuit(event);
    await flush();

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(f.confirmBusyQuit).toHaveBeenCalledOnce();
    expect(f.requestAppQuit).toHaveBeenCalledOnce();
    expect(f.prepareQuit).toHaveBeenCalledOnce();
    expect(f.stopHost).toHaveBeenCalledExactlyOnceWith(
      "quit",
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    );
    expect(f.relaunchIfNeeded).toHaveBeenCalledOnce();
    expect(f.exitApp).toHaveBeenCalledOnce();
  });

  it("quits immediately without confirmation when idle", async () => {
    const f = setup({ busy: false });
    const event = { preventDefault: vi.fn() };

    f.guard.handleBeforeQuit(event);
    await flush();

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(f.confirmBusyQuit).not.toHaveBeenCalled();
    expect(f.prepareQuit).toHaveBeenCalledOnce();
    expect(f.stopHost).toHaveBeenCalledExactlyOnceWith(
      "quit",
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    );
    expect(f.exitApp).toHaveBeenCalledOnce();
  });

  it("deduplicates repeated Cmd+Q or Tray quit attempts while confirmation is open", async () => {
    let resolveConfirm!: (value: boolean) => void;
    const f = setup({
      busy: true,
      confirm: () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
        }),
    });
    const first = { preventDefault: vi.fn() };
    const second = { preventDefault: vi.fn() };

    f.guard.handleBeforeQuit(first);
    f.guard.handleBeforeQuit(second);
    void f.guard.requestQuit();

    expect(first.preventDefault).toHaveBeenCalledOnce();
    expect(second.preventDefault).toHaveBeenCalledOnce();
    expect(f.confirmBusyQuit).toHaveBeenCalledOnce();

    resolveConfirm(true);
    await flush();
    expect(f.stopHost).toHaveBeenCalledExactlyOnceWith(
      "quit",
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    );
    expect(f.exitApp).toHaveBeenCalledOnce();
  });

  it("funnels Tray requestQuit through the same confirmation without double prompting", async () => {
    const f = setup({ busy: true, confirm: async () => true });

    await f.guard.requestQuit();
    await flush();

    expect(f.confirmBusyQuit).toHaveBeenCalledOnce();
    expect(f.requestAppQuit).toHaveBeenCalledOnce();
    expect(f.prepareQuit).toHaveBeenCalledOnce();
    expect(f.stopHost).toHaveBeenCalledExactlyOnceWith(
      "quit",
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    );
    expect(f.exitApp).toHaveBeenCalledOnce();
  });

  it("bypasses confirmation for automatic updater or installer --quit exits even while busy", async () => {
    const f = setup({ busy: true, automatic: true });
    const event = { preventDefault: vi.fn() };

    f.guard.handleBeforeQuit(event);
    await flush();

    expect(event.preventDefault).toHaveBeenCalledOnce();
    expect(f.confirmBusyQuit).not.toHaveBeenCalled();
    expect(f.prepareQuit).toHaveBeenCalledOnce();
    expect(f.stopHost).toHaveBeenCalledExactlyOnceWith(
      "update",
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    );
    expect(f.relaunchIfNeeded).toHaveBeenCalledOnce();
    expect(f.exitApp).toHaveBeenCalledOnce();
  });

  it("prevents a second before-quit from cutting off an in-flight shutdown", async () => {
    let finishStop!: () => void;
    const f = setup({
      busy: false,
      stopHost: () =>
        new Promise<void>((resolve) => {
          finishStop = resolve;
        }),
    });
    const first = { preventDefault: vi.fn() };
    const second = { preventDefault: vi.fn() };

    f.guard.handleBeforeQuit(first);
    f.guard.handleBeforeQuit(second);

    expect(first.preventDefault).toHaveBeenCalledOnce();
    expect(second.preventDefault).toHaveBeenCalledOnce();
    expect(f.stopHost).toHaveBeenCalledOnce();
    expect(f.exitApp).not.toHaveBeenCalled();

    finishStop();
    await flush();
    expect(f.exitApp).toHaveBeenCalledOnce();
  });

  it("handles a rejected confirmation dialog without crashing and allows retrying quit", async () => {
    let failOnce = true;
    const f = setup({
      busy: true,
      confirm: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("dialog closed unexpectedly");
        }
        return true;
      },
    });
    const first = { preventDefault: vi.fn() };
    f.guard.handleBeforeQuit(first);
    await flush();

    expect(first.preventDefault).toHaveBeenCalledOnce();
    expect(f.stopHost).not.toHaveBeenCalled();
    expect(f.exitApp).not.toHaveBeenCalled();

    const second = { preventDefault: vi.fn() };
    f.guard.handleBeforeQuit(second);
    await flush();
    expect(f.confirmBusyQuit).toHaveBeenCalledTimes(2);
    expect(f.stopHost).toHaveBeenCalledExactlyOnceWith(
      "quit",
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    );
    expect(f.exitApp).toHaveBeenCalledOnce();
  });

  it("keeps blocking non-automatic before-quit while confirmation is open even if tasks finish", async () => {
    let resolveConfirm!: (value: boolean) => void;
    const f = setup({
      busy: true,
      confirm: () =>
        new Promise<boolean>((resolve) => {
          resolveConfirm = resolve;
        }),
    });
    f.guard.handleBeforeQuit({ preventDefault: vi.fn() });
    // Tasks finish while the user is still reading the prompt.
    f.state.busy = false;
    const second = { preventDefault: vi.fn() };
    f.guard.handleBeforeQuit(second);

    expect(second.preventDefault).toHaveBeenCalledOnce();
    expect(f.stopHost).not.toHaveBeenCalled();

    resolveConfirm(false);
    await flush();
    expect(f.stopTasksBeforeQuit).not.toHaveBeenCalled();
    expect(f.stopHost).not.toHaveBeenCalled();
    expect(f.exitApp).not.toHaveBeenCalled();
  });

  it("stops tasks before stopping the host when busy quit is confirmed from Cmd+Q or Tray", async () => {
    const order: string[] = [];
    const f = setup({
      busy: true,
      confirm: async () => true,
      stopTasksBeforeQuit: async () => {
        order.push("stop-tasks");
      },
      stopHost: async (reason) => {
        order.push(`stop-host:${reason}`);
      },
    });

    f.guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await flush();

    expect(order).toEqual(["stop-tasks", "stop-host:quit"]);
    expect(f.exitApp).toHaveBeenCalledOnce();

    const trayOrder: string[] = [];
    const trayFixture = setup({
      busy: true,
      confirm: async () => true,
      stopTasksBeforeQuit: async () => {
        trayOrder.push("stop-tasks");
      },
      stopHost: async (reason) => {
        trayOrder.push(`stop-host:${reason}`);
      },
    });

    await trayFixture.guard.requestQuit();
    await flush();

    expect(trayOrder).toEqual(["stop-tasks", "stop-host:quit"]);
    expect(trayFixture.exitApp).toHaveBeenCalledOnce();
  });

  it("skips stopTasksBeforeQuit for idle quits and automatic updater exits", async () => {
    const idle = setup({ busy: false });
    idle.guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await flush();
    expect(idle.stopTasksBeforeQuit).not.toHaveBeenCalled();
    expect(idle.stopHost).toHaveBeenCalledExactlyOnceWith(
      "quit",
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    );

    const auto = setup({ busy: true, automatic: true });
    auto.guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await flush();
    expect(auto.stopTasksBeforeQuit).not.toHaveBeenCalled();
    expect(auto.stopHost).toHaveBeenCalledExactlyOnceWith(
      "update",
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    );
  });

  it("still stops the host and exits if stopTasksBeforeQuit rejects", async () => {
    const f = setup({
      busy: true,
      confirm: async () => true,
      stopTasksBeforeQuit: async () => {
        throw new Error("teamhub unreachable");
      },
    });

    await f.guard.requestQuit();
    await flush();

    expect(f.stopTasksBeforeQuit).toHaveBeenCalledOnce();
    expect(f.stopHost).toHaveBeenCalledExactlyOnceWith(
      "quit",
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    );
    expect(f.relaunchIfNeeded).toHaveBeenCalledOnce();
    expect(f.exitApp).toHaveBeenCalledOnce();
  });

  it("still calls relaunchIfNeeded and exitApp without unhandled rejection if stopHost rejects", async () => {
    const onShutdownError = vi.fn();
    const exitApp = vi.fn();
    const relaunchIfNeeded = vi.fn(async () => {
      throw new Error("relaunch failed");
    });
    const guard = createQuitGuard({
      isBusy: () => false,
      isAutomaticQuit: () => false,
      confirmBusyQuit: async () => true,
      prepareQuit: vi.fn(),
      stopHost: async () => {
        throw new Error("host stop failed");
      },
      requestAppQuit: vi.fn(),
      relaunchIfNeeded,
      exitApp,
      onShutdownError,
    });

    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await flush();

    expect(relaunchIfNeeded).toHaveBeenCalledOnce();
    expect(exitApp).toHaveBeenCalledOnce();
    expect(onShutdownError).toHaveBeenCalledTimes(2);
    expect(onShutdownError.mock.calls[0]?.[0]).toBe("stop_host");
    expect(onShutdownError.mock.calls[1]?.[0]).toBe("relaunch");
  });

  it("exits once shutdownTimeoutMs elapses when stopHost hangs", async () => {
    vi.useFakeTimers();
    try {
      const onShutdownError = vi.fn();
      const exitApp = vi.fn();
      const guard = createQuitGuard({
        isBusy: () => false,
        isAutomaticQuit: () => false,
        confirmBusyQuit: async () => true,
        prepareQuit: vi.fn(),
        stopHost: () => new Promise<void>(() => {}),
        requestAppQuit: vi.fn(),
        relaunchIfNeeded: vi.fn(),
        exitApp,
        shutdownTimeoutMs: 250,
        onShutdownError,
      });

      guard.handleBeforeQuit({ preventDefault: vi.fn() });
      expect(exitApp).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(250);
      expect(exitApp).toHaveBeenCalledOnce();
      expect(onShutdownError).toHaveBeenCalledWith(
        "timeout",
        expect.any(Error),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("honors prepareQuit stopReason when an automatic CLI --quit requests full teardown", async () => {
    const stopHost = vi.fn(async (_reason: "quit" | "update") => {});
    const exitApp = vi.fn();
    const guard = createQuitGuard({
      isBusy: () => true,
      isAutomaticQuit: () => true,
      confirmBusyQuit: vi.fn(async () => false),
      prepareQuit: () => "quit",
      stopHost,
      requestAppQuit: vi.fn(),
      relaunchIfNeeded: vi.fn(),
      exitApp,
    });

    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await flush();

    expect(stopHost).toHaveBeenCalledExactlyOnceWith(
      "quit",
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    );
    expect(exitApp).toHaveBeenCalledOnce();
  });

  it("binds DEFAULT_SHUTDOWN_TIMEOUT_MS explicitly to the sum of stage budgets and reserves >= 15s for local services", () => {
    expect(DEFAULT_SHUTDOWN_TIMEOUT_MS).toBe(
      totalQuitShutdownBudgetMs(DEFAULT_QUIT_SHUTDOWN_BUDGETS),
    );
    expect(
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.localServicesMs,
    ).toBeGreaterThanOrEqual(15_000);
    expect(DEFAULT_QUIT_SHUTDOWN_BUDGETS.preHostMs).toBeLessThanOrEqual(8_000);

    let now = 1_000;
    const budget = createQuitDeadlineBudget({ now: () => now });
    expect(budget.totalTimeoutMs).toBe(DEFAULT_SHUTDOWN_TIMEOUT_MS);
    expect(
      budget.allocate(
        DEFAULT_QUIT_SHUTDOWN_BUDGETS.preHostMs,
        DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs +
          DEFAULT_QUIT_SHUTDOWN_BUDGETS.localServicesMs +
          DEFAULT_QUIT_SHUTDOWN_BUDGETS.relaunchMs +
          DEFAULT_QUIT_SHUTDOWN_BUDGETS.safetyMarginMs,
      ),
    ).toBe(DEFAULT_QUIT_SHUTDOWN_BUDGETS.preHostMs);
    now +=
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.preHostMs +
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs;
    expect(
      budget.allocate(
        DEFAULT_QUIT_SHUTDOWN_BUDGETS.localServicesMs,
        DEFAULT_QUIT_SHUTDOWN_BUDGETS.relaunchMs +
          DEFAULT_QUIT_SHUTDOWN_BUDGETS.safetyMarginMs,
      ),
    ).toBe(DEFAULT_QUIT_SHUTDOWN_BUDGETS.localServicesMs);
  });

  it("caps slow prepareShutdown (12s) + slow stopLocalModels (15s) in parallel on busy quit, stops local models before Daemon termination, and guarantees stopLocalServices completes", async () => {
    vi.useFakeTimers();
    try {
      const timeline: Array<{ event: string; at: number }> = [];
      const errors: Array<{ stage: QuitShutdownStage; error: unknown }> = [];
      const startedAt = Date.now();
      const record = (event: string): void => {
        timeline.push({ event, at: Date.now() - startedAt });
      };

      let daemonTerminated = false;
      let daemonArmedStopTasks = false;
      let stopLocalModelsSawLiveDaemon = false;
      let localServicesFinished = false;
      let localServicesBudgetSeen: number | undefined;
      const exitApp = vi.fn(() => record("exit_app"));

      const guard = createQuitGuard({
        isBusy: () => true,
        isAutomaticQuit: () => false,
        confirmBusyQuit: async () => true,
        prepareQuit: () => "quit",
        stopTasksBeforeQuit: async () => {
          record("stop_tasks:start");
          // Busy quit arms the live Daemon without terminating it yet.
          daemonArmedStopTasks = true;
          await new Promise<void>((resolve) => setTimeout(resolve, 2_500));
          record("stop_tasks:end");
        },
        prepareShutdown: async () => {
          record("prepare_shutdown:start");
          await new Promise<void>((resolve) => setTimeout(resolve, 12_000));
          record("prepare_shutdown:end");
        },
        stopLocalModels: async () => {
          record("stop_local_models:start");
          stopLocalModelsSawLiveDaemon = !daemonTerminated;
          await new Promise<void>((resolve) => setTimeout(resolve, 15_000));
          record("stop_local_models:end");
        },
        stopHost: async (reason, budgetMs) => {
          record(`stop_host:start:${reason}:${String(budgetMs)}`);
          await new Promise<void>((resolve) => setTimeout(resolve, 4_000));
          daemonTerminated = true;
          record("daemon:terminated");
        },
        stopLocalServices: async (budgetMs) => {
          localServicesBudgetSeen = budgetMs;
          record(`stop_local_services:start:${String(budgetMs)}`);
          await new Promise<void>((resolve) => setTimeout(resolve, 18_000));
          localServicesFinished = true;
          record("stop_local_services:end");
        },
        requestAppQuit: () => {
          guard.handleBeforeQuit({ preventDefault: vi.fn() });
        },
        relaunchIfNeeded: vi.fn(),
        exitApp,
        onShutdownError: (stage, error) => {
          errors.push({ stage, error });
        },
      });

      await guard.requestQuit();

      // At t = 0, all three pre-host steps kicked off concurrently while the
      // Daemon was armed for stop-tasks and STILL alive for stopLocalModels.
      expect(daemonArmedStopTasks).toBe(true);
      expect(stopLocalModelsSawLiveDaemon).toBe(true);
      expect(daemonTerminated).toBe(false);
      expect(timeline.map((e) => e.event)).toEqual([
        "stop_tasks:start",
        "prepare_shutdown:start",
        "stop_local_models:start",
      ]);

      // Advance through the 8 s pre-host cap: stop_tasks finished at 2.5 s;
      // 12 s prepareShutdown and 15 s stopLocalModels are both cut off at 8 s
      // so stopHost begins at t = 8 s (well before 12 s + 15 s = 27 s).
      await vi.advanceTimersByTimeAsync(
        DEFAULT_QUIT_SHUTDOWN_BUDGETS.preHostMs,
      );
      expect(
        timeline.some(
          (e) =>
            e.event.startsWith("stop_host:start:quit:") &&
            e.at === DEFAULT_QUIT_SHUTDOWN_BUDGETS.preHostMs,
        ),
      ).toBe(true);
      expect(daemonTerminated).toBe(false);

      // Advance 4 s for host.stop() to terminate the Daemon.
      await vi.advanceTimersByTimeAsync(4_000);
      expect(daemonTerminated).toBe(true);
      expect(localServicesBudgetSeen).toBe(
        DEFAULT_QUIT_SHUTDOWN_BUDGETS.localServicesMs,
      );
      expect(localServicesFinished).toBe(false);
      expect(exitApp).not.toHaveBeenCalled();

      // Advance 18 s for stopLocalServices to finish completely (total t = 30 s,
      // well inside DEFAULT_SHUTDOWN_TIMEOUT_MS = 41 s).
      await vi.advanceTimersByTimeAsync(18_000);
      expect(localServicesFinished).toBe(true);
      expect(exitApp).toHaveBeenCalledOnce();

      // No global watchdog timeout fired; only the slow pre-host stages timed out.
      expect(errors.map((e) => e.stage).sort()).toEqual([
        "prepare_shutdown",
        "stop_local_models",
      ]);

      // Ordering invariant: stopLocalModels started strictly before Daemon termination,
      // and stopLocalServices ran strictly after Daemon termination.
      const modelIdx = timeline.findIndex(
        (e) => e.event === "stop_local_models:start",
      );
      const daemonIdx = timeline.findIndex(
        (e) => e.event === "daemon:terminated",
      );
      const servicesIdx = timeline.findIndex((e) =>
        e.event.startsWith("stop_local_services:start:"),
      );
      expect(modelIdx).toBeGreaterThanOrEqual(0);
      expect(daemonIdx).toBeGreaterThan(modelIdx);
      expect(servicesIdx).toBeGreaterThan(daemonIdx);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still runs stopLocalServices with its full reserved budget when stopHost hangs", async () => {
    vi.useFakeTimers();
    try {
      const stages: QuitShutdownStage[] = [];
      let localServicesCompleted = false;
      let localServicesBudget: number | undefined;
      const exitApp = vi.fn();

      const guard = createQuitGuard({
        isBusy: () => false,
        isAutomaticQuit: () => false,
        confirmBusyQuit: async () => true,
        prepareQuit: () => "quit",
        prepareShutdown: () => new Promise<void>(() => {}),
        stopLocalModels: () => new Promise<void>(() => {}),
        stopHost: () => new Promise<void>(() => {}),
        stopLocalServices: async (budgetMs) => {
          localServicesBudget = budgetMs;
          await new Promise<void>((resolve) => setTimeout(resolve, 19_000));
          localServicesCompleted = true;
        },
        requestAppQuit: vi.fn(),
        relaunchIfNeeded: vi.fn(),
        exitApp,
        onShutdownError: (stage) => {
          stages.push(stage);
        },
      });

      guard.handleBeforeQuit({ preventDefault: vi.fn() });

      // Pre-host caps at 8 s, host stop caps at 8 s (t = 16 s total).
      await vi.advanceTimersByTimeAsync(
        DEFAULT_QUIT_SHUTDOWN_BUDGETS.preHostMs +
          DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
      );
      expect(localServicesBudget).toBe(
        DEFAULT_QUIT_SHUTDOWN_BUDGETS.localServicesMs,
      );
      expect(localServicesCompleted).toBe(false);
      expect(exitApp).not.toHaveBeenCalled();

      // Local services completes in 19 s (t = 35 s < 41 s watchdog).
      await vi.advanceTimersByTimeAsync(19_000);
      expect(localServicesCompleted).toBe(true);
      expect(exitApp).toHaveBeenCalledOnce();
      expect(stages).not.toContain("timeout");
      expect(stages).toContain("stop_host");
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips stopLocalModels and stopLocalServices on update exits while still running prepareShutdown and stopHost", async () => {
    const prepareShutdown = vi.fn(async () => {});
    const stopLocalModels = vi.fn(async () => {});
    const stopHost = vi.fn(async () => {});
    const stopLocalServices = vi.fn(async () => {});
    const exitApp = vi.fn();

    const guard = createQuitGuard({
      isBusy: () => true,
      isAutomaticQuit: () => true,
      confirmBusyQuit: vi.fn(async () => false),
      prepareQuit: () => "update",
      prepareShutdown,
      stopLocalModels,
      stopHost,
      stopLocalServices,
      requestAppQuit: vi.fn(),
      relaunchIfNeeded: vi.fn(),
      exitApp,
    });

    guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await flush();

    expect(prepareShutdown).toHaveBeenCalledOnce();
    expect(stopLocalModels).not.toHaveBeenCalled();
    expect(stopHost).toHaveBeenCalledExactlyOnceWith(
      "update",
      DEFAULT_QUIT_SHUTDOWN_BUDGETS.hostStopMs,
    );
    expect(stopLocalServices).not.toHaveBeenCalled();
    expect(exitApp).toHaveBeenCalledOnce();
  });

  it("calls detachDaemonForUpdate before stopHost on update exits and skips it on explicit quit", async () => {
    const updateOrder: string[] = [];
    const detachOnUpdate = vi.fn(async () => {
      updateOrder.push("detach_daemon");
    });
    const stopTasks = vi.fn(async () => {
      updateOrder.push("stop_tasks");
    });
    const stopLocalModels = vi.fn(async () => {
      updateOrder.push("stop_local_models");
    });
    const stopHost = vi.fn(async (reason: "quit" | "update") => {
      updateOrder.push(`stop_host:${reason}`);
    });
    const exitUpdate = vi.fn();

    const updateGuard = createQuitGuard({
      isBusy: () => true,
      isAutomaticQuit: () => true,
      confirmBusyQuit: vi.fn(async () => false),
      prepareQuit: () => "update",
      detachDaemonForUpdate: detachOnUpdate,
      stopTasksBeforeQuit: stopTasks,
      stopLocalModels,
      stopHost,
      requestAppQuit: vi.fn(),
      relaunchIfNeeded: vi.fn(),
      exitApp: exitUpdate,
    });

    updateGuard.handleBeforeQuit({ preventDefault: vi.fn() });
    await flush();

    expect(detachOnUpdate).toHaveBeenCalledOnce();
    expect(stopTasks).not.toHaveBeenCalled();
    expect(stopLocalModels).not.toHaveBeenCalled();
    expect(updateOrder).toEqual(["detach_daemon", "stop_host:update"]);
    expect(exitUpdate).toHaveBeenCalledOnce();

    // Explicit busy quit ("Quit and Stop Tasks") must NOT detach the daemon.
    const quitOrder: string[] = [];
    const detachOnQuit = vi.fn(async () => {
      quitOrder.push("detach_daemon");
    });
    const quitGuard = createQuitGuard({
      isBusy: () => true,
      isAutomaticQuit: () => false,
      confirmBusyQuit: async () => true,
      prepareQuit: () => "quit",
      detachDaemonForUpdate: detachOnQuit,
      stopTasksBeforeQuit: async () => {
        quitOrder.push("stop_tasks");
      },
      stopLocalModels: async () => {
        quitOrder.push("stop_local_models");
      },
      stopHost: async (reason) => {
        quitOrder.push(`stop_host:${reason}`);
      },
      requestAppQuit: () => {
        quitGuard.handleBeforeQuit({ preventDefault: vi.fn() });
      },
      relaunchIfNeeded: vi.fn(),
      exitApp: vi.fn(),
    });

    await quitGuard.requestQuit();
    await flush();

    expect(detachOnQuit).not.toHaveBeenCalled();
    expect(quitOrder).toEqual([
      "stop_tasks",
      "stop_local_models",
      "stop_host:quit",
    ]);
  });

  it("runs reportShutdownCause before stopHost on manual quit and leaves L1 detachDaemonForUpdate untouched", async () => {
    const manualOrder: string[] = [];
    const exitManual = vi.fn();
    const manualGuard = createQuitGuard({
      isBusy: () => false,
      isAutomaticQuit: () => false,
      confirmBusyQuit: async () => true,
      prepareQuit: () => "quit",
      reportShutdownCause: async (ctx) => {
        manualOrder.push(`cause:${ctx.stopReason}`);
      },
      stopHost: async (reason) => {
        manualOrder.push(`stop_host:${reason}`);
      },
      requestAppQuit: vi.fn(),
      relaunchIfNeeded: vi.fn(),
      exitApp: exitManual,
    });

    manualGuard.handleBeforeQuit({ preventDefault: vi.fn() });
    await flush();

    expect(manualOrder).toEqual(["cause:quit", "stop_host:quit"]);
    expect(exitManual).toHaveBeenCalledOnce();

    // L1 update path: detachDaemonForUpdate still runs before stopHost even if
    // reportShutdownCause is wired and throws/no-ops.
    const l1Order: string[] = [];
    const onShutdownError = vi.fn();
    const exitL1 = vi.fn();
    const l1Guard = createQuitGuard({
      isBusy: () => true,
      isAutomaticQuit: () => true,
      confirmBusyQuit: async () => false,
      prepareQuit: () => "update",
      reportShutdownCause: async (ctx) => {
        l1Order.push(`cause:${ctx.stopReason}`);
      },
      detachDaemonForUpdate: async () => {
        l1Order.push("detach_daemon");
      },
      stopHost: async (reason) => {
        l1Order.push(`stop_host:${reason}`);
      },
      requestAppQuit: vi.fn(),
      relaunchIfNeeded: vi.fn(),
      exitApp: exitL1,
      onShutdownError,
    });

    l1Guard.handleBeforeQuit({ preventDefault: vi.fn() });
    await flush();

    expect(l1Order).toEqual([
      "cause:update",
      "detach_daemon",
      "stop_host:update",
    ]);
    expect(onShutdownError).not.toHaveBeenCalled();
    expect(exitL1).toHaveBeenCalledOnce();
  });
});
