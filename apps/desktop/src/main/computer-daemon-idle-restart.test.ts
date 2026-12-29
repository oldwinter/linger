import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CredentialStore } from "./computer-credential.js";
import {
  ComputerDaemonModule,
  type ComputerDaemonOptions,
  type DaemonChild,
  type SpawnDaemonLaunchOptions,
} from "./computer-daemon.js";
import { ConfigStore } from "./config.js";
import { EventBus, type BusEvents, type ModuleContext } from "./modules.js";

const TOKEN = "sr1.test-credential-0123456789abcdefghij";

class FakeDaemonChild implements DaemonChild {
  readonly exits: ((code: number | null, reason?: string) => void)[] = [];
  readonly lines: ((line: string) => void)[] = [];
  readonly written: unknown[] = [];
  stopped = false;
  detached = false;
  mode: "stdio" | "socket" = "stdio";
  detach?: () => Promise<void>;

  constructor(
    readonly configFile: string,
    readonly env: Record<string, string>,
    readonly launchOptions?: SpawnDaemonLaunchOptions,
    socketDetachable = false,
  ) {
    if (socketDetachable) {
      this.mode = "socket";
      this.detach = async () => {
        this.detached = true;
      };
    }
  }

  onExit(listener: (code: number | null, reason?: string) => void): void {
    this.exits.push(listener);
  }

  onLine(listener: (line: string) => void): void {
    this.lines.push(listener);
  }

  write(line: string): void {
    this.written.push(JSON.parse(line));
  }

  stop(): void {
    this.stopped = true;
    for (const listener of this.exits.splice(0)) listener(0);
  }

  kill(): void {
    for (const listener of this.exits.splice(0)) listener(null);
  }

  status(gateway: string, active = 0, modelInvokes = 0): void {
    const line = JSON.stringify({
      type: "status",
      gateway_state: gateway,
      active_operations: active,
      active_model_invokes: modelInvokes,
    });
    for (const listener of this.lines) listener(line);
  }
}

interface UnsubRecord {
  readonly event: keyof BusEvents;
  calls: number;
}

function instrumentBus(
  bus: EventBus,
  onUnsubscribe?: (
    record: UnsubRecord,
    index: number,
    realOff: () => void,
  ) => void,
): {
  readonly records: UnsubRecord[];
  activeCount: (event: keyof BusEvents) => number;
  recordsFor: (event: keyof BusEvents) => UnsubRecord[];
} {
  const records: UnsubRecord[] = [];
  const active = new Map<keyof BusEvents, number>();
  const origOn = bus.on.bind(bus);

  bus.on = <K extends keyof BusEvents>(
    event: K,
    listener: (...args: BusEvents[K]) => void,
  ): (() => void) => {
    const realOff = origOn(event, listener);
    const record: UnsubRecord = { event, calls: 0 };
    const idx = records.push(record) - 1;
    active.set(event, (active.get(event) ?? 0) + 1);
    let activeRemoved = false;
    const removeOnce = (): void => {
      realOff();
      if (!activeRemoved) {
        activeRemoved = true;
        active.set(event, Math.max(0, (active.get(event) ?? 1) - 1));
      }
    };
    return () => {
      record.calls += 1;
      if (onUnsubscribe) {
        onUnsubscribe(record, idx, removeOnce);
      } else {
        removeOnce();
      }
    };
  };

  return {
    records,
    activeCount: (event) => active.get(event) ?? 0,
    recordsFor: (event) => records.filter((r) => r.event === event),
  };
}

describe("ComputerDaemonModule idle-restart unsubscribe lifecycle", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createHarness(options?: {
    readonly socketDetachable?: boolean;
    readonly onUnsubscribe?: (
      record: UnsubRecord,
      index: number,
      realOff: () => void,
    ) => void;
  }) {
    const dir = mkdtempSync(path.join(os.tmpdir(), "daemon-idle-unsub-"));
    tempDirs.push(dir);
    const config = new ConfigStore(path.join(dir, "config.json"));
    config.update({
      computerId: "computer-1",
      tenantId: "tenant-1",
      displayName: "Studio Mac",
      workspaceGrants: [],
    });
    const credentials = new CredentialStore(path.join(dir, "credential.json"));
    credentials.write({
      computerId: "computer-1",
      gatewayUrl: "wss://linger.example/v1/runner-gateway",
      token: TOKEN,
    });
    const bus = new EventBus();
    const tracker = instrumentBus(bus, options?.onUnsubscribe);
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("unused");
      },
    };
    const children: FakeDaemonChild[] = [];
    const spawn = vi.fn<ComputerDaemonOptions["spawn"]>(
      (configFile, env, launchOptions) => {
        const child = new FakeDaemonChild(
          configFile,
          env,
          launchOptions,
          options?.socketDetachable === true,
        );
        children.push(child);
        return child;
      },
    );
    const daemon = new ComputerDaemonModule({
      spawn,
      credentials,
      directory: path.join(dir, "computer"),
      teamhubCliDirectory: "/Applications/Linger.app/teamhub-cli",
      env: { HOME: "/Users/me" },
      detachedSocket: false,
    });
    return { daemon, ctx, bus, config, children, tracker };
  }

  it("does not retain dead idle-restart cancel closures across repeated schedule/cancel/reschedule cycles", async () => {
    const { daemon, ctx, bus, children, tracker } = createHarness();
    await daemon.start(ctx);
    expect(children).toHaveLength(1);
    const moduleStartSubs = tracker.records.length;
    expect(moduleStartSubs).toBe(5);

    // Run 24 cycles covering completed idle restarts, model-invoke waits, and
    // superseded idle restarts.
    for (let cycle = 0; cycle < 24; cycle += 1) {
      const current = children.at(-1)!;
      const expectedNextLength = children.length + 1;

      if (cycle % 3 === 0) {
        // Completed idle restart triggered by grants.changed.
        current.status("connected", 1, 0);
        bus.emit("grants.changed");
        expect(tracker.activeCount("runtime.activity")).toBe(1);

        current.status("connected", 0, 0);
        await vi.waitFor(() =>
          expect(children).toHaveLength(expectedNextLength),
        );
        expect(tracker.activeCount("runtime.activity")).toBe(0);
      } else if (cycle % 3 === 1) {
        // Completed idle restart waiting on model invokes.
        current.status("connected", 0, 1);
        daemon.refreshRuntimeEnvironment({ [`CYCLE_${cycle}`]: "1" });
        expect(tracker.activeCount("runtime.activity")).toBe(1);
        expect(tracker.activeCount("runtime.model_activity")).toBe(1);

        current.status("connected", 0, 0);
        await vi.waitFor(() =>
          expect(children).toHaveLength(expectedNextLength),
        );
        expect(tracker.activeCount("runtime.activity")).toBe(0);
        expect(tracker.activeCount("runtime.model_activity")).toBe(0);
      } else {
        // Idle restart superseded by an immediate computer.changed restart.
        current.status("connected", 1, 0);
        bus.emit("grants.changed");
        expect(tracker.activeCount("runtime.activity")).toBe(1);

        bus.emit("computer.changed", "computer-1");
        expect(tracker.activeCount("runtime.activity")).toBe(0);
        await vi.waitFor(() =>
          expect(children).toHaveLength(expectedNextLength),
        );
      }
    }

    const activitySubs = tracker.recordsFor("runtime.activity");
    const modelSubs = tracker.recordsFor("runtime.model_activity");
    expect(activitySubs).toHaveLength(24);
    expect(modelSubs).toHaveLength(8);
    expect(activitySubs.every((r) => r.calls === 1)).toBe(true);
    expect(modelSubs.every((r) => r.calls === 1)).toBe(true);

    // Teardown drains only the 5 module-level subscriptions; none of the 24
    // completed/superseded idle-restart cancel closures may be retained or
    // re-invoked during stop().
    await daemon.stop("quit");
    expect(activitySubs.every((r) => r.calls === 1)).toBe(true);
    expect(modelSubs.every((r) => r.calls === 1)).toBe(true);
    expect(
      tracker.records.slice(0, moduleStartSubs).every((r) => r.calls === 1),
    ).toBe(true);
    expect(tracker.activeCount("runtime.activity")).toBe(0);
    expect(tracker.activeCount("runtime.model_activity")).toBe(0);
  });

  it("cancels a pending idle restart cleanly across stop, detachForUpdate, stopTasksAndTerminate, and prepareStopTasksOnQuit", async () => {
    // 1. stop("quit") with waitForModelInvokes pending.
    {
      const { daemon, ctx, bus, children, tracker } = createHarness();
      await daemon.start(ctx);
      children[0]!.status("connected", 1, 1);
      daemon.refreshRuntimeEnvironment({ TEST_STOP: "1" });
      expect(tracker.activeCount("runtime.activity")).toBe(1);
      expect(tracker.activeCount("runtime.model_activity")).toBe(1);

      await daemon.stop("quit");
      expect(tracker.activeCount("runtime.activity")).toBe(0);
      expect(tracker.activeCount("runtime.model_activity")).toBe(0);
      expect(tracker.recordsFor("runtime.activity")[0]!.calls).toBe(1);
      expect(tracker.recordsFor("runtime.model_activity")[0]!.calls).toBe(1);

      bus.emit("runtime.activity", 0);
      bus.emit("runtime.model_activity", 0);
      await new Promise((resolve) => setImmediate(resolve));
      expect(children).toHaveLength(1);
    }

    // 2. detachForUpdate() while idle restart is pending.
    {
      const { daemon, ctx, bus, children, tracker } = createHarness({
        socketDetachable: true,
      });
      await daemon.start(ctx);
      children[0]!.status("connected", 1, 0);
      bus.emit("grants.changed");
      expect(tracker.activeCount("runtime.activity")).toBe(1);

      await daemon.detachForUpdate();
      expect(children[0]!.detached).toBe(true);
      expect(tracker.activeCount("runtime.activity")).toBe(0);
      expect(tracker.recordsFor("runtime.activity")[0]!.calls).toBe(1);

      bus.emit("runtime.activity", 0);
      await new Promise((resolve) => setImmediate(resolve));
      expect(children).toHaveLength(1);
    }

    // 3. stopTasksAndTerminate() while idle restart is pending.
    {
      const { daemon, ctx, bus, children, tracker } = createHarness();
      await daemon.start(ctx);
      children[0]!.status("connected", 1, 0);
      bus.emit("grants.changed");
      expect(tracker.activeCount("runtime.activity")).toBe(1);

      await daemon.stopTasksAndTerminate();
      expect(tracker.activeCount("runtime.activity")).toBe(0);
      expect(tracker.recordsFor("runtime.activity")[0]!.calls).toBe(1);

      bus.emit("runtime.activity", 0);
      await new Promise((resolve) => setImmediate(resolve));
      expect(children).toHaveLength(1);
    }

    // 4. prepareStopTasksOnQuit() cancels once, blocks re-arming, and stop() does not double-invoke.
    {
      const { daemon, ctx, bus, children, tracker } = createHarness();
      await daemon.start(ctx);
      children[0]!.status("connected", 1, 0);
      bus.emit("grants.changed");
      expect(tracker.activeCount("runtime.activity")).toBe(1);

      daemon.prepareStopTasksOnQuit();
      expect(tracker.activeCount("runtime.activity")).toBe(0);
      expect(tracker.recordsFor("runtime.activity")[0]!.calls).toBe(1);

      // Events arriving between prepareStopTasksOnQuit() and stop() must not re-arm idle restart.
      bus.emit("grants.changed");
      expect(tracker.recordsFor("runtime.activity")).toHaveLength(1);
      expect(tracker.activeCount("runtime.activity")).toBe(0);

      await daemon.stop("quit");
      expect(tracker.recordsFor("runtime.activity")[0]!.calls).toBe(1);
      expect(children).toHaveLength(1);
    }
  });

  it("prevents a stale cancel callback from clobbering a newer scheduled idle restart", async () => {
    let reenterTriggered = false;
    const busHolder: { current?: EventBus } = {};
    const { daemon, ctx, bus, children, tracker } = createHarness({
      onUnsubscribe: (record, _index, realOff) => {
        realOff();
        if (record.event === "runtime.activity" && !reenterTriggered) {
          reenterTriggered = true;
          // Simulate a newer idle restart being scheduled while the stale
          // cancel callback is still unwinding its unsubscribe work.
          busHolder.current?.emit("grants.changed");
        }
      },
    });
    busHolder.current = bus;

    await daemon.start(ctx);
    children[0]!.status("connected", 1, 0);

    // Schedule idle restart #1.
    bus.emit("grants.changed");
    expect(tracker.recordsFor("runtime.activity")).toHaveLength(1);
    expect(tracker.activeCount("runtime.activity")).toBe(1);

    // Supersede idle restart #1 via computer.changed. During #1's unsubscribe,
    // the hook synchronously schedules idle restart #2 while still busy.
    bus.emit("computer.changed", "computer-1");
    expect(reenterTriggered).toBe(true);
    const activitySubs = tracker.recordsFor("runtime.activity");
    expect(activitySubs).toHaveLength(2);
    expect(activitySubs[0]!.calls).toBe(1);
    expect(activitySubs[1]!.calls).toBe(0);
    expect(tracker.activeCount("runtime.activity")).toBe(1);

    // Because stale cancel #1 cleared #cancelIdleRestart before invoking
    // offActivity (and guarded by identity), idle restart #2 MUST still be
    // tracked and cleanly cancelled on stop() without leaking its listener.
    await daemon.stop("quit");
    expect(activitySubs[0]!.calls).toBe(1);
    expect(activitySubs[1]!.calls).toBe(1);
    expect(tracker.activeCount("runtime.activity")).toBe(0);
    expect(children).toHaveLength(1);
  });
});
