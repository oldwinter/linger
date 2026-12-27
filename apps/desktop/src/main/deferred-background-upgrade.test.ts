import { afterEach, describe, expect, it, vi } from "vitest";

import { DeferredBackgroundUpgradeCoordinator } from "./deferred-background-upgrade.js";
import { EventBus, type Module, type ModuleContext } from "./modules.js";

function createHarness(options: {
  readonly running?: number;
  readonly modelInvokes?: number;
  readonly pendingRotation?: boolean;
  readonly idleDebounceMs?: number;
  readonly drainSettleMs?: number;
  readonly isVoiceIdle?: () => boolean;
  readonly onDrainConfirmed?: (reason: string) => Promise<{
    readonly confirmed: boolean;
    readonly draining: boolean;
    readonly activeOperations: number;
    readonly activeModelInvokes: number;
  }>;
  readonly onBackend?: () => Promise<void>;
  readonly onRotate?: () => Promise<void>;
  readonly onSeed?: (target?: string) => Promise<void>;
  readonly onCompleted?: (info: {
    readonly targetVersion?: string;
    readonly components: readonly ("backend" | "daemon" | "seed")[];
  }) => Promise<void> | void;
}) {
  let running = options.running ?? 0;
  let modelInvokes = options.modelInvokes ?? 0;
  let pendingRotation = options.pendingRotation ?? false;
  const drainEvents: string[] = [];
  const interrupted: string[] = [];
  const bus = new EventBus();

  const fakeDaemon = {
    name: "ComputerDaemon",
    dependsOn: [],
    start: async () => {},
    stop: async () => {},
    running: () => running,
    modelInvokes: () => modelInvokes,
    pendingBinaryRotation: () => pendingRotation,
    attachedAppVersion: () => "0.16.20",
    expectedAppVersion: () => "0.16.21",
    enterUpdateDrain: (reason: string) => {
      drainEvents.push(`enter:${reason}`);
    },
    ...(options.onDrainConfirmed
      ? {
          enterUpdateDrainConfirmed: async (reason: string) => {
            drainEvents.push(`enter_confirmed:${reason}`);
            return options.onDrainConfirmed!(reason);
          },
        }
      : {}),
    exitUpdateDrain: () => {
      drainEvents.push("exit");
    },
    interruptActiveForUpdate: async (reason: string) => {
      interrupted.push(reason);
      running = 0;
      modelInvokes = 0;
      bus.emit("runtime.activity", 0);
      bus.emit("runtime.model_activity", 0);
    },
  };

  const modules = new Map<string, Module>([["ComputerDaemon", fakeDaemon]]);

  const ctx: ModuleContext = {
    config: {
      get: () => ({}),
      update: () => ({}),
    } as unknown as ModuleContext["config"],
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
      flushSync: vi.fn(),
    } as unknown as ModuleContext["log"],
    bus,
    get: <T extends Module>(name: string) => modules.get(name) as T,
  };

  const coordinator = new DeferredBackgroundUpgradeCoordinator({
    idleDebounceMs: options.idleDebounceMs ?? 40,
    drainSettleMs: options.drainSettleMs ?? 10,
    isVoiceIdle: options.isVoiceIdle,
    applyDeferredBackendUpgrade: options.onBackend,
    rotateDaemonBinary: async () => {
      await options.onRotate?.();
      pendingRotation = false;
    },
    commitDeferredSeed: options.onSeed,
    onSwitchCompleted: options.onCompleted,
  });

  return {
    bus,
    ctx,
    coordinator,
    drainEvents,
    interrupted,
    setWork(nextRunning: number, nextModelInvokes: number) {
      running = nextRunning;
      modelInvokes = nextModelInvokes;
      bus.emit("runtime.activity", running);
      bus.emit("runtime.model_activity", modelInvokes);
    },
  };
}

describe("DeferredBackgroundUpgradeCoordinator", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("waits in natural_idle without arming drain, resets debounce on new tasks, and atomically switches once idle", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const harness = createHarness({
      running: 1,
      modelInvokes: 1,
      pendingRotation: true,
      idleDebounceMs: 60,
      onBackend: async () => {
        order.push("backend");
      },
      onRotate: async () => {
        order.push("daemon");
      },
      onSeed: async (v) => {
        order.push(`seed:${v}`);
      },
      onCompleted: ({ targetVersion, components }) => {
        order.push(`done:${targetVersion}:${components.join(",")}`);
      },
    });

    await harness.coordinator.start(harness.ctx);
    harness.coordinator.registerPending({
      component: "backend",
      runningVersion: "0.16.20",
      targetVersion: "0.16.21",
    });
    harness.coordinator.registerPending({
      component: "seed",
      runningVersion: "0.16.20",
      targetVersion: "0.16.21",
    });

    expect(harness.coordinator.state()).toMatchObject({
      phase: "pending",
      mode: "natural_idle",
      runningVersion: "0.16.20",
      targetVersion: "0.16.21",
      activeOperations: 1,
      activeModelInvokes: 1,
      pendingComponents: ["backend", "daemon", "seed"],
    });
    // Natural-idle mode must NEVER proactively block new tasks with drain_enter.
    expect(harness.drainEvents).toEqual([]);

    // Dropping running to 0 while modelInvokes is still 1 must NOT switch.
    harness.setWork(0, 1);
    await vi.advanceTimersByTimeAsync(90);
    expect(order).toEqual([]);
    expect(harness.coordinator.state().phase).toBe("pending");

    // Reaching 0/0 starts debounce; a new task arriving mid-debounce resets it cleanly.
    harness.setWork(0, 0);
    expect(harness.coordinator.state().debounceEndsAt).toBeDefined();
    await vi.advanceTimersByTimeAsync(20);
    harness.setWork(1, 0);
    expect(harness.coordinator.state().debounceEndsAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(80);
    expect(order).toEqual([]);

    // Finally drop to 0/0 and allow debounce to complete -> atomic ordered switch.
    harness.setWork(0, 0);
    await vi.advanceTimersByTimeAsync(60);
    expect(harness.coordinator.state().phase).toBe("idle");
    expect(order).toEqual([
      "backend",
      "daemon",
      "seed:0.16.21",
      "done:0.16.21:backend,daemon,seed",
    ]);
    expect(harness.drainEvents).toEqual(["enter:update_install", "exit"]);
    await harness.coordinator.stop();
  });

  it("supports manual drainAndSwitch, cancelDrain, and confirmed forceSwitchNow", async () => {
    const order: string[] = [];
    const harness = createHarness({
      running: 2,
      modelInvokes: 0,
      idleDebounceMs: 5_000,
      drainSettleMs: 10,
      onBackend: async () => {
        order.push("backend");
      },
      onRotate: async () => {
        order.push("daemon");
      },
    });

    await harness.coordinator.start(harness.ctx);
    harness.coordinator.registerPending({
      component: "backend",
      targetVersion: "0.16.22",
    });
    harness.coordinator.registerPending({
      component: "daemon",
      targetVersion: "0.16.22",
    });

    harness.coordinator.requestDrainAndSwitch();
    expect(harness.coordinator.state().mode).toBe("draining");
    expect(harness.drainEvents).toEqual(["enter:update_install"]);

    harness.coordinator.cancelDrain();
    expect(harness.coordinator.state().mode).toBe("natural_idle");
    expect(harness.drainEvents).toEqual(["enter:update_install", "exit"]);

    const ok = await harness.coordinator.forceSwitchNow();
    expect(ok).toBe(true);
    expect(harness.interrupted).toEqual(["update_install"]);
    expect(order).toEqual(["backend", "daemon"]);
    expect(harness.coordinator.state().phase).toBe("idle");
    await harness.coordinator.stop();
  });

  it("records failed phase, releases drain fence, and recovers on retry", async () => {
    vi.useFakeTimers();
    let failOnce = true;
    const harness = createHarness({
      running: 0,
      modelInvokes: 0,
      idleDebounceMs: 20,
      drainSettleMs: 5,
      onBackend: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("temporary local-server error");
        }
      },
    });

    await harness.coordinator.start(harness.ctx);
    harness.coordinator.registerPending({
      component: "backend",
      targetVersion: "0.16.23",
    });

    await vi.advanceTimersByTimeAsync(20);
    expect(harness.coordinator.state().phase).toBe("failed");
    expect(harness.coordinator.state().error).toContain(
      "temporary local-server error",
    );
    expect(harness.drainEvents).toEqual(["enter:update_install", "exit"]);

    // Retrying via manual drain switches cleanly once healthy.
    harness.coordinator.requestDrainAndSwitch();
    await vi.advanceTimersByTimeAsync(5);
    expect(harness.coordinator.state().phase).toBe("idle");
    await harness.coordinator.stop();
  });

  it("aborts natural-idle switch and releases drain when drain_ack reports a racing operation or modelInvoke (P1-1)", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let ackResult = {
      confirmed: true,
      draining: true,
      activeOperations: 1,
      activeModelInvokes: 0,
    };
    const harness = createHarness({
      running: 0,
      modelInvokes: 0,
      idleDebounceMs: 25,
      drainSettleMs: 5,
      onDrainConfirmed: async () => ackResult,
      onBackend: async () => {
        order.push("backend");
      },
      onRotate: async () => {
        order.push("daemon");
      },
      onSeed: async () => {
        order.push("seed");
      },
    });

    await harness.coordinator.start(harness.ctx);
    harness.coordinator.registerPending({
      component: "backend",
      targetVersion: "0.16.24",
    });
    harness.coordinator.registerPending({
      component: "seed",
      targetVersion: "0.16.24",
    });

    // Cached running() is 0, but daemon drain_ack reports 1 racing operation -> must abort & exit drain!
    await vi.advanceTimersByTimeAsync(25);
    expect(harness.drainEvents).toEqual([
      "enter_confirmed:update_install",
      "exit",
    ]);
    expect(order).toEqual([]);
    expect(harness.coordinator.state().phase).toBe("pending");

    // Same when drain_ack reports a racing modelInvoke!
    ackResult = {
      confirmed: true,
      draining: true,
      activeOperations: 0,
      activeModelInvokes: 1,
    };
    await vi.advanceTimersByTimeAsync(25);
    expect(harness.drainEvents).toEqual([
      "enter_confirmed:update_install",
      "exit",
      "enter_confirmed:update_install",
      "exit",
    ]);
    expect(order).toEqual([]);
    expect(harness.coordinator.state().phase).toBe("pending");

    // Once transient busy work clears (without needing a new runtime.activity event),
    // the coordinator automatically retries after debounce and completes cleanly!
    ackResult = {
      confirmed: true,
      draining: true,
      activeOperations: 0,
      activeModelInvokes: 0,
    };
    await vi.advanceTimersByTimeAsync(25);
    expect(harness.coordinator.state().phase).toBe("idle");
    expect(order).toEqual(["backend", "seed"]);
    await harness.coordinator.stop();
  });

  it("defers scheduling and emits state on start() when pending seed is registered before start() (P2-2)", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const emitted: Array<{ phase: string; activeOperations: number }> = [];
    const harness = createHarness({
      running: 1,
      modelInvokes: 0,
      idleDebounceMs: 25,
      drainSettleMs: 5,
      onSeed: async () => {
        order.push("seed");
      },
    });
    harness.bus.on("deferred-upgrade.changed", () => {
      const st = harness.coordinator.state();
      emitted.push({ phase: st.phase, activeOperations: st.activeOperations });
    });

    // Simulate BundleStore.start() registering seed BEFORE DeferredBackgroundUpgrade.start().
    harness.coordinator.registerPending({
      component: "seed",
      runningVersion: "0.16.20",
      targetVersion: "0.16.21",
    });
    expect(harness.coordinator.state().debounceEndsAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(50);
    expect(order).toEqual([]);

    // Once coordinator starts, it observes running=1 and emits state without starting countdown.
    await harness.coordinator.start(harness.ctx);
    expect(emitted).toContainEqual({ phase: "pending", activeOperations: 1 });
    expect(harness.coordinator.state().debounceEndsAt).toBeUndefined();
    await vi.advanceTimersByTimeAsync(50);
    expect(order).toEqual([]);

    // Going idle starts countdown and commits cleanly.
    harness.setWork(0, 0);
    await vi.advanceTimersByTimeAsync(25);
    expect(harness.coordinator.state().phase).toBe("idle");
    expect(order).toEqual(["seed"]);
    await harness.coordinator.stop();
  });

  it("completes forceSwitchNow() when clicked during an in-flight non-force drain_ack RTT (Round-2 Polish #4)", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let resolveDrainAck!: (ack: {
      confirmed: boolean;
      draining: boolean;
      activeOperations: number;
      activeModelInvokes: number;
    }) => void;
    const harness = createHarness({
      running: 0,
      modelInvokes: 0,
      idleDebounceMs: 10,
      drainSettleMs: 5,
      onDrainConfirmed: () =>
        new Promise((resolve) => {
          resolveDrainAck = resolve;
        }),
      onBackend: async () => {
        order.push("backend");
      },
      onSeed: async () => {
        order.push("seed");
      },
    });
    await harness.coordinator.start(harness.ctx);
    harness.coordinator.registerPending({
      component: "backend",
      runningVersion: "0.17.0",
      targetVersion: "0.17.1",
    });
    harness.coordinator.registerPending({
      component: "seed",
      runningVersion: "0.17.0",
      targetVersion: "0.17.1",
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(resolveDrainAck).toBeDefined();
    // User clicks "Interrupt & Switch Now" while drain_ack is still in flight.
    harness.setWork(1, 0);
    const forcePromise = harness.coordinator.forceSwitchNow();
    // In-flight drain_ack resolves reporting busy work.
    resolveDrainAck({
      confirmed: true,
      draining: true,
      activeOperations: 1,
      activeModelInvokes: 0,
    });

    expect(await forcePromise).toBe(true);
    expect(harness.interrupted).toEqual(["update_install"]);
    expect(order).toEqual(["backend", "seed"]);
    expect(harness.coordinator.state().phase).toBe("idle");
    await harness.coordinator.stop();
  });

  it("aborts cutover and releases drain fence if cancelDrain() fires during an in-flight drain_ack RTT (Round-2 Polish #4)", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let resolveDrainAck!: (ack: {
      confirmed: boolean;
      draining: boolean;
      activeOperations: number;
      activeModelInvokes: number;
    }) => void;
    const harness = createHarness({
      running: 0,
      modelInvokes: 0,
      idleDebounceMs: 60_000,
      drainSettleMs: 5,
      onDrainConfirmed: () =>
        new Promise((resolve) => {
          resolveDrainAck = resolve;
        }),
      onBackend: async () => {
        order.push("backend");
      },
    });
    await harness.coordinator.start(harness.ctx);
    harness.coordinator.registerPending({
      component: "backend",
      runningVersion: "0.17.0",
      targetVersion: "0.17.1",
    });
    harness.coordinator.requestDrainAndSwitch();
    await vi.advanceTimersByTimeAsync(5);
    expect(resolveDrainAck).toBeDefined();

    // User cancels manual drain while drain_ack is still in flight.
    harness.coordinator.cancelDrain();
    resolveDrainAck({
      confirmed: true,
      draining: true,
      activeOperations: 0,
      activeModelInvokes: 0,
    });

    await vi.advanceTimersByTimeAsync(30);
    expect(order).toEqual([]);
    expect(harness.coordinator.state().phase).toBe("pending");
    expect(harness.coordinator.state().mode).toBe("natural_idle");
    expect(harness.drainEvents.at(-1)).toBe("exit");
    await harness.coordinator.stop();
  });

  it("does not leak force-switch state when forceSwitchNow() joins a succeeding non-force switch before a second deferred upgrade (P1-2)", async () => {
    vi.useFakeTimers();
    const backendVersions: string[] = [];
    let releaseFirstBackend!: () => void;
    let firstBackendEntered!: () => void;
    const firstBackendGate = new Promise<void>((resolve) => {
      firstBackendEntered = resolve;
    });
    let callCount = 0;

    const harness = createHarness({
      running: 0,
      modelInvokes: 0,
      idleDebounceMs: 10,
      drainSettleMs: 5,
      onBackend: async () => {
        callCount += 1;
        backendVersions.push(`run-${callCount}`);
        if (callCount === 1) {
          firstBackendEntered();
          await new Promise<void>((resolve) => {
            releaseFirstBackend = resolve;
          });
        }
      },
    });
    await harness.coordinator.start(harness.ctx);
    harness.coordinator.registerPending({
      component: "backend",
      runningVersion: "0.17.0",
      targetVersion: "0.17.1",
    });

    // Wait until the automatic non-force switch enters onBackend.
    await vi.advanceTimersByTimeAsync(10);
    await firstBackendGate;
    // User clicks forceSwitchNow() while the non-force switch is already running.
    const forcePromise = harness.coordinator.forceSwitchNow();
    // Complete the first switch cleanly.
    releaseFirstBackend();
    expect(await forcePromise).toBe(true);
    expect(harness.coordinator.state().phase).toBe("idle");
    expect(harness.interrupted).toEqual([]);
    expect(harness.drainEvents.at(-1)).toBe("exit");

    // Now register a SECOND deferred upgrade in the same session while busy;
    // it must NOT hold a leaked drain fence or deadlock in drain mode.
    const drainCountBeforeSecond = harness.drainEvents.length;
    harness.setWork(1, 0);
    harness.coordinator.registerPending({
      component: "backend",
      runningVersion: "0.17.1",
      targetVersion: "0.17.2",
    });
    expect(harness.coordinator.state().phase).toBe("pending");
    expect(harness.coordinator.state().mode).toBe("natural_idle");
    expect(harness.drainEvents.length).toBe(drainCountBeforeSecond);

    // Once idle, the second deferred upgrade completes cleanly and releases drain.
    harness.setWork(0, 0);
    await vi.advanceTimersByTimeAsync(10);
    expect(backendVersions).toEqual(["run-1", "run-2"]);
    expect(harness.coordinator.state().phase).toBe("idle");
    expect(harness.drainEvents.at(-1)).toBe("exit");
    await harness.coordinator.stop();
  });

  it("does not emit a spurious drain_exit when cancelDrain() and re-entrant requestDrainAndSwitch() fire during drain_ack RTT (P1-2)", async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    const ackResolvers: Array<
      (ack: {
        confirmed: boolean;
        draining: boolean;
        activeOperations: number;
        activeModelInvokes: number;
      }) => void
    > = [];
    const harness = createHarness({
      running: 0,
      modelInvokes: 0,
      idleDebounceMs: 60_000,
      drainSettleMs: 5,
      onDrainConfirmed: () =>
        new Promise((resolve) => {
          ackResolvers.push(resolve);
        }),
      onBackend: async () => {
        order.push("backend");
      },
    });
    await harness.coordinator.start(harness.ctx);
    harness.coordinator.registerPending({
      component: "backend",
      runningVersion: "0.17.0",
      targetVersion: "0.17.1",
    });

    // Trigger manual drain -> in-flight drain_ack #1.
    harness.coordinator.requestDrainAndSwitch();
    await vi.advanceTimersByTimeAsync(5);
    expect(ackResolvers).toHaveLength(1);

    // User cancels drain and immediately re-clicks drain while drain_ack #1 is
    // still pending. The newly re-armed drain fence MUST NOT be torn down when
    // drain_ack #1 resolves.
    harness.coordinator.cancelDrain();
    const drainEventsAfterCancel = harness.drainEvents.length;
    harness.coordinator.requestDrainAndSwitch();
    expect(harness.drainEvents.slice(drainEventsAfterCancel)).toEqual([
      "enter:update_install",
    ]);

    // Resolve drain_ack #1 (stale generation).
    ackResolvers[0]!({
      confirmed: true,
      draining: true,
      activeOperations: 0,
      activeModelInvokes: 0,
    });

    // No spurious drain_exit was emitted after re-arming drain mode!
    await vi.advanceTimersByTimeAsync(20);
    expect(
      harness.drainEvents.slice(drainEventsAfterCancel).includes("exit"),
    ).toBe(false);

    // Wait for drain_ack #2 to be requested (or if already pending), resolve it,
    // and verify the cutover finishes cleanly and releases drain at the end.
    expect(ackResolvers.length).toBeGreaterThanOrEqual(2);
    ackResolvers[1]!({
      confirmed: true,
      draining: true,
      activeOperations: 0,
      activeModelInvokes: 0,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["backend"]);
    expect(harness.coordinator.state().phase).toBe("idle");
    expect(harness.drainEvents.at(-1)).toBe("exit");
    await harness.coordinator.stop();
  });
});
