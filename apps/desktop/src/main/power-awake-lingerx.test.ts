import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  POWER_AWAKE_IPC,
  type PowerAwakeActiveBlockerMode,
  type PowerAwakeStateSnapshot,
} from "../shared/power-awake-api.js";
import { CredentialStore } from "./computer-credential.js";
import { ComputerDaemonModule, type DaemonChild } from "./computer-daemon.js";
import { registerPowerAwakeIpc } from "./desktop-ipc-power-awake.js";
import { rejectForbiddenKeys } from "./desktop-ipc-sanitizers.js";
import { PocketHandoffModule } from "./pocket-handoff.js";
import { createQuitGuard } from "./quit-guard.js";
import {
  DEFAULT_RELEASE_DEBOUNCE_MS,
  HERDR_CORE_SETTLE_MS,
  extractActivePocketRunIds,
  parseMacPmsetBattery,
  parseWindowsBattery,
  PowerAwakeLingerxModule,
  readLinuxBatteryStatus,
  type PowerAwakeBatteryReading,
  type PowerAwakeExternalProbeResult,
  type PowerAwakeHostApi,
} from "./power-awake-lingerx.js";
import { stubModule, tempDirectory, testHost } from "./test-support.js";

afterEach(() => {
  vi.useRealTimers();
});

function createFakeBlocker() {
  let nextId = 0;
  const active = new Map<number, PowerAwakeActiveBlockerMode>();
  const startedHistory: Array<{
    readonly id: number;
    readonly mode: PowerAwakeActiveBlockerMode;
  }> = [];
  const stoppedHistory: number[] = [];

  return {
    active,
    startedHistory,
    stoppedHistory,
    api: {
      start(mode: PowerAwakeActiveBlockerMode): number {
        nextId += 1;
        active.set(nextId, mode);
        startedHistory.push({ id: nextId, mode });
        return nextId;
      },
      stop(id: number): void {
        active.delete(id);
        stoppedHistory.push(id);
      },
      isStarted(id: number): boolean {
        return active.has(id);
      },
    },
  };
}

async function createHarness(options?: {
  readonly initialConfig?: {
    readonly mode?: "prevent-app-suspension" | "prevent-display-sleep" | "off";
    readonly pauseOnLowBattery?: boolean;
    readonly disabledTerminalWorkspace?: boolean;
  };
  readonly initialRunning?: number;
  readonly initialModelInvokes?: number;
  readonly releaseDebounceMs?: number;
  readonly reconcileIntervalMs?: number;
  readonly rendererLeaseTtlMs?: number;
  readonly batteryReading?: PowerAwakeBatteryReading;
  readonly batteryThrows?: boolean;
  readonly probeExternal?: () => Promise<PowerAwakeExternalProbeResult | null>;
  readonly isGatewayMode?: () => boolean;
  readonly pocketRunningItems?: () => Array<
    | {
        readonly id: string;
        readonly kind: "task";
        readonly title: string;
        readonly status: "running" | "waiting_for_approval";
        readonly roomId: string;
      }
    | {
        readonly id: string;
        readonly kind: "room";
        readonly title: string;
        readonly roomId: string;
      }
  >;
  readonly pocketActivity?: () => {
    readonly authenticated: boolean;
    readonly online: boolean;
    readonly localTerminalRunIds: readonly string[];
    readonly localObservedAtMs?: number;
    readonly remoteActiveRunIds: readonly string[];
    readonly remoteObservedAtMs?: number;
  };
  readonly backgroundModelState?: () =>
    | { readonly model: string; readonly state: "downloading" | "done" }
    | undefined;
  readonly herdrCoreWorkingIds?: readonly string[];
  readonly herdrCoreWatchOnline?: boolean;
}) {
  const blocker = createFakeBlocker();
  let batteryListener: ((onBattery: boolean) => void) | undefined;
  let currentReading: PowerAwakeBatteryReading = options?.batteryReading ?? {
    supported: true,
    onBattery: false,
    percent: 85,
  };
  let daemonRunning = options?.initialRunning ?? 0;
  let daemonModels = options?.initialModelInvokes ?? 0;
  let herdrCoreWorkingIds = options?.herdrCoreWorkingIds;
  let herdrCoreWatchOnline = options?.herdrCoreWatchOnline;
  let nowMs = 1_700_000_000_000;

  const hostApi: PowerAwakeHostApi = {
    blocker: blocker.api,
    battery: {
      isOnBatteryPower: () => currentReading.onBattery,
      readBatteryStatus: async () => {
        if (options?.batteryThrows) throw new Error("battery probe failed");
        return currentReading;
      },
      onBatterySourceChange: (listener) => {
        batteryListener = listener;
        return () => {
          batteryListener = undefined;
        };
      },
    },
  };

  const daemon = {
    ...stubModule("ComputerDaemon"),
    running: () => daemonRunning,
    modelInvokes: () => daemonModels,
    herdrCoreWorkingIds: () => herdrCoreWorkingIds,
    herdrCoreWatchOnline: () => herdrCoreWatchOnline,
  };
  const configMod = stubModule("Config");
  const localServer = {
    ...stubModule("LocalServer"),
    status: () => ({
      backgroundModel: options?.backgroundModelState?.(),
    }),
  };
  const pocketHandoff = {
    ...stubModule("PocketHandoff"),
    snapshot: () => ({
      trayActivity: {
        runningItems: options?.pocketRunningItems?.() ?? [],
      },
    }),
    ...(options?.pocketActivity
      ? { powerAwakeActivity: options.pocketActivity }
      : {}),
  };
  const gatewayMode = {
    ...stubModule("GatewayModeController"),
    isGatewayMode: () => options?.isGatewayMode?.() ?? false,
  };

  const guard = new PowerAwakeLingerxModule({
    host: hostApi,
    releaseDebounceMs:
      options?.releaseDebounceMs ?? DEFAULT_RELEASE_DEBOUNCE_MS,
    reconcileIntervalMs: options?.reconcileIntervalMs ?? 0,
    ...(options?.rendererLeaseTtlMs !== undefined
      ? { rendererLeaseTtlMs: options.rendererLeaseTtlMs }
      : {}),
    ...(options?.probeExternal ? { probeExternal: options.probeExternal } : {}),
    now: () => nowMs,
  });

  const host = testHost(
    [configMod, daemon, localServer, pocketHandoff, gatewayMode, guard],
    options?.initialConfig
      ? {
          powerAwake: {
            mode: options.initialConfig.mode ?? "prevent-app-suspension",
            pauseOnLowBattery: options.initialConfig.pauseOnLowBattery ?? true,
          },
          ...(options.initialConfig.disabledTerminalWorkspace
            ? { coreModules: { disabledIds: ["terminal-workspace"] } }
            : {}),
        }
      : {},
  );
  await host.start();

  return {
    host,
    guard,
    blocker,
    emitBatterySource: (onBattery: boolean) => batteryListener?.(onBattery),
    setBatteryReading: (reading: PowerAwakeBatteryReading) => {
      currentReading = reading;
    },
    setDaemonCounts: (running: number, models: number) => {
      daemonRunning = running;
      daemonModels = models;
    },
    setHerdrCore: (ids: readonly string[] | undefined, online?: boolean) => {
      herdrCoreWorkingIds = ids;
      herdrCoreWatchOnline = online;
      host.ctx.bus.emit("runtime.activity_frame", {
        running: daemonRunning,
        executing: undefined,
        modelInvokes: daemonModels,
        gatewayActiveRequests: undefined,
        localModelBusyIds: undefined,
        herdrCoreWorkingIds: ids,
        herdrCoreWatchOnline: online,
      });
    },
    advanceNow: (ms: number) => {
      nowMs += ms;
    },
  };
}

describe("PowerAwakeLingerxModule", () => {
  it("reconciles concurrent active run IDs without leaking locks on duplicates or out-of-order removals", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await createHarness();

    expect(h.guard.snapshot().effectiveState).toBe("idle");
    expect(h.blocker.active.size).toBe(0);

    // Duplicate adds of the same run ID keep a single blocker and count as 1 unique run.
    h.guard.addActiveRun("run-1", "test");
    h.guard.addActiveRun("run-1", "test");
    h.guard.addActiveRun("run-2", "test");
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "blocking",
      blocking: true,
      blockingMode: "prevent-app-suspension",
      activeRunCount: 2,
    });
    expect(h.blocker.active.size).toBe(1);
    const blockerId = h.blocker.startedHistory[0]!.id;
    expect(h.blocker.api.isStarted(blockerId)).toBe(true);

    // Removing an unknown ID or removing run-1 twice is idempotent and leaves run-2 protected.
    h.guard.removeActiveRun("nonexistent", "test");
    h.guard.removeActiveRun("run-1", "test");
    h.guard.removeActiveRun("run-1", "test");
    expect(h.guard.snapshot().activeRunCount).toBe(1);
    expect(h.blocker.api.isStarted(blockerId)).toBe(true);

    // Snapshot reconciliation replaces all IDs for the source cleanly.
    h.guard.reconcileSource("test", ["run-3", "run-4"]);
    expect([...h.guard.activeRunIds()].sort()).toEqual(["run-3", "run-4"]);
    expect(h.blocker.active.size).toBe(1);

    // Clearing the source starts the release debounce and stops cleanly once elapsed.
    h.guard.reconcileSource("test", []);
    expect(h.guard.snapshot().debouncingRelease).toBe(true);
    expect(h.blocker.api.isStarted(blockerId)).toBe(true);

    vi.advanceTimersByTime(DEFAULT_RELEASE_DEBOUNCE_MS - 1);
    expect(h.blocker.api.isStarted(blockerId)).toBe(true);

    vi.advanceTimersByTime(1);
    expect(h.blocker.api.isStarted(blockerId)).toBe(false);
    expect(h.blocker.active.size).toBe(0);
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "idle",
      blocking: false,
      blockingMode: null,
      activeRunCount: 0,
      debouncingRelease: false,
    });

    await h.host.stop("quit");
  });

  it("cancels release debounce seamlessly when a new run arrives during the debounce window", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await createHarness();

    h.guard.addActiveRun("run-a", "test");
    const firstId = h.blocker.startedHistory[0]!.id;
    h.guard.removeActiveRun("run-a", "test");
    vi.advanceTimersByTime(2_000);
    expect(h.blocker.api.isStarted(firstId)).toBe(true);

    // New run arrives before 4s debounce finishes: reuses the exact same blocker without flapping.
    h.guard.addActiveRun("run-b", "test");
    vi.advanceTimersByTime(DEFAULT_RELEASE_DEBOUNCE_MS + 1_000);
    expect(h.blocker.startedHistory).toHaveLength(1);
    expect(h.blocker.api.isStarted(firstId)).toBe(true);
    expect(h.guard.snapshot().debouncingRelease).toBe(false);

    h.guard.removeActiveRun("run-b", "test");
    vi.advanceTimersByTime(DEFAULT_RELEASE_DEBOUNCE_MS);
    expect(h.blocker.api.isStarted(firstId)).toBe(false);
    await h.host.stop("quit");
  });

  it("releases after debounce when running tasks transition to waiting_for_approval", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let items: Array<{
      readonly id: string;
      readonly kind: "task";
      readonly title: string;
      readonly status: "running" | "waiting_for_approval";
      readonly roomId: string;
    }> = [
      {
        id: "task:1",
        kind: "task",
        title: "Deploy check",
        status: "running",
        roomId: "room-1",
      },
    ];
    const h = await createHarness({ pocketRunningItems: () => items });

    expect(h.guard.snapshot().blocking).toBe(true);
    const id = h.blocker.startedHistory[0]!.id;

    // Task transitions to waiting_for_approval -> no longer actively executing.
    items = [
      {
        id: "task:1",
        kind: "task",
        title: "Deploy check",
        status: "waiting_for_approval",
        roomId: "room-1",
      },
    ];
    h.host.ctx.bus.emit("pocket-handoff.updated");
    expect(h.guard.snapshot().activeRunCount).toBe(0);

    vi.advanceTimersByTime(DEFAULT_RELEASE_DEBOUNCE_MS);
    expect(h.blocker.api.isStarted(id)).toBe(false);
    expect(h.guard.snapshot().effectiveState).toBe("idle");
    await h.host.stop("quit");
  });

  it("hot-switches between all three modes without leaking previous blocker IDs", async () => {
    const h = await createHarness();
    h.guard.addActiveRun("run-hot", "test");

    const sleepId = h.blocker.startedHistory[0]!.id;
    expect(h.blocker.active.get(sleepId)).toBe("prevent-app-suspension");

    // Hot switch to prevent-display-sleep: starts new ID and stops old ID.
    h.guard.updatePreferences({ mode: "prevent-display-sleep" });
    expect(h.blocker.api.isStarted(sleepId)).toBe(false);
    expect(h.blocker.active.size).toBe(1);
    const displayId = h.blocker.startedHistory[1]!.id;
    expect(h.blocker.api.isStarted(displayId)).toBe(true);
    expect(h.blocker.active.get(displayId)).toBe("prevent-display-sleep");
    expect(h.host.ctx.config.get().powerAwake.mode).toBe(
      "prevent-display-sleep",
    );

    // Hot switch to off: immediately stops display blocker with zero debounce.
    h.guard.updatePreferences({ mode: "off" });
    expect(h.blocker.api.isStarted(displayId)).toBe(false);
    expect(h.blocker.active.size).toBe(0);
    expect(h.guard.snapshot()).toMatchObject({
      mode: "off",
      effectiveState: "off",
      blocking: false,
      blockingMode: null,
    });

    // Hot switch back to prevent-app-suspension while run is still active: immediately blocks again.
    h.guard.updatePreferences({ mode: "prevent-app-suspension" });
    expect(h.blocker.active.size).toBe(1);
    const resumedId = h.blocker.startedHistory[2]!.id;
    expect(h.blocker.api.isStarted(resumedId)).toBe(true);
    expect(h.guard.snapshot().effectiveState).toBe("blocking");

    await h.host.stop("quit");
  });

  it("auto-pauses on low battery (< 20% unplugged) and auto-resumes on AC power or charge recovery", async () => {
    const h = await createHarness({
      batteryReading: { supported: true, onBattery: true, percent: 25 },
    });
    h.guard.addActiveRun("run-batt", "test");
    const firstId = h.blocker.startedHistory[0]!.id;
    expect(h.blocker.api.isStarted(firstId)).toBe(true);

    // Drop to 19% on battery -> pauses immediately.
    h.guard.setBatteryReading({
      supported: true,
      onBattery: true,
      percent: 19,
    });
    expect(h.blocker.api.isStarted(firstId)).toBe(false);
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "paused_low_battery",
      blocking: false,
      battery: { supported: true, onBattery: true, percent: 19, isLow: true },
    });

    // Plugging back into AC while still at 19% -> immediately resumes protection.
    h.setBatteryReading({ supported: true, onBattery: false, percent: 19 });
    h.emitBatterySource(false);
    expect(h.guard.snapshot().effectiveState).toBe("blocking");
    expect(h.blocker.active.size).toBe(1);

    // Unplugging again at 15% -> pauses again.
    h.guard.setBatteryReading({
      supported: true,
      onBattery: true,
      percent: 15,
    });
    expect(h.guard.snapshot().effectiveState).toBe("paused_low_battery");
    expect(h.blocker.active.size).toBe(0);

    // Turning off pauseOnLowBattery preference -> immediately resumes even at 15%.
    h.guard.updatePreferences({ pauseOnLowBattery: false });
    expect(h.guard.snapshot().effectiveState).toBe("blocking");
    expect(h.blocker.active.size).toBe(1);

    // Re-enabling pauseOnLowBattery while battery recovered to 20% -> stays blocking (threshold is < 20%).
    h.guard.setBatteryReading({
      supported: true,
      onBattery: true,
      percent: 20,
    });
    h.guard.updatePreferences({ pauseOnLowBattery: true });
    expect(h.guard.snapshot().effectiveState).toBe("blocking");

    await h.host.stop("quit");
  });

  it("degrades gracefully on desktops without a battery or when battery probes throw", async () => {
    const desktop = await createHarness({
      batteryReading: { supported: false, onBattery: false, percent: null },
    });
    desktop.guard.addActiveRun("desktop-run", "test");
    expect(desktop.guard.snapshot()).toMatchObject({
      effectiveState: "blocking",
      blocking: true,
      battery: {
        supported: false,
        onBattery: false,
        percent: null,
        isLow: false,
      },
    });
    await desktop.host.stop("quit");

    const throwing = await createHarness({ batteryThrows: true });
    await throwing.guard.refreshBatteryStatus(true);
    throwing.guard.addActiveRun("throw-run", "test");
    expect(throwing.guard.snapshot().blocking).toBe(true);
    await throwing.host.stop("quit");
  });

  it("supports single-run temporary pause, manual resume, and automatic reset when runs reach zero", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await createHarness();

    h.guard.addActiveRun("run-1", "test");
    const id1 = h.blocker.startedHistory[0]!.id;
    expect(h.blocker.api.isStarted(id1)).toBe(true);

    // User temporarily pauses for this run -> releases immediately.
    h.guard.setTemporaryPause(true);
    expect(h.blocker.api.isStarted(id1)).toBe(false);
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      blocking: false,
      temporarilyPaused: true,
    });

    // User can manually resume before run finishes.
    h.guard.setTemporaryPause(false);
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "blocking",
      blocking: true,
      temporarilyPaused: false,
    });

    // Pause again, then let all runs finish -> temporary pause flag auto-resets!
    h.guard.setTemporaryPause(true);
    expect(h.guard.snapshot().temporarilyPaused).toBe(true);
    h.guard.removeActiveRun("run-1", "test");
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "idle",
      temporarilyPaused: false,
      blocking: false,
    });

    // Next new run starts automatically protected again!
    h.guard.addActiveRun("run-2", "test");
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "blocking",
      temporarilyPaused: false,
      blocking: true,
    });
    expect(h.blocker.active.size).toBe(1);

    await h.host.stop("quit");
  });

  it("expires stale renderer leases during periodic reconciliation and force-releases on before-quit/stop", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const h = await createHarness({
      reconcileIntervalMs: 5_000,
      rendererLeaseTtlMs: 10_000,
      releaseDebounceMs: 4_000,
    });

    h.guard.syncRendererActiveRuns(["web:room:r1"]);
    const blockerId = h.blocker.startedHistory[0]!.id;
    expect(h.blocker.api.isStarted(blockerId)).toBe(true);

    // Renderer hangs without clearing runs: after TTL expires + reconcile + debounce, lock releases!
    h.advanceNow(11_000);
    await h.guard.reconcileNow();
    expect(h.guard.snapshot().activeRunCount).toBe(0);
    vi.advanceTimersByTime(4_000);
    expect(h.blocker.api.isStarted(blockerId)).toBe(false);
    expect(h.blocker.active.size).toBe(0);

    // Force-release on before-quit releases immediately with zero timers left.
    h.guard.addActiveRun("quit-run", "test");
    const quitBlockerId = h.blocker.startedHistory[1]!.id;
    expect(h.blocker.api.isStarted(quitBlockerId)).toBe(true);
    h.guard.forceRelease("before_quit");
    expect(h.blocker.api.isStarted(quitBlockerId)).toBe(false);
    expect(h.blocker.active.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    await h.host.stop("quit");
  });

  it("shares a single guard instance across Full Desktop Mode and Gateway Mode without losing or leaking locks", async () => {
    let inGateway = false;
    let gatewayRequests = 0;
    let gatewayModels: string[] = [];
    const h = await createHarness({
      isGatewayMode: () => inGateway,
      probeExternal: async () => ({
        gatewayRequestCount: gatewayRequests,
        activeGatewayModelIds: gatewayModels,
      }),
    });

    // Full mode: web renderer run holds lock.
    h.guard.syncRendererActiveRuns(["web:room:full-1"]);
    const fullId = h.blocker.startedHistory[0]!.id;
    expect(h.blocker.api.isStarted(fullId)).toBe(true);

    // Enter Gateway Mode while Unified Gateway has an active local inference request.
    inGateway = true;
    gatewayRequests = 2;
    gatewayModels = ["qwen3-8b"];
    h.host.ctx.bus.emit("gateway-mode.changed");
    await h.guard.reconcileNow();

    // Renderer runs were cleared, but gateway inference keeps the EXACT same blocker alive!
    expect(h.guard.activeRunIds()).not.toContain("web:room:full-1");
    expect(h.guard.activeRunIds()).toContain("gateway:req:1");
    expect(h.guard.activeRunIds()).toContain("gateway:model:qwen3-8b");
    expect(h.blocker.api.isStarted(fullId)).toBe(true);
    expect(h.blocker.active.size).toBe(1);

    // Return to Full Mode while local model download is active -> still single lock, no leak.
    inGateway = false;
    gatewayRequests = 0;
    gatewayModels = [];
    h.host.ctx.bus.emit("runtime.model_activity", 1);
    h.host.ctx.bus.emit("gateway-mode.changed");
    await h.guard.reconcileNow();
    expect(h.blocker.api.isStarted(fullId)).toBe(true);
    expect(h.blocker.active.size).toBe(1);

    await h.host.stop("quit");
    expect(h.blocker.active.size).toBe(0);
  });

  it("blocks sleep while local background model download is active and releases when done", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let bg:
      | { readonly model: string; readonly state: "downloading" | "done" }
      | undefined = { model: "qwen3-8b", state: "downloading" };
    const h = await createHarness({ backgroundModelState: () => bg });

    expect(h.guard.snapshot().blocking).toBe(true);
    const id = h.blocker.startedHistory[0]!.id;

    bg = { model: "qwen3-8b", state: "done" };
    h.host.ctx.bus.emit("local-server.changed");
    vi.advanceTimersByTime(DEFAULT_RELEASE_DEBOUNCE_MS);
    expect(h.blocker.api.isStarted(id)).toBe(false);
    await h.host.stop("quit");
  });

  it.each([false, true])(
    "drops herdr work on a reset frame with a subsequent disconnect event = %s",
    async (disconnect) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const h = await createHarness({
        herdrCoreWorkingIds: ["local/worker"],
        herdrCoreWatchOnline: true,
      });
      if (!disconnect) {
        // A repeated disconnected state emits no second connection event.
        h.host.ctx.bus.emit("computer.connection", "disconnected");
      }
      expect(h.blocker.active.size).toBe(1);
      h.setHerdrCore(undefined);
      if (disconnect)
        h.host.ctx.bus.emit("computer.connection", "disconnected");
      expect(h.blocker.active.size).toBe(0);
      h.advanceNow(120_000);
      vi.advanceTimersByTime(120_000);
      await h.guard.reconcileNow();
      expect(h.guard.activeRunIds()).toEqual([]);
      expect(h.blocker.active.size).toBe(0);
      await h.host.stop("quit");
    },
  );

  it("clears a settling herdr source without dropping other work and restores legacy Pocket fallback", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await createHarness({
      herdrCoreWorkingIds: ["local/worker"],
      herdrCoreWatchOnline: true,
      pocketActivity: () => ({
        authenticated: true,
        online: true,
        localTerminalRunIds: ["pocket:local:worker"],
        localObservedAtMs: 1_700_000_000_000,
        remoteActiveRunIds: [],
      }),
    });
    h.guard.addActiveRun("other", "test");
    h.setHerdrCore([], true);
    h.setHerdrCore(undefined);
    expect(h.guard.activeRunIds()).toEqual(["other"]);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.blocker.active.size).toBe(1);
    await h.guard.reconcileNow();
    expect(h.guard.activeRunIds()).toContain("pocket:local:worker");
    expect(h.blocker.startedHistory).toHaveLength(1);
    await h.host.stop("quit");
  });

  it("does not carry a paused task across a daemon reset into the next task", async () => {
    const h = await createHarness({
      herdrCoreWorkingIds: ["local/old"],
      herdrCoreWatchOnline: true,
    });
    h.guard.setTemporaryPause(true);
    h.setHerdrCore(undefined);
    h.setHerdrCore(["local/next"], true);
    expect(h.guard.activeRunIds()).toEqual(["herdr:local/next"]);
    expect(h.guard.snapshot().temporarilyPaused).toBe(false);
    expect(h.blocker.active.size).toBe(1);
    await h.host.stop("quit");
  });

  it("uses authoritative herdr-core activity, ignores pocket local fallback, and settles for 45 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pocket = [
      {
        id: "pocket:local:stale",
        kind: "task" as const,
        title: "stale local preview",
        status: "running" as const,
        roomId: "room-1",
      },
    ];
    const h = await createHarness({
      pocketActivity: () => ({
        authenticated: true,
        online: true,
        localTerminalRunIds: pocket.map((item) => item.id),
        localObservedAtMs: 1_700_000_000_000,
        remoteActiveRunIds: [],
      }),
      herdrCoreWorkingIds: [],
      herdrCoreWatchOnline: true,
    });
    expect(h.blocker.startedHistory).toHaveLength(0);

    h.setHerdrCore(["local/claude"], true);
    expect(h.blocker.startedHistory).toHaveLength(1);
    const blockerID = h.blocker.startedHistory[0]!.id;
    h.setHerdrCore([], true);
    expect(h.blocker.api.isStarted(blockerID)).toBe(true);
    expect(h.guard.snapshot().activeRunCount).toBe(1);
    vi.advanceTimersByTime(HERDR_CORE_SETTLE_MS - 1);
    expect(h.blocker.api.isStarted(blockerID)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(h.blocker.api.isStarted(blockerID)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await h.host.stop("quit");
  });

  it("cancels the herdr settle timer on resumed work and on all immediate release fences", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await createHarness({
      herdrCoreWorkingIds: ["local/codex"],
      herdrCoreWatchOnline: true,
    });
    const firstID = h.blocker.startedHistory[0]!.id;
    h.setHerdrCore([], true);
    expect(vi.getTimerCount()).toBe(1);
    h.setHerdrCore(["local/codex"], true);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.blocker.api.isStarted(firstID)).toBe(true);

    h.setHerdrCore([], true);
    h.guard.forceRelease("prepare_quit");
    expect(h.blocker.active.size).toBe(0);
    h.setHerdrCore(["local/codex"], true);
    expect(h.blocker.active.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await h.host.stop("quit");
  });

  it("treats herdr offline and Gateway Mode as immediate hard resets", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let gateway = false;
    const h = await createHarness({
      isGatewayMode: () => gateway,
      herdrCoreWorkingIds: ["local/codex"],
      herdrCoreWatchOnline: true,
    });
    expect(h.blocker.active.size).toBe(1);
    h.setHerdrCore([], false);
    expect(h.blocker.active.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    h.setHerdrCore(["local/codex"], true);
    expect(h.blocker.active.size).toBe(1);
    gateway = true;
    h.host.ctx.bus.emit("gateway-mode.changed");
    await h.guard.reconcileNow();
    expect(h.blocker.active.size).toBe(0);
    expect(h.guard.activeRunIds()).not.toContain("herdr:local/codex");
    expect(vi.getTimerCount()).toBe(0);
    await h.host.stop("quit");
  });

  it("clears the herdr settle placeholder for mode off, low battery, and temporary pause", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const off = await createHarness({
      herdrCoreWorkingIds: ["local/off"],
      herdrCoreWatchOnline: true,
    });
    off.setHerdrCore([], true);
    expect(vi.getTimerCount()).toBe(1);
    off.guard.updatePreferences({ mode: "off" });
    expect(off.blocker.active.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    off.guard.updatePreferences({ mode: "prevent-app-suspension" });
    off.setHerdrCore([], true);
    expect(off.blocker.active.size).toBe(0);
    await off.host.stop("quit");

    const low = await createHarness({
      herdrCoreWorkingIds: ["local/low"],
      herdrCoreWatchOnline: true,
    });
    low.setHerdrCore([], true);
    low.guard.setBatteryReading({
      supported: true,
      onBattery: true,
      percent: 19,
    });
    expect(low.blocker.active.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await low.host.stop("quit");

    const paused = await createHarness({
      herdrCoreWorkingIds: ["local/pause"],
      herdrCoreWatchOnline: true,
    });
    paused.setHerdrCore([], true);
    expect(vi.getTimerCount()).toBe(1);
    paused.guard.setTemporaryPause(true);
    expect(paused.blocker.active.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await paused.host.stop("quit");
  });

  it("keeps live herdr work in the source set while manual and low-battery pauses hold", async () => {
    const h = await createHarness({
      batteryReading: { supported: true, onBattery: false, percent: 85 },
      herdrCoreWorkingIds: ["local/active"],
      herdrCoreWatchOnline: true,
    });
    expect(h.blocker.active.size).toBe(1);

    h.guard.setTemporaryPause(true);
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      activeRunCount: 1,
      blocking: false,
    });
    expect(h.guard.activeRunIds()).toContain("herdr:local/active");
    h.host.ctx.bus.emit("power.changed");
    expect(h.guard.snapshot().effectiveState).toBe("paused_manual");
    expect(h.guard.activeRunIds()).toContain("herdr:local/active");

    h.guard.setTemporaryPause(false);
    expect(h.guard.snapshot().effectiveState).toBe("blocking");
    expect(h.blocker.active.size).toBe(1);

    h.guard.setBatteryReading({
      supported: true,
      onBattery: true,
      percent: 19,
    });
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "paused_low_battery",
      activeRunCount: 1,
      blocking: false,
    });
    expect(h.guard.activeRunIds()).toContain("herdr:local/active");

    h.guard.setBatteryReading({
      supported: true,
      onBattery: false,
      percent: 19,
    });
    expect(h.guard.snapshot().effectiveState).toBe("blocking");
    expect(h.blocker.active.size).toBe(1);
    await h.host.stop("quit");
  });

  it("resets manual pause after herdr settles, then immediately blocks new runs", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await createHarness({
      herdrCoreWorkingIds: ["local/finished"],
      herdrCoreWatchOnline: true,
    });
    h.guard.setTemporaryPause(true);
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      activeRunCount: 1,
      blocking: false,
    });

    h.setHerdrCore([], true);
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "idle",
      temporarilyPaused: false,
      activeRunCount: 0,
      blocking: false,
    });
    expect(vi.getTimerCount()).toBe(0);

    h.setHerdrCore(["local/new"], true);
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "blocking",
      temporarilyPaused: false,
      activeRunCount: 1,
      blocking: true,
    });
    expect(h.blocker.active.size).toBe(1);

    h.setDaemonCounts(1, 0);
    await h.guard.reconcileNow();
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "blocking",
      temporarilyPaused: false,
      activeRunCount: 2,
      blocking: true,
    });
    expect(h.guard.activeRunIds()).toEqual(["herdr:local/new", "daemon:op:1"]);
    expect(h.blocker.active.size).toBe(1);
    await h.host.stop("quit");
  });

  it("keeps manual pause active when a herdr task ends beside daemon operations", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = await createHarness({
      herdrCoreWorkingIds: ["local/settling"],
      herdrCoreWatchOnline: true,
    });
    h.setDaemonCounts(1, 0);
    await h.guard.reconcileNow();
    h.guard.setTemporaryPause(true);
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      activeRunCount: 2,
      blocking: false,
    });

    h.setHerdrCore([], true);
    expect(vi.getTimerCount()).toBe(0);
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      activeRunCount: 1,
      blocking: false,
    });
    expect(h.guard.activeRunIds()).toEqual(["daemon:op:1"]);

    h.host.ctx.bus.emit("power.changed");
    await h.guard.reconcileNow();
    expect(h.guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      blocking: false,
    });
    expect(h.blocker.active.size).toBe(0);
    await h.host.stop("quit");
  });

  it("ignores late herdr activity frames after Gateway Mode has reset the source", async () => {
    let gateway = false;
    const h = await createHarness({
      isGatewayMode: () => gateway,
      herdrCoreWorkingIds: ["local/before-gateway"],
      herdrCoreWatchOnline: true,
    });
    expect(h.blocker.active.size).toBe(1);

    gateway = true;
    h.host.ctx.bus.emit("gateway-mode.changed");
    await h.guard.reconcileNow();
    expect(h.blocker.active.size).toBe(0);
    expect(h.guard.activeRunIds()).not.toContain("herdr:local/before-gateway");

    h.setHerdrCore(["local/late-frame"], true);
    expect(h.blocker.active.size).toBe(0);
    expect(h.guard.activeRunIds()).not.toContain("herdr:local/late-frame");
    expect(h.guard.snapshot().activeRunCount).toBe(0);
    await h.host.stop("quit");
  });

  it("releases immediately when terminal-workspace is disabled and keeps old daemons on pocket fallback", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const disabled = await createHarness({
      initialConfig: { disabledTerminalWorkspace: true },
      herdrCoreWorkingIds: ["local/claude"],
      herdrCoreWatchOnline: true,
    });
    expect(disabled.blocker.active.size).toBe(0);
    await disabled.host.stop("quit");

    const legacy = await createHarness({
      pocketRunningItems: () => [
        {
          id: "legacy:pocket",
          kind: "task",
          title: "legacy",
          status: "running",
          roomId: "room-legacy",
        },
      ],
    });
    expect(legacy.blocker.active.size).toBe(1);
    await legacy.host.stop("quit");

    const dynamic = await createHarness({
      herdrCoreWorkingIds: ["local/claude"],
      herdrCoreWatchOnline: true,
    });
    expect(dynamic.blocker.active.size).toBe(1);
    dynamic.host.ctx.config.update({
      coreModules: { disabledIds: ["terminal-workspace"] },
    });
    dynamic.host.ctx.bus.emit("core-modules.changed");
    expect(dynamic.blocker.active.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    dynamic.host.ctx.config.update({ coreModules: { disabledIds: [] } });
    dynamic.host.ctx.bus.emit("core-modules.changed");
    await dynamic.guard.reconcileNow();
    expect(dynamic.blocker.active.size).toBe(1);
    await dynamic.host.stop("quit");
  });
});

describe("battery parsers and PocketHandoff extraction", () => {
  it("parses macOS pmset output for laptops and desktop Macs", () => {
    expect(parseMacPmsetBattery("Now drawing from 'AC Power'\n")).toEqual({
      supported: false,
      onBattery: false,
      percent: null,
    });
    expect(
      parseMacPmsetBattery(
        "Now drawing from 'Battery Power'\n -InternalBattery-0 (id=12345)\t18%; discharging; 1:12 remaining present: true\n",
      ),
    ).toEqual({
      supported: true,
      onBattery: true,
      percent: 18,
    });
    expect(
      parseMacPmsetBattery(
        "Now drawing from 'AC Power'\n -InternalBattery-0 (id=12345)\t92%; charging; 0:20 remaining present: true\n",
      ),
    ).toEqual({
      supported: true,
      onBattery: false,
      percent: 92,
    });
  });

  it("parses Windows Win32_Battery output for laptops and desktops", () => {
    expect(parseWindowsBattery("")).toEqual({
      supported: false,
      onBattery: false,
      percent: null,
    });
    expect(parseWindowsBattery("1|14\r\n")).toEqual({
      supported: true,
      onBattery: true,
      percent: 14,
    });
    expect(parseWindowsBattery("2|88\r\n")).toEqual({
      supported: true,
      onBattery: false,
      percent: 88,
    });
  });

  it("reads Linux sysfs power_supply entries cleanly", async () => {
    const dir = tempDirectory();
    expect(await readLinuxBatteryStatus(dir)).toEqual({
      supported: false,
      onBattery: false,
      percent: null,
    });

    const batDir = path.join(dir, "BAT0");
    mkdirSync(batDir, { recursive: true });
    writeFileSync(path.join(batDir, "type"), "Battery\n");
    writeFileSync(path.join(batDir, "capacity"), "17\n");
    writeFileSync(path.join(batDir, "status"), "Discharging\n");

    expect(await readLinuxBatteryStatus(dir)).toEqual({
      supported: true,
      onBattery: true,
      percent: 17,
    });
  });

  it("filters out waiting_for_approval tasks and coarse room-level lamps in extractActivePocketRunIds (P1-D)", () => {
    expect(
      extractActivePocketRunIds([
        {
          id: "task:active",
          kind: "task",
          title: "Working",
          status: "running",
          roomId: "r1",
        },
        {
          id: "task:wait",
          kind: "task",
          title: "Waiting",
          status: "waiting_for_approval",
          roomId: "r2",
        },
        {
          id: "room:r3",
          kind: "room",
          title: "Chat",
          roomId: "r3",
        },
      ]),
    ).toEqual(["task:active"]);
  });
});

describe("registerPowerAwakeIpc", () => {
  it("validates IPC patches, pushes updates to main and gateway, and clears renderer runs on crash", async () => {
    const h = await createHarness({ releaseDebounceMs: 0 });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const pushed: Array<{
      readonly channel: string;
      readonly payload: unknown;
    }> = [];
    const listeners = new Map<string, () => void>();
    const fakeWebContents = {
      on: (event: string, fn: () => void) => listeners.set(event, fn),
      off: (event: string) => listeners.delete(event),
    };

    const off = registerPowerAwakeIpc({
      ctx: h.host.ctx,
      powerAwake: h.guard,
      handleMainFrame: (ch, fn) => handlers.set(ch, fn),
      handleMainOrGateway: (ch, fn) => handlers.set(ch, fn),
      sendToWindowAndGateway: (channel, payload) =>
        pushed.push({ channel, payload }),
      rejectForbiddenKeys,
      getMainWebContents: () => fakeWebContents,
    });

    const initial = handlers.get(
      POWER_AWAKE_IPC.powerAwakeGetState,
    )!() as PowerAwakeStateSnapshot;
    expect(initial.mode).toBe("prevent-app-suspension");

    // Invalid mode is rejected by strict zod validation.
    expect(() =>
      handlers.get(POWER_AWAKE_IPC.powerAwakeUpdate)!({ mode: "invalid" }),
    ).toThrow();

    // Valid update broadcasts to main & gateway windows.
    const updated = handlers.get(POWER_AWAKE_IPC.powerAwakeUpdate)!({
      mode: "prevent-display-sleep",
    }) as PowerAwakeStateSnapshot;
    expect(updated.mode).toBe("prevent-display-sleep");
    expect(
      pushed.some(
        (p) =>
          p.channel === POWER_AWAKE_IPC.powerAwakeStateEvent &&
          (p.payload as PowerAwakeStateSnapshot).mode ===
            "prevent-display-sleep",
      ),
    ).toBe(true);

    // Renderer reports active run -> blocks; render-process-gone clears runs & releases immediately.
    handlers.get(POWER_AWAKE_IPC.powerAwakeSyncActiveRuns)!([
      "web:room:demo-1",
    ]);
    expect(h.guard.snapshot().blocking).toBe(true);

    listeners.get("render-process-gone")?.();
    expect(h.guard.snapshot().blocking).toBe(false);
    expect(h.guard.snapshot().activeRunCount).toBe(0);

    off();
    await h.host.stop("quit");
  });

  it("enforces P1-1..P1-7 and P2-1..P2-5 invariants: zero optional-packs network, confirmed-quit fence, stop() retry, daemon executing split, bounded PocketHandoff, Full-mode local model download, gateway probe failure/timing/atomic pause, pre-start busy without disk reads, Keep Online dedup, battery epoch/debounce, and strict Windows/Linux parsers", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });

    // --- P1-1: OptionalPacks zero remote snapshot() calls + in-memory downloads ---
    let optionalSnapshotCalls = 0;
    let activePackIds: string[] = [];
    const packListeners = new Set<(ids: readonly string[]) => void>();
    const optionalPacksStub = {
      activeDownloadPackIds: () => activePackIds as never,
      onActiveDownloadsChange: (fn: (ids: readonly string[]) => void) => {
        packListeners.add(fn);
        return () => packListeners.delete(fn);
      },
      snapshot: vi.fn(async () => {
        optionalSnapshotCalls += 1;
        throw new Error("snapshot() must never be called by PowerAwakeGuard");
      }),
    };

    // --- P2-1: Pre-start busy flags hydrated without calling disk-reading localServer.status() ---
    let localServerBusy = true;
    let driverBusy = true;
    let localServerStatusCalls = 0;
    const bgModel:
      | { readonly model: string; readonly state: "downloading" | "done" }
      | undefined = undefined;

    // --- P2-2: Explicit Keep Online (PowerGuard) state ---
    let keepOnlineOn = false;

    // --- P1-4: Daemon active_operations vs executing_operations split ---
    let daemonRunning = 1;
    let daemonExecuting = 0; // waiting for approval
    const daemonReportsExec = true;

    // --- P1-5: Untruncated PocketHandoff activity with bounded observedAtMs ---
    let nowMs = 1_700_000_000_000;
    let pocketActivity = {
      remoteActiveRunIds: ["pocket:task:9"], // 9th task beyond Top-8 tray cap
      remoteObservedAtMs: nowMs,
      localTerminalRunIds: [] as string[],
      localObservedAtMs: undefined as number | undefined,
      authenticated: true,
      online: true,
    };

    // --- P1-6 & P1-7: UnifiedGatewayBridge real probeStatus / probeModels ---
    let gwProbeOk = true;
    let gwRunning = false; // Full mode with gateway HTTP listener OFF
    let gwActiveReqs = 0;
    let gwModels: Array<{
      readonly id: string;
      readonly state: string;
      readonly activeRequests: number;
    }> = [];
    const gwListeners = new Set<() => void>();
    const unifiedGatewayStub = {
      getStatus: vi.fn(async () => ({
        daemonReachable: gwProbeOk,
        running: gwRunning,
        activeRequests: gwActiveReqs,
      })),
      listModels: vi.fn(async () => gwModels),
      probeStatus: vi.fn(async () =>
        gwProbeOk
          ? ({
              ok: true as const,
              status: {
                daemonReachable: true,
                running: gwRunning,
                activeRequests: gwActiveReqs,
              },
            } as never)
          : ({ ok: false as const } as const),
      ),
      probeModels: vi.fn(async () =>
        gwProbeOk
          ? ({ ok: true as const, models: gwModels } as never)
          : ({ ok: false as const } as const),
      ),
      onActivityChange: (fn: () => void) => {
        gwListeners.add(fn);
        return () => gwListeners.delete(fn);
      },
    };

    // --- P2-4: Controllable async battery probe to test AC-switch race & debounce ---
    let batteryListener: ((onBattery: boolean) => void) | undefined;
    let pendingBatteryResolve:
      | ((r: PowerAwakeBatteryReading) => void)
      | undefined;
    let batteryMode: "immediate" | "deferred" = "immediate";
    let currentBattery: PowerAwakeBatteryReading = {
      supported: true,
      onBattery: false,
      percent: 75,
    };

    const blocker = createFakeBlocker();
    const hostApi: PowerAwakeHostApi = {
      blocker: blocker.api,
      battery: {
        isOnBatteryPower: () => currentBattery.onBattery,
        readBatteryStatus: () => {
          if (batteryMode === "deferred") {
            return new Promise<PowerAwakeBatteryReading>((resolve) => {
              pendingBatteryResolve = resolve;
            });
          }
          return Promise.resolve(currentBattery);
        },
        onBatterySourceChange: (listener) => {
          batteryListener = listener;
          return () => {
            batteryListener = undefined;
          };
        },
      },
    };

    const guard = new PowerAwakeLingerxModule({
      host: hostApi,
      releaseDebounceMs: 4_000,
      reconcileIntervalMs: 5_000,
      gatewayPollIntervalMs: 1_000,
      gatewayProbeLeaseTtlMs: 15_000,
      pocketActivityMaxAgeMs: 60_000,
      unifiedGateway: unifiedGatewayStub as never,
      optionalPacks: optionalPacksStub as never,
      driverUpdater: { isBusy: () => driverBusy },
      now: () => nowMs,
    });

    const host = testHost([
      stubModule("Config"),
      {
        ...stubModule("ComputerDaemon"),
        running: () => daemonRunning,
        executingOperations: () => daemonExecuting,
        reportsExecutingOperations: () => daemonReportsExec,
        modelInvokes: () => 0,
      } as never,
      {
        ...stubModule("LocalServer"),
        isBusy: () => localServerBusy,
        backgroundModelState: () => bgModel,
        status: () => {
          localServerStatusCalls += 1;
          return { backgroundModel: bgModel };
        },
      } as never,
      {
        ...stubModule("PocketHandoff"),
        powerAwakeActivity: () => pocketActivity,
      } as never,
      {
        ...stubModule("GatewayModeController"),
        isGatewayMode: () => false,
      } as never,
      {
        ...stubModule("PowerGuard"),
        alwaysOn: () => keepOnlineOn,
        active: () => keepOnlineOn,
      } as never,
      guard,
    ]);

    await host.start();

    // P1-1: OptionalPacks.snapshot() was NEVER called; P2-1: LocalServer.status() was NEVER called.
    expect(optionalSnapshotCalls).toBe(0);
    expect(localServerStatusCalls).toBe(0);
    // P2-1: Pre-start local-server & driver busy flags were hydrated immediately!
    expect(guard.activeRunIds()).toContain("local-server:busy");
    expect(guard.activeRunIds()).toContain("driver-update:busy");
    // P1-4: daemonRunning=1 but daemonExecuting=0 (waiting approval) -> no daemon:op run!
    expect(guard.activeRunIds().some((id) => id.startsWith("daemon:op"))).toBe(
      false,
    );
    // P1-5: 9th Pocket task beyond Top-8 tray cap is present!
    expect(guard.activeRunIds()).toContain("pocket:task:9");
    expect(guard.snapshot().blocking).toBe(true);

    // Clear pre-start busy flags and test P1-5 24h stale PocketHandoff expiry + auth loss.
    localServerBusy = false;
    driverBusy = false;
    host.ctx.bus.emit("local-server.busy", false);
    host.ctx.bus.emit("driver-update.busy", false);
    // Still held by pocket:task:9.
    expect(guard.activeRunIds()).toEqual(["pocket:task:9"]);

    // Advance 24 hours without updating pocketActivity.remoteObservedAtMs (screen locked).
    nowMs += 24 * 60 * 60 * 1000;
    await guard.reconcileNow();
    // Re-reading stale cache MUST NOT renew lease -> pocket:task:9 expired!
    expect(guard.activeRunIds()).toEqual([]);
    // P2-4: Healthy 75% battery reading during 4s debounce MUST NOT cut short debounce!
    guard.setBatteryReading({ supported: true, onBattery: false, percent: 75 });
    expect(guard.snapshot().blocking).toBe(true);
    expect(guard.snapshot().debouncingRelease).toBe(true);
    vi.advanceTimersByTime(3_999);
    expect(guard.snapshot().blocking).toBe(true);
    vi.advanceTimersByTime(1);
    expect(guard.snapshot().blocking).toBe(false);

    // P1-5: Auth loss clears remote runs immediately even when timestamp is fresh.
    pocketActivity = {
      ...pocketActivity,
      remoteObservedAtMs: nowMs,
      authenticated: false,
    };
    host.ctx.bus.emit("pocket-handoff.updated");
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot().blocking).toBe(false);

    // P1-4: Concurrent 1 waiting + 1 executing daemon operation -> holds lock until executing=0.
    daemonRunning = 2;
    daemonExecuting = 1;
    host.ctx.bus.emit("runtime.executing_activity", 1);
    expect(guard.snapshot().blocking).toBe(true);
    daemonRunning = 1;
    daemonExecuting = 0;
    host.ctx.bus.emit("runtime.executing_activity", 0);
    vi.advanceTimersByTime(4_000);
    expect(guard.snapshot().blocking).toBe(false);

    // P1-6: Full Mode with Unified Gateway listener OFF (running=false) still detects downloading local model!
    gwRunning = false;
    gwModels = [{ id: "qwen3-8b", state: "downloading", activeRequests: 0 }];
    await guard.reconcileNow();
    expect(guard.activeRunIds()).toContain("gateway:model:qwen3-8b");
    expect(guard.snapshot().blocking).toBe(true);
    gwModels = [];
    await guard.reconcileNow();
    vi.advanceTimersByTime(4_000);
    expect(guard.snapshot().blocking).toBe(false);

    // P1-7a: 3.8s gateway-only request locks promptly (<= 1s) and releases within <= 5s after end.
    gwRunning = true;
    gwActiveReqs = 1;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(guard.snapshot().blocking).toBe(true);

    // P1-7b: Single transient probe failure while gateway request is active MUST NOT drop lock!
    gwProbeOk = false;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(guard.snapshot().blocking).toBe(true);
    expect(guard.activeRunIds()).toContain("gateway:req:1");
    gwProbeOk = true;

    // P1-7c: Same-round request->0 while model download starts MUST NOT reset manual pause!
    guard.setTemporaryPause(true);
    expect(guard.snapshot().effectiveState).toBe("paused_manual");
    gwActiveReqs = 0;
    gwModels = [{ id: "qwen3-14b", state: "downloading", activeRequests: 0 }];
    await guard.reconcileNow();
    expect(guard.activeRunIds()).toEqual(["gateway:model:qwen3-14b"]);
    expect(guard.snapshot().temporarilyPaused).toBe(true);
    expect(guard.snapshot().effectiveState).toBe("paused_manual");
    expect(guard.snapshot().blocking).toBe(false);

    // End download -> temporary pause resets cleanly once total merged active runs hit 0.
    gwModels = [];
    await guard.reconcileNow();
    expect(guard.snapshot().temporarilyPaused).toBe(false);
    expect(guard.snapshot().effectiveState).toBe("idle");

    // P1-1: In-memory optional pack download event holds & releases without calling snapshot().
    activePackIds = ["computer-use"];
    for (const cb of packListeners) cb(activePackIds);
    expect(guard.snapshot().blocking).toBe(true);
    expect(optionalSnapshotCalls).toBe(0);
    activePackIds = [];
    for (const cb of packListeners) cb(activePackIds);
    vi.advanceTimersByTime(4_000);
    expect(guard.snapshot().blocking).toBe(false);

    // P2-4: Battery probe race: slow 12% discharging probe resolving AFTER AC plug-in is discarded!
    guard.addActiveRun("battery-race-run", "test");
    expect(guard.snapshot().blocking).toBe(true);
    batteryMode = "deferred";
    const slowProbe = guard.refreshBatteryStatus(true);
    // Plug into AC power BEFORE the stale 12% battery reading resolves.
    currentBattery = { supported: true, onBattery: false, percent: 80 };
    batteryMode = "immediate";
    batteryListener?.(false);
    // Now resolve the stale earlier-epoch probe with 12% onBattery=true!
    pendingBatteryResolve?.({ supported: true, onBattery: true, percent: 12 });
    await slowProbe;
    expect(guard.snapshot().effectiveState).toBe("blocking");
    expect(guard.snapshot().battery.onBattery).toBe(false);

    // P2-2: Explicit Keep Online deduplicates same-level blocker & reports keepOnlineActive honestly.
    const startsBeforeKeepOnline = blocker.startedHistory.length;
    keepOnlineOn = true;
    host.ctx.bus.emit("power.changed");
    // Own same-level blocker released (0 duplicate OS blockers!), snapshot still reports active + keepOnlineActive.
    expect(blocker.active.size).toBe(0);
    expect(blocker.startedHistory.length).toBe(startsBeforeKeepOnline);
    expect(guard.snapshot()).toMatchObject({
      blocking: true,
      blockingMode: "prevent-app-suspension",
      keepOnlineActive: true,
    });
    // Switching to stronger display-sleep acquires its own display blocker.
    guard.updatePreferences({ mode: "prevent-display-sleep" });
    expect(blocker.active.size).toBe(1);
    expect([...blocker.active.values()][0]).toBe("prevent-display-sleep");
    // Pausing releases display blocker and honestly sets keepOnlineActive=true.
    guard.setTemporaryPause(true);
    expect(blocker.active.size).toBe(0);
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      blocking: false,
      keepOnlineActive: true,
    });
    // Resume + switch back to sleep + turn Keep Online off mid-run -> immediately acquires own blocker!
    guard.setTemporaryPause(false);
    guard.updatePreferences({ mode: "prevent-app-suspension" });
    expect(blocker.active.size).toBe(0);
    keepOnlineOn = false;
    host.ctx.bus.emit("power.changed");
    expect(blocker.active.size).toBe(1);

    // P1-2: Confirmed quit forceRelease blocks ALL late events from re-locking!
    guard.forceRelease("prepare_quit");
    expect(blocker.active.size).toBe(0);
    guard.addActiveRun("late-run", "test");
    host.ctx.bus.emit("runtime.executing_activity", 3);
    host.ctx.bus.emit("local-server.busy", true);
    guard.syncRendererActiveRuns(["late-web-run"]);
    await guard.reconcileNow();
    expect(blocker.active.size).toBe(0);
    expect(guard.snapshot().blocking).toBe(false);
    expect(optionalSnapshotCalls).toBe(0);

    await host.stop("quit");
  });

  it("P1-3 & P1-A: prevents ID proliferation when isStarted() throws, reports strongest live blocker mode on downgrade failure, and retries boundedly on module stop()", async () => {
    let nextId = 0;
    const active = new Map<number, PowerAwakeActiveBlockerMode>();
    const failStopRemaining = new Map<number, number>();
    let throwIsStartedAll = false;
    let stopCalls = 0;

    const flakyBlocker = {
      start(mode: PowerAwakeActiveBlockerMode): number {
        nextId += 1;
        active.set(nextId, mode);
        return nextId;
      },
      stop(id: number): void {
        stopCalls += 1;
        const left = failStopRemaining.get(id) ?? 0;
        if (left > 0) {
          failStopRemaining.set(id, left - 1);
          throw new Error(`stop failure for ${String(id)}`);
        }
        active.delete(id);
      },
      isStarted(id: number): boolean {
        if (throwIsStartedAll) {
          throw new Error(`persistent isStarted error for ${String(id)}`);
        }
        return active.has(id);
      },
    };

    const makeGuardHost = () => {
      const guard = new PowerAwakeLingerxModule({
        host: { blocker: flakyBlocker },
        releaseDebounceMs: 0,
        reconcileIntervalMs: 0,
      });
      const host = testHost([
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          modelInvokes: () => 0,
        } as never,
        guard,
      ]);
      return { guard, host };
    };

    const { guard, host } = makeGuardHost();
    await host.start();

    // Case 1 (P1-A): Persistent isStarted() throw on same-mode blocker across start + 5 reconciles
    // MUST reuse ID 1 (zero ID proliferation, zero spurious stop() calls!).
    throwIsStartedAll = true;
    guard.addActiveRun("run-1", "test");
    expect(active.size).toBe(1);
    expect(nextId).toBe(1);
    for (let i = 0; i < 5; i += 1) {
      await guard.reconcileNow();
    }
    expect(active.size).toBe(1);
    expect(nextId).toBe(1);
    expect(stopCalls).toBe(0);
    expect(guard.snapshot().blocking).toBe(true);
    throwIsStartedAll = false;

    // Case 2: Mode switched to "off" while stop(1) throws -> honestly reports blocking=true, retry releases ID 1!
    failStopRemaining.set(1, 1);
    guard.updatePreferences({ mode: "off" });
    expect(active.has(1)).toBe(true);
    expect(guard.snapshot().blocking).toBe(true);
    await guard.reconcileNow();
    expect(active.has(1)).toBe(false);
    expect(guard.snapshot().blocking).toBe(false);

    // Case 3 (P1-A): Downgrading prevent-display-sleep (ID 2) -> prevent-app-suspension (ID 3)
    // when stop(2) fails MUST honestly report the stronger "prevent-display-sleep" mode until ID 2 stops!
    guard.updatePreferences({ mode: "prevent-display-sleep" });
    expect(active.get(2)).toBe("prevent-display-sleep");
    failStopRemaining.set(2, 1);
    guard.updatePreferences({ mode: "prevent-app-suspension" });
    expect(active.get(2)).toBe("prevent-display-sleep");
    expect(active.get(3)).toBe("prevent-app-suspension");
    expect(guard.snapshot()).toMatchObject({
      blocking: true,
      blockingMode: "prevent-display-sleep",
    });
    await guard.reconcileNow();
    expect(active.has(2)).toBe(false);
    expect(active.get(3)).toBe("prevent-app-suspension");
    expect(guard.snapshot()).toMatchObject({
      blocking: true,
      blockingMode: "prevent-app-suspension",
    });

    // Case 4 (P1-A): Module stop() with a single transient stop(3) throw MUST retry boundedly and
    // clean up ID 3 WITHOUT leaving an orphan lock or needing external forceRelease()!
    failStopRemaining.set(3, 1);
    await host.stop("quit");
    expect(active.size).toBe(0);
    expect(guard.snapshot().blocking).toBe(false);

    // Case 5 (P1-A): Persistent stop() throw across all 3 bounded attempts in stop() stays bounded,
    // keeps ID 4 tracked (honest blocking=true), and cleans up when forceRelease() runs after recovery.
    const second = makeGuardHost();
    await second.host.start();
    second.guard.addActiveRun("run-2", "test");
    expect(active.has(4)).toBe(true);
    const stopsBefore = stopCalls;
    failStopRemaining.set(4, 3);
    await second.host.stop("quit");
    expect(stopCalls - stopsBefore).toBe(3);
    expect(active.has(4)).toBe(true);
    expect(second.guard.snapshot().blocking).toBe(true);
    second.guard.forceRelease("process_exit");
    expect(active.size).toBe(0);
    expect(second.guard.snapshot().blocking).toBe(false);
  });

  it("P2-5: rejects missing Windows/Linux battery percentages and excludes Linux peripheral Device batteries", async () => {
    expect(parseWindowsBattery("1|")).toEqual({
      supported: false,
      onBattery: false,
      percent: null,
    });
    expect(parseWindowsBattery("1|   \r\n")).toEqual({
      supported: false,
      onBattery: false,
      percent: null,
    });

    // Linux empty capacity file must NOT resolve to 0%.
    const emptyDir = tempDirectory();
    const emptyBat = path.join(emptyDir, "BAT0");
    mkdirSync(emptyBat, { recursive: true });
    writeFileSync(path.join(emptyBat, "type"), "Battery\n");
    writeFileSync(path.join(emptyBat, "capacity"), "\n");
    writeFileSync(path.join(emptyBat, "status"), "Discharging\n");
    expect(await readLinuxBatteryStatus(emptyDir)).toEqual({
      supported: false,
      onBattery: false,
      percent: null,
    });

    // Linux 10% system battery + 90% Bluetooth mouse (scope=Device) -> reports 10%, NOT 50%!
    const mixedDir = tempDirectory();
    const sysBat = path.join(mixedDir, "BAT0");
    mkdirSync(sysBat, { recursive: true });
    writeFileSync(path.join(sysBat, "type"), "Battery\n");
    writeFileSync(path.join(sysBat, "scope"), "System\n");
    writeFileSync(path.join(sysBat, "capacity"), "10\n");
    writeFileSync(path.join(sysBat, "status"), "Discharging\n");

    const mouseBat = path.join(mixedDir, "hidpp_battery_0");
    mkdirSync(mouseBat, { recursive: true });
    writeFileSync(path.join(mouseBat, "type"), "Battery\n");
    writeFileSync(path.join(mouseBat, "scope"), "Device\n");
    writeFileSync(path.join(mouseBat, "capacity"), "90\n");
    writeFileSync(path.join(mouseBat, "status"), "Discharging\n");

    expect(await readLinuxBatteryStatus(mixedDir)).toEqual({
      supported: true,
      onBattery: true,
      percent: 10,
    });
  });

  it("P2-3: isolates WebContents leases across window replacements and detaches old listeners without clobbering new runs", async () => {
    const h = await createHarness({ releaseDebounceMs: 0 });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();

    const makeFakeContents = () => {
      const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
      return {
        listeners,
        on(event: string, fn: (...args: unknown[]) => void) {
          let set = listeners.get(event);
          if (!set) {
            set = new Set();
            listeners.set(event, set);
          }
          set.add(fn);
        },
        off(event: string, fn: (...args: unknown[]) => void) {
          listeners.get(event)?.delete(fn);
        },
        emit(event: string) {
          for (const fn of [...(listeners.get(event) ?? [])]) fn();
        },
        listenerCount() {
          let total = 0;
          for (const set of listeners.values()) total += set.size;
          return total;
        },
      };
    };

    const windowA = makeFakeContents();
    const windowB = makeFakeContents();
    let currentContents = windowA;

    const off = registerPowerAwakeIpc({
      ctx: h.host.ctx,
      powerAwake: h.guard,
      handleMainFrame: (ch, fn) => handlers.set(ch, fn),
      handleMainOrGateway: (ch, fn) => handlers.set(ch, fn),
      sendToWindowAndGateway: () => {},
      rejectForbiddenKeys,
      getMainWebContents: () => currentContents,
    });

    // Window A syncs active run -> listeners attached on A.
    handlers.get(POWER_AWAKE_IPC.powerAwakeSyncActiveRuns)!([
      "web:room:from-a",
    ]);
    expect(windowA.listenerCount()).toBe(3);
    expect(h.guard.activeRunIds()).toEqual(["web:room:from-a"]);

    // Window B replaces Window A -> Window A listeners detached immediately!
    currentContents = windowB;
    handlers.get(POWER_AWAKE_IPC.powerAwakeSyncActiveRuns)!([
      "web:room:from-b",
    ]);
    expect(windowA.listenerCount()).toBe(0);
    expect(windowB.listenerCount()).toBe(3);
    expect(h.guard.activeRunIds()).toEqual(["web:room:from-b"]);

    // Stale late destroyed event on Window A must NOT clear Window B's active runs!
    windowA.emit("destroyed");
    expect(h.guard.activeRunIds()).toEqual(["web:room:from-b"]);
    expect(h.guard.snapshot().blocking).toBe(true);

    // Destroying active Window B clears runs and detaches Window B's listeners.
    windowB.emit("destroyed");
    expect(windowB.listenerCount()).toBe(0);
    expect(h.guard.activeRunIds()).toEqual([]);
    expect(h.guard.snapshot().blocking).toBe(false);

    off();
    await h.host.stop("quit");
  });

  it("P1-2: preserves guard lock & reconcile timer when busy quit is cancelled, and releases only on confirmed prepareQuit", async () => {
    const h = await createHarness({
      reconcileIntervalMs: 5_000,
      releaseDebounceMs: 4_000,
    });
    h.guard.addActiveRun("busy-task", "test");
    expect(h.guard.snapshot().blocking).toBe(true);

    let confirmAnswer = false;
    const exitApp = vi.fn();
    let appQuitRequested = false;
    const quitGuard = createQuitGuard({
      isBusy: () => true,
      isAutomaticQuit: () => false,
      confirmBusyQuit: async () => confirmAnswer,
      prepareQuit: () => {
        h.guard.forceRelease("prepare_quit");
        return "quit";
      },
      stopHost: async () => {},
      requestAppQuit: () => {
        appQuitRequested = true;
        quitGuard.handleBeforeQuit({ preventDefault: () => {} });
      },
      relaunchIfNeeded: () => {},
      exitApp,
    });

    // User triggers Cmd+Q -> cancels confirmation dialog -> guard MUST keep blocking!
    quitGuard.handleBeforeQuit({ preventDefault: () => {} });
    await Promise.resolve();
    await Promise.resolve();
    expect(appQuitRequested).toBe(false);
    expect(h.guard.snapshot().blocking).toBe(true);
    expect(h.blocker.active.size).toBe(1);
    // Guard continues tracking new runs after cancelled quit!
    h.guard.addActiveRun("post-cancel-task", "test");
    expect(h.guard.activeRunIds()).toContain("post-cancel-task");

    // Now user confirms quit -> prepareQuit calls forceRelease -> blocker released & late events ignored!
    confirmAnswer = true;
    await quitGuard.requestQuit();
    expect(appQuitRequested).toBe(true);
    expect(h.blocker.active.size).toBe(0);
    h.guard.addActiveRun("late-during-quit", "test");
    expect(h.blocker.active.size).toBe(0);

    await h.host.stop("quit");
  });

  it("P1-5: PocketHandoffModule.powerAwakeActivity() exposes 9th running task past Top-8 waiting_for_approval cap and clears on 401 auth loss", async () => {
    let authStatus = 200;
    const waitingTasks = Array.from({ length: 8 }, (_, idx) => ({
      task_id: `wait-${String(idx + 1)}`,
      title: `Wait ${String(idx + 1)}`,
      status: "waiting_for_approval",
      origin_room_id: `room-wait-${String(idx + 1)}`,
    }));
    const runningTask9 = {
      task_id: "run-9",
      title: "Active 9th task",
      status: "running",
      origin_room_id: "room-run-9",
    };

    let nowMs = 1_700_000_000_000;
    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      now: () => nowMs,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
      fetcher: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (authStatus !== 200) {
          return new Response("{}", { status: authStatus });
        }
        if (url.includes("/room-activity")) {
          return new Response(
            JSON.stringify({
              running_room_ids: ["room-run-9"],
              running_tasks: [...waitingTasks, runningTask9],
              failed_rooms: [],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/rooms/room-run-9/background-tasks")) {
          return new Response(
            JSON.stringify({
              items: [{ id: "run-9", status: "running" }],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
      },
    });

    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
      ],
      { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
    );

    await host.start();
    await pocket.refreshNow();

    // Even with 8 waiting_for_approval tasks occupying Top-8 tray slots, 9th running task is exposed!
    const snap1 = pocket.powerAwakeActivity();
    expect(snap1.authenticated).toBe(true);
    expect(snap1.remoteObservedAtMs).toBe(nowMs);
    expect(snap1.remoteActiveRunIds).toContain("task:run-9");
    expect(snap1.remoteActiveRunIds.some((id) => id.includes("wait-"))).toBe(
      false,
    );

    // 401 auth loss clears remote active runs immediately!
    authStatus = 401;
    nowMs += 10_000;
    await pocket.refreshNow();
    const snap2 = pocket.powerAwakeActivity();
    expect(snap2.authenticated).toBe(false);
    expect(snap2.remoteActiveRunIds).toEqual([]);
    expect(snap2.remoteObservedAtMs).toBeUndefined();

    await host.stop("quit");
  });

  it("P1-D: ignores room-level running_room_ids lamps while holding lock for concurrent executing task alongside waiting task in the same room", async () => {
    const blocker = createFakeBlocker();
    let nowMs = 1_700_000_000_000;
    let roomActivityPayload: Record<string, unknown> = {
      running_room_ids: ["room-question-only"],
      running_tasks: [],
      failed_rooms: [],
    };

    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      now: () => nowMs,
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
      fetcher: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/room-activity")) {
          return new Response(JSON.stringify(roomActivityPayload), {
            status: 200,
          });
        }
        if (url.includes("/rooms/room-shared/background-tasks")) {
          return new Response(
            JSON.stringify({
              items: [
                { id: "t-wait", status: "waiting_for_approval" },
                { id: "t-exec", status: "running" },
                { id: "t-queued", status: "queued" },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
      },
    });

    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
      now: () => nowMs,
    });

    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 1,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
        guard,
      ],
      { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
    );

    await host.start();
    await pocket.refreshNow();
    await guard.reconcileNow();

    // 1. executing=0, running_tasks=[], running_room_ids=['room-question-only'] MUST NOT lock!
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot().blocking).toBe(false);
    expect(blocker.active.size).toBe(0);

    // 2. Same room has 1 waiting_for_approval + 1 running + 1 queued -> holds lock for t-exec only!
    nowMs += 5_000;
    roomActivityPayload = {
      running_room_ids: ["room-shared"],
      running_tasks: [
        {
          task_id: "t-wait",
          title: "Waiting task",
          status: "waiting_for_approval",
          origin_room_id: "room-shared",
        },
        {
          task_id: "t-exec",
          title: "Running task",
          status: "running",
          origin_room_id: "room-shared",
        },
        {
          task_id: "t-queued",
          title: "Queued task",
          status: "queued",
          origin_room_id: "room-shared",
        },
      ],
      failed_rooms: [],
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(guard.activeRunIds()).toEqual(["task:t-exec"]);
    expect(guard.snapshot().blocking).toBe(true);

    // 3. Running task completes while waiting task + room lamp remain -> releases lock!
    nowMs += 5_000;
    roomActivityPayload = {
      running_room_ids: ["room-shared"],
      running_tasks: [
        {
          task_id: "t-wait",
          title: "Waiting task",
          status: "waiting_for_approval",
          origin_room_id: "room-shared",
        },
      ],
      failed_rooms: [],
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot().blocking).toBe(false);
    expect(blocker.active.size).toBe(0);

    await host.stop("quit");
  });

  it("P1-F: real ComputerDaemonModule emits coherent status frames so same-frame gateway->model and op->model handoffs never reset paused_manual", async () => {
    const dir = tempDirectory();
    const credentials = new CredentialStore(path.join(dir, "credential.json"));
    credentials.write({
      computerId: "cmp-1",
      gatewayUrl: "wss://linger.example/v1/runner-gateway",
      token: "sr1.test-credential-0123456789abcdefghij",
    });

    const lines: ((line: string) => void)[] = [];
    const exits: ((code: number | null, reason?: string) => void)[] = [];
    const fakeChild: DaemonChild = {
      mode: "stdio",
      onExit(cb) {
        exits.push(cb);
      },
      onLine(cb) {
        lines.push(cb);
      },
      write() {},
      stop() {
        for (const cb of exits.splice(0)) cb(0);
      },
      kill() {},
    };
    const emitStatusFrame = (extra: Record<string, unknown>) => {
      const payload = JSON.stringify({
        type: "status",
        gateway_state: "connected",
        active_operations: 0,
        executing_operations: 0,
        active_model_invokes: 0,
        active_gateway_requests: 0,
        local_model_busy_ids: [],
        ...extra,
      });
      for (const cb of lines) cb(payload);
    };

    const daemon = new ComputerDaemonModule({
      spawn: () => fakeChild,
      credentials,
      directory: path.join(dir, "computer"),
      env: { HOME: dir },
      stopGraceMs: 50,
      killFallbackMs: 50,
    });
    const blocker = createFakeBlocker();
    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
    });
    const host = testHost(
      [stubModule("Config"), stubModule("WorkspaceGrants"), daemon, guard],
      {
        computerId: "cmp-1",
        tenantId: "tenant-1",
        displayName: "Demo Mac",
        workspaceGrants: [
          {
            grantId: "g-1",
            path: dir,
            label: "Work",
            access: "read_write",
            createdAt: "2026-12-01T00:00:00Z",
          },
        ],
      },
    );

    await host.start();

    // Frame 1: Gateway request active -> locks -> user clicks temporary pause.
    emitStatusFrame({ active_gateway_requests: 1, local_model_busy_ids: [] });
    expect(guard.snapshot().effectiveState).toBe("blocking");
    guard.setTemporaryPause(true);
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      blocking: false,
    });
    expect(blocker.active.size).toBe(0);

    // Frame 2 (same frame): gateway 1->0 AND local model []->["qwen3-14b"] MUST NOT reset paused_manual!
    emitStatusFrame({
      active_gateway_requests: 0,
      local_model_busy_ids: ["qwen3-14b"],
    });
    expect(guard.activeRunIds()).toEqual(["gateway:model:qwen3-14b"]);
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      blocking: false,
    });
    expect(blocker.active.size).toBe(0);

    // Frame 3 (same frame): local model ["qwen3-14b"]->[] AND executing_operations 0->1 -> STILL paused_manual!
    emitStatusFrame({
      active_operations: 1,
      executing_operations: 1,
      local_model_busy_ids: [],
    });
    expect(guard.activeRunIds()).toEqual(["daemon:op:1"]);
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      blocking: false,
    });

    // Frame 4 (same frame): executing_operations 1->0 AND local model []->["qwen3-14b"] -> STILL paused_manual!
    emitStatusFrame({
      active_operations: 0,
      executing_operations: 0,
      local_model_busy_ids: ["qwen3-14b"],
    });
    expect(guard.activeRunIds()).toEqual(["gateway:model:qwen3-14b"]);
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      blocking: false,
    });
    expect(blocker.active.size).toBe(0);

    // Frame 5: All sources truly 0 -> manual pause resets cleanly to idle!
    emitStatusFrame({
      active_operations: 0,
      executing_operations: 0,
      active_gateway_requests: 0,
      local_model_busy_ids: [],
    });
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "idle",
      temporarilyPaused: false,
      blocking: false,
    });

    await host.stop("quit");
  });

  it("P2-A: skips local Unified Gateway HTTP GET probes across 6 consecutive reconcileNow() calls when mode is off or modern daemon pushes complete fields", async () => {
    let probeStatusCalls = 0;
    let probeModelsCalls = 0;
    const fakeGateway = {
      probeStatus: async () => {
        probeStatusCalls += 1;
        return {
          ok: true as const,
          status: {
            running: true,
            daemonReachable: true,
            activeRequests: 0,
          },
        };
      },
      getStatus: async () => {
        probeStatusCalls += 1;
        return { running: true, daemonReachable: true, activeRequests: 0 };
      },
      probeModels: async () => {
        probeModelsCalls += 1;
        return { ok: true as const, models: [] };
      },
      listModels: async () => {
        probeModelsCalls += 1;
        return [];
      },
    };

    // Case 1: mode === "off" -> 0 HTTP GETs across start + 6 consecutive reconcileNow() calls.
    const guardOff = new PowerAwakeLingerxModule({
      host: { blocker: createFakeBlocker().api },
      reconcileIntervalMs: 0,
      gatewayPollIntervalMs: 0,
      unifiedGateway: fakeGateway as never,
    });
    const hostOff = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          modelInvokes: () => 0,
        } as never,
        guardOff,
      ],
      { powerAwake: { mode: "off", pauseOnLowBattery: true } },
    );
    await hostOff.start();
    for (let i = 0; i < 6; i += 1) {
      await guardOff.reconcileNow();
    }
    expect(probeStatusCalls).toBe(0);
    expect(probeModelsCalls).toBe(0);
    await hostOff.stop("quit");

    // Case 2: mode === "prevent-app-suspension" with modern daemon pushing gateway + local_model_busy_ids -> 0 HTTP GETs!
    const guardModern = new PowerAwakeLingerxModule({
      host: { blocker: createFakeBlocker().api },
      reconcileIntervalMs: 0,
      gatewayPollIntervalMs: 0,
      unifiedGateway: fakeGateway as never,
    });
    const hostModern = testHost([
      stubModule("Config"),
      {
        ...stubModule("ComputerDaemon"),
        running: () => 0,
        executingOperations: () => 0,
        reportsExecutingOperations: () => true,
        modelInvokes: () => 0,
        gatewayActiveRequests: () => 0,
        localModelBusyIds: () => [],
      } as never,
      guardModern,
    ]);
    await hostModern.start();
    for (let i = 0; i < 6; i += 1) {
      await guardModern.reconcileNow();
    }
    expect(probeStatusCalls).toBe(0);
    expect(probeModelsCalls).toBe(0);
    await hostModern.stop("quit");
  });

  it("P2-C: modern daemon authoritative local_model_busy_ids supersedes stale Web local-model-download cache while preserving non-model Web tasks and legacy daemon fallback", async () => {
    vi.useFakeTimers();

    // Case 1: Modern daemon reports localModelBusyIds -> stale Web cache cannot keep lock alive!
    let busyModels: string[] = ["qwen3-14b"];
    const blockerModern = createFakeBlocker();
    const guardModern = new PowerAwakeLingerxModule({
      host: { blocker: blockerModern.api },
      releaseDebounceMs: 4_000,
      reconcileIntervalMs: 0,
    });
    const hostModern = testHost([
      stubModule("Config"),
      {
        ...stubModule("ComputerDaemon"),
        running: () => 0,
        executingOperations: () => 0,
        reportsExecutingOperations: () => true,
        modelInvokes: () => 0,
        gatewayActiveRequests: () => 0,
        localModelBusyIds: () => busyModels,
      } as never,
      guardModern,
    ]);
    await hostModern.start();
    expect(guardModern.snapshot().blocking).toBe(true);

    // Web also reports cached download -> ignored because modern daemon is authoritative.
    guardModern.syncRendererActiveRuns(["local-model-download:qwen3-14b"]);
    expect(guardModern.activeRunIds()).toEqual(["gateway:model:qwen3-14b"]);

    // Daemon clears local_model_busy_ids -> Web heartbeats stale cache again -> STILL releases after 4s!
    busyModels = [];
    hostModern.ctx.bus.emit("runtime.activity_frame", {
      running: 0,
      executing: 0,
      modelInvokes: 0,
      gatewayActiveRequests: 0,
      localModelBusyIds: [],
    });
    guardModern.syncRendererActiveRuns(["local-model-download:qwen3-14b"]);
    expect(guardModern.activeRunIds()).toEqual([]);
    vi.advanceTimersByTime(4_000);
    expect(guardModern.snapshot().blocking).toBe(false);
    expect(blockerModern.active.size).toBe(0);

    // Non-model Web task sent alongside stale local-model-download IS still honored.
    guardModern.syncRendererActiveRuns([
      "task:cloud-1",
      "local-model-download:qwen3-14b",
    ]);
    expect(guardModern.activeRunIds()).toEqual(["task:cloud-1"]);
    expect(guardModern.snapshot().blocking).toBe(true);
    await hostModern.stop("quit");

    // Case 2: Legacy daemon (no localModelBusyIds) still accepts Web local-model-download fallback!
    const blockerLegacy = createFakeBlocker();
    const guardLegacy = new PowerAwakeLingerxModule({
      host: { blocker: blockerLegacy.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
    });
    const hostLegacy = testHost([
      stubModule("Config"),
      {
        ...stubModule("ComputerDaemon"),
        running: () => 0,
        modelInvokes: () => 0,
      } as never,
      guardLegacy,
    ]);
    await hostLegacy.start();
    guardLegacy.syncRendererActiveRuns(["local-model-download:qwen3-14b"]);
    expect(guardLegacy.activeRunIds()).toEqual([
      "local-model-download:qwen3-14b",
    ]);
    expect(guardLegacy.snapshot().blocking).toBe(true);
    await hostLegacy.stop("quit");
  });

  it("R3 P1-2 & R3 P2-3: excludes queued/pending/yielded/waiting_background tasks reported as running by room-activity and rejects malformed statusless payloads", async () => {
    const blocker = createFakeBlocker();
    let nowMs = 1_700_000_000_000;
    let backgroundTasksByRoom: Record<
      string,
      { readonly status: number; readonly body: unknown }
    > = {
      "room-q": {
        status: 200,
        body: {
          items: [
            { id: "queued-example", status: "queued", queue_ahead: 1 },
            { id: "pending-example", status: "pending" },
            { id: "yielded-example", status: "yielded", queue_ahead: 2 },
            { id: "bg-wait-example", status: "waiting_background" },
          ],
        },
      },
    };
    let roomActivityPayload: Record<string, unknown> = {
      running_room_ids: ["room-q"],
      running_tasks: [
        // Exact TeamHub room_control.go projection: queued/pending tasks carry status="running" here.
        {
          task_id: "queued-example",
          title: "Queued task",
          status: "running",
          origin_room_id: "room-q",
        },
        {
          task_id: "pending-example",
          title: "Pending task",
          status: "running",
          origin_room_id: "room-q",
        },
        {
          task_id: "yielded-example",
          title: "Yielded task",
          status: "running",
          origin_room_id: "room-q",
        },
        {
          task_id: "bg-wait-example",
          title: "Waiting background task",
          status: "running",
          origin_room_id: "room-q",
        },
      ],
      failed_rooms: [],
    };

    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      now: () => nowMs,
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
      fetcher: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/room-activity")) {
          return new Response(JSON.stringify(roomActivityPayload), {
            status: 200,
          });
        }
        const bgMatch = /\/v0\/rooms\/([^/]+)\/background-tasks/.exec(url);
        if (bgMatch) {
          const roomId = decodeURIComponent(bgMatch[1]!);
          const entry = backgroundTasksByRoom[roomId];
          if (entry) {
            return new Response(JSON.stringify(entry.body), {
              status: entry.status,
            });
          }
          return new Response("{}", { status: 404 });
        }
        return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
      },
    });

    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
      now: () => nowMs,
    });

    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
        guard,
      ],
      { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
    );

    await host.start();
    await pocket.refreshNow();
    await guard.reconcileNow();

    // 1. Queued / pending / yielded / waiting_background tasks MUST NOT hold a sleep lock!
    expect(pocket.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot().blocking).toBe(false);
    expect(blocker.active.size).toBe(0);

    // 2. Real executing task ("running") alongside queued task -> holds lock ONLY for the running task!
    nowMs += 5_000;
    roomActivityPayload = {
      running_room_ids: ["room-q", "room-e"],
      running_tasks: [
        {
          task_id: "queued-example",
          title: "Queued task",
          status: "running",
          origin_room_id: "room-q",
        },
        {
          task_id: "exec-example",
          title: "Executing task",
          status: "running",
          origin_room_id: "room-e",
          assignee_room_id: "room-dm-agent",
        },
      ],
      failed_rooms: [],
    };
    backgroundTasksByRoom = {
      ...backgroundTasksByRoom,
      "room-e": {
        status: 200,
        body: { items: [{ id: "exec-example", status: "running" }] },
      },
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(guard.activeRunIds()).toEqual(["task:exec-example"]);
    expect(guard.snapshot().blocking).toBe(true);

    // 3. R3 P2-3: Malformed payloads missing status or with non-string status MUST NOT lock
    // even when /background-tasks returns 200 running for those task IDs.
    nowMs += 5_000;
    roomActivityPayload = {
      running_room_ids: ["room-malformed"],
      running_tasks: [
        {
          task_id: "malformed-missing-status",
          origin_room_id: "room-malformed",
        },
        {
          task_id: "malformed-number-status",
          origin_room_id: "room-malformed",
          status: 123,
        },
      ],
      failed_rooms: [],
    };
    backgroundTasksByRoom = {
      "room-malformed": {
        status: 200,
        body: {
          items: [
            { id: "malformed-missing-status", status: "running" },
            { id: "malformed-number-status", status: "running" },
          ],
        },
      },
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(pocket.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot().blocking).toBe(false);
    expect(blocker.active.size).toBe(0);

    await host.stop("quit");
  });

  it("R4 P1-2: refuses 404 and 501 /background-tasks fallback for queued candidates and clears previously verified rooms on 404", async () => {
    const blocker = createFakeBlocker();
    let nowMs = 1_700_000_000_000;
    const roomActivityPayload: Record<string, unknown> = {
      running_room_ids: ["room-404", "room-501"],
      running_tasks: [
        {
          task_id: "queued-404",
          title: "Queued 404",
          status: "running",
          origin_room_id: "room-404",
        },
        {
          task_id: "queued-501",
          title: "Queued 501",
          status: "running",
          origin_room_id: "room-501",
        },
      ],
      failed_rooms: [],
    };
    let statusByRoom: Record<string, { status: number; body?: unknown }> = {
      "room-404": { status: 404, body: { error: "not_found" } },
      "room-501": { status: 501, body: { error: "not_implemented" } },
    };

    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      now: () => nowMs,
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
      fetcher: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/room-activity")) {
          return new Response(JSON.stringify(roomActivityPayload), {
            status: 200,
          });
        }
        const match = /\/v0\/rooms\/([^/]+)\/background-tasks/.exec(url);
        if (match) {
          const roomId = decodeURIComponent(match[1]!);
          const resp = statusByRoom[roomId] ?? { status: 404 };
          return new Response(JSON.stringify(resp.body ?? {}), {
            status: resp.status,
          });
        }
        return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
      },
    });

    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
      now: () => nowMs,
    });

    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
        guard,
      ],
      { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
    );

    await host.start();
    await pocket.refreshNow();
    await guard.reconcileNow();

    // 1. Both 404 and 501 MUST NOT lock on coarse running status!
    expect(pocket.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot().blocking).toBe(false);
    expect(blocker.active.size).toBe(0);

    // 2. Previously verified running task whose room later returns 404 (access revoked) clears immediately!
    nowMs += 5_000;
    statusByRoom = {
      "room-404": {
        status: 200,
        body: { items: [{ id: "queued-404", status: "running" }] },
      },
      "room-501": { status: 501 },
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(guard.activeRunIds()).toEqual(["task:queued-404"]);
    expect(guard.snapshot().blocking).toBe(true);

    nowMs += 5_000;
    statusByRoom = {
      "room-404": { status: 404 },
      "room-501": { status: 501 },
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(pocket.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot().blocking).toBe(false);
    expect(blocker.active.size).toBe(0);

    await host.stop("quit");
  });

  it("R4 P1-3: verifies all 9 candidate rooms with bounded concurrency instead of truncating at 8", async () => {
    const blocker = createFakeBlocker();
    const nowMs = 1_700_000_000_000;
    const requestedRooms = new Set<string>();
    let inFlight = 0;
    let maxConcurrent = 0;

    const runningTasks = Array.from({ length: 9 }, (_, idx) => ({
      task_id: `t-${String(idx + 1)}`,
      title: `Task ${String(idx + 1)}`,
      status: "running",
      origin_room_id: `room-${String(idx + 1)}`,
    }));

    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      now: () => nowMs,
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
      fetcher: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/room-activity")) {
          return new Response(
            JSON.stringify({
              running_room_ids: runningTasks.map((t) => t.origin_room_id),
              running_tasks: runningTasks,
              failed_rooms: [],
            }),
            { status: 200 },
          );
        }
        const match = /\/v0\/rooms\/([^/]+)\/background-tasks/.exec(url);
        if (match) {
          const roomId = decodeURIComponent(match[1]!);
          requestedRooms.add(roomId);
          inFlight += 1;
          maxConcurrent = Math.max(maxConcurrent, inFlight);
          await new Promise((resolve) => setTimeout(resolve, 5));
          inFlight -= 1;
          const idx = Number(roomId.replace("room-", ""));
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: `t-${String(idx)}`,
                  status: idx === 9 ? "running" : "queued",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
      },
    });

    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
      now: () => nowMs,
    });

    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
        guard,
      ],
      { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
    );

    await host.start();
    await pocket.refreshNow();
    await guard.reconcileNow();

    // All 9 rooms must be verified with bounded concurrency (<= 4), finding room-9's sole running task!
    expect(requestedRooms.size).toBe(9);
    expect(requestedRooms.has("room-9")).toBe(true);
    expect(maxConcurrent).toBeLessThanOrEqual(4);
    expect(guard.activeRunIds()).toEqual(["task:t-9"]);
    expect(guard.snapshot().blocking).toBe(true);
    expect(blocker.active.size).toBe(1);

    await host.stop("quit");
  });

  it("R4 P1-4: sends zero /background-tasks GETs on remote servers or when Power Awake mode is off, and refreshes locally on off -> on", async () => {
    const runScenario = async (options: {
      readonly serverUrl: string;
      readonly initialMode: "off" | "prevent-app-suspension";
    }) => {
      const blocker = createFakeBlocker();
      let nowMs = 1_700_000_000_000;
      const bgTaskRequests: string[] = [];
      const runningTasks = Array.from({ length: 9 }, (_, idx) => ({
        task_id: `t-${String(idx + 1)}`,
        title: `Task ${String(idx + 1)}`,
        status: "running",
        origin_room_id: `room-${String(idx + 1)}`,
      }));

      const pocket = new PocketHandoffModule({
        screenLock: { onLockChange: () => () => {} },
        sessionCookie: async () => "linger_session=test",
        now: () => nowMs,
        pollIntervalMs: 0,
        minRefreshGapMs: 0,
        readHerdrActivity: async () => ({
          available: false,
          workingCount: 0,
          blockedCount: 0,
        }),
        fetcher: async (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.includes("/room-activity")) {
            return new Response(
              JSON.stringify({
                running_room_ids: runningTasks.map((t) => t.origin_room_id),
                running_tasks: runningTasks,
                failed_rooms: [],
              }),
              { status: 200 },
            );
          }
          if (url.includes("/background-tasks")) {
            bgTaskRequests.push(url);
            const match = /\/v0\/rooms\/([^/]+)\/background-tasks/.exec(url);
            const roomId = match ? decodeURIComponent(match[1]!) : "";
            const idx = Number(roomId.replace("room-", ""));
            return new Response(
              JSON.stringify({
                items: [
                  {
                    id: `t-${String(idx)}`,
                    status: idx === 1 ? "running" : "queued",
                  },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ decisions: [] }), {
            status: 200,
          });
        },
      });

      const guard = new PowerAwakeLingerxModule({
        host: { blocker: blocker.api },
        releaseDebounceMs: 0,
        reconcileIntervalMs: 0,
        now: () => nowMs,
      });

      const host = testHost(
        [
          stubModule("Config"),
          {
            ...stubModule("ComputerDaemon"),
            running: () => 0,
            executingOperations: () => 0,
            reportsExecutingOperations: () => true,
            modelInvokes: () => 0,
            state: () => "ready",
            connection: () => "connected",
          } as never,
          {
            ...stubModule("Status"),
            current: () => ({ tone: "online", label: "Online", running: 0 }),
          } as never,
          stubModule("Language"),
          pocket,
          guard,
        ],
        {
          serverUrl: options.serverUrl,
          tenantId: "tenant-1",
          powerAwake: {
            mode: options.initialMode,
            pauseOnLowBattery: true,
          },
        },
      );

      await host.start();
      await pocket.refreshNow();
      await guard.reconcileNow();
      return {
        host,
        pocket,
        guard,
        blocker,
        bgTaskRequests,
        advance: (ms: number) => {
          nowMs += ms;
        },
      };
    };

    // 1. Remote non-loopback server + 9 candidate rooms -> ZERO /background-tasks GETs!
    const remote = await runScenario({
      serverUrl: "https://teamhub.example.com",
      initialMode: "prevent-app-suspension",
    });
    expect(remote.bgTaskRequests).toEqual([]);
    expect(remote.guard.activeRunIds()).toEqual([]);
    expect(remote.guard.snapshot().blocking).toBe(false);
    // Even toggling off -> on on a remote server MUST issue zero /background-tasks GETs!
    remote.guard.updatePreferences({ mode: "off" });
    remote.guard.updatePreferences({ mode: "prevent-app-suspension" });
    await new Promise((r) => setTimeout(r, 10));
    expect(remote.bgTaskRequests).toEqual([]);
    await remote.host.stop("quit");

    // 2. Local loopback server + Power Awake mode === "off" -> ZERO /background-tasks GETs!
    const localOff = await runScenario({
      serverUrl: "http://127.0.0.1:8080",
      initialMode: "off",
    });
    expect(localOff.bgTaskRequests).toEqual([]);
    expect(localOff.guard.activeRunIds()).toEqual([]);
    expect(localOff.guard.snapshot().blocking).toBe(false);

    // Switching off -> prevent-app-suspension on local loopback triggers local verification & locks!
    localOff.advance(5_000);
    localOff.guard.updatePreferences({ mode: "prevent-app-suspension" });
    await vi.waitFor(() => {
      expect(localOff.bgTaskRequests.length).toBe(9);
      expect(localOff.guard.activeRunIds()).toEqual(["task:t-1"]);
      expect(localOff.guard.snapshot().blocking).toBe(true);
    });

    await localOff.host.stop("quit");
  });

  it("R4 P1-5: preserves paused_manual across transient 503/network errors without renewing expiresAtMs, expires past original TTL, and never locks on initial 503", async () => {
    const blocker = createFakeBlocker();
    let nowMs = 1_700_000_000_000;
    const TTL_MS = 120_000;

    type FetchOutcome =
      | {
          readonly kind: "response";
          readonly status: number;
          readonly body?: unknown;
        }
      | { readonly kind: "throw" };

    let roomActivityOutcome: FetchOutcome = {
      kind: "response",
      status: 200,
      body: {
        running_room_ids: ["room-1"],
        running_tasks: [
          {
            task_id: "sole-task",
            title: "Sole task",
            status: "running",
            origin_room_id: "room-1",
          },
        ],
        failed_rooms: [],
      },
    };
    let bgOutcomeByRoom: Record<string, FetchOutcome> = {
      "room-1": {
        kind: "response",
        status: 503,
        body: { error: "unavailable" },
      },
    };

    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      now: () => nowMs,
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      powerAwakeTaskTtlMs: TTL_MS,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
      fetcher: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/room-activity")) {
          if (roomActivityOutcome.kind === "throw") {
            throw new TypeError("network failure");
          }
          return new Response(JSON.stringify(roomActivityOutcome.body ?? {}), {
            status: roomActivityOutcome.status,
          });
        }
        const match = /\/v0\/rooms\/([^/]+)\/background-tasks/.exec(url);
        if (match) {
          const roomId = decodeURIComponent(match[1]!);
          const outcome = bgOutcomeByRoom[roomId] ?? {
            kind: "response" as const,
            status: 404,
          };
          if (outcome.kind === "throw") {
            throw new TypeError("transient transport error");
          }
          return new Response(JSON.stringify(outcome.body ?? {}), {
            status: outcome.status,
          });
        }
        return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
      },
    });

    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
      pocketActivityMaxAgeMs: TTL_MS,
      now: () => nowMs,
    });

    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
        guard,
      ],
      { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
    );

    await host.start();

    // 1. Initial poll hits 503 -> MUST NOT acquire a lock!
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(pocket.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot().blocking).toBe(false);
    expect(blocker.startedHistory).toHaveLength(0);

    // 2. Task verified running at t0 -> acquires lock once (start count = 1).
    const t0 = nowMs;
    bgOutcomeByRoom = {
      "room-1": {
        kind: "response",
        status: 200,
        body: { items: [{ id: "sole-task", status: "running" }] },
      },
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(guard.activeRunIds()).toEqual(["task:sole-task"]);
    expect(guard.snapshot().effectiveState).toBe("blocking");
    expect(blocker.startedHistory).toHaveLength(1);
    expect(pocket.powerAwakeActivity().remoteActiveEntries).toEqual([
      { id: "task:sole-task", observedAtMs: t0, expiresAtMs: t0 + TTL_MS },
    ]);

    // 3. User manually pauses -> paused_manual.
    guard.setTemporaryPause(true);
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      blocking: false,
    });

    // 4. Transient 503 on /background-tasks -> preserves paused_manual & NEVER renews expiresAtMs!
    nowMs = t0 + 10_000;
    bgOutcomeByRoom = {
      "room-1": { kind: "response", status: 503 },
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      blocking: false,
    });
    expect(pocket.powerAwakeActivity().remoteActiveEntries).toEqual([
      { id: "task:sole-task", observedAtMs: t0, expiresAtMs: t0 + TTL_MS },
    ]);

    // 5. Transient network throw on /background-tasks -> still paused_manual & original expiresAtMs.
    nowMs = t0 + 15_000;
    bgOutcomeByRoom = {
      "room-1": { kind: "throw" },
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(guard.snapshot().effectiveState).toBe("paused_manual");
    expect(pocket.powerAwakeActivity().remoteActiveEntries).toEqual([
      { id: "task:sole-task", observedAtMs: t0, expiresAtMs: t0 + TTL_MS },
    ]);

    // 6. Transient 503 on /room-activity itself -> still paused_manual & original expiresAtMs.
    nowMs = t0 + 20_000;
    const savedRoomActivity = roomActivityOutcome;
    roomActivityOutcome = { kind: "response", status: 503 };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(guard.snapshot().effectiveState).toBe("paused_manual");
    expect(pocket.powerAwakeActivity().remoteActiveEntries).toEqual([
      { id: "task:sole-task", observedAtMs: t0, expiresAtMs: t0 + TTL_MS },
    ]);

    // 7. Recovery to 200 OK with same task running -> stays paused_manual & start count stays 1!
    nowMs = t0 + 25_000;
    const tRecover = nowMs;
    roomActivityOutcome = savedRoomActivity;
    bgOutcomeByRoom = {
      "room-1": {
        kind: "response",
        status: 200,
        body: { items: [{ id: "sole-task", status: "running" }] },
      },
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      blocking: false,
    });
    expect(blocker.active.size).toBe(0);
    expect(blocker.startedHistory).toHaveLength(1);

    // 8. Resume lock -> blocking; sustained 503 past original expiresAtMs releases lock naturally without renewal!
    guard.setTemporaryPause(false);
    expect(guard.snapshot().blocking).toBe(true);
    expect(blocker.startedHistory).toHaveLength(2);

    bgOutcomeByRoom = {
      "room-1": { kind: "response", status: 503 },
    };
    nowMs = tRecover + 60_000;
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(guard.snapshot().blocking).toBe(true);
    expect(pocket.powerAwakeActivity().remoteActiveEntries).toEqual([
      {
        id: "task:sole-task",
        observedAtMs: tRecover,
        expiresAtMs: tRecover + TTL_MS,
      },
    ]);

    // Past original expiresAtMs under sustained 503 -> expires cleanly!
    nowMs = tRecover + TTL_MS + 1;
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(pocket.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot().blocking).toBe(false);
    expect(blocker.active.size).toBe(0);

    // 9. Per-room lease isolation: Room A 200 OK at t+60s MUST NOT renew Room B's 503 lease from t0!
    const tMulti = nowMs + 10_000;
    nowMs = tMulti;
    roomActivityOutcome = {
      kind: "response",
      status: 200,
      body: {
        running_room_ids: ["room-a", "room-b"],
        running_tasks: [
          {
            task_id: "ta",
            title: "Task A",
            status: "running",
            origin_room_id: "room-a",
          },
          {
            task_id: "tb",
            title: "Task B",
            status: "running",
            origin_room_id: "room-b",
          },
        ],
        failed_rooms: [],
      },
    };
    bgOutcomeByRoom = {
      "room-a": {
        kind: "response",
        status: 200,
        body: { items: [{ id: "ta", status: "running" }] },
      },
      "room-b": {
        kind: "response",
        status: 200,
        body: { items: [{ id: "tb", status: "running" }] },
      },
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect([...guard.activeRunIds()].sort()).toEqual(["task:ta", "task:tb"]);

    // At tMulti + 60s: Room A returns 200 OK (renewed to tMulti+180s), Room B returns 503 (stays at tMulti+120s).
    nowMs = tMulti + 60_000;
    bgOutcomeByRoom = {
      "room-a": {
        kind: "response",
        status: 200,
        body: { items: [{ id: "ta", status: "running" }] },
      },
      "room-b": { kind: "response", status: 503 },
    };
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect([...guard.activeRunIds()].sort()).toEqual(["task:ta", "task:tb"]);

    // At tMulti + 120_001: Room B expires even while Room A remains active!
    nowMs = tMulti + TTL_MS + 1;
    await pocket.refreshNow();
    await guard.reconcileNow();
    expect(guard.activeRunIds()).toEqual(["task:ta"]);
    expect(guard.snapshot().blocking).toBe(true);

    await host.stop("quit");
  });

  it("R3 P1-3: discards stale startup in-flight probeModels response after modern daemon takes over so paused_manual is never reset or re-locked", async () => {
    const dir = tempDirectory();
    const credentials = new CredentialStore(path.join(dir, "credential.json"));
    credentials.write({
      computerId: "cmp-1",
      gatewayUrl: "wss://linger.example/v1/runner-gateway",
      token: "sr1.test-credential-0123456789abcdefghij",
    });

    const lines: ((line: string) => void)[] = [];
    const exits: ((code: number | null, reason?: string) => void)[] = [];
    const fakeChild: DaemonChild = {
      mode: "stdio",
      onExit(cb) {
        exits.push(cb);
      },
      onLine(cb) {
        lines.push(cb);
      },
      write() {},
      stop() {
        for (const cb of exits.splice(0)) cb(0);
      },
      kill() {},
    };
    const emitStatusFrame = (extra: Record<string, unknown>) => {
      const payload = JSON.stringify({
        type: "status",
        gateway_state: "connected",
        active_operations: 0,
        executing_operations: 0,
        active_model_invokes: 0,
        active_gateway_requests: 0,
        local_model_busy_ids: [],
        ...extra,
      });
      for (const cb of lines) cb(payload);
    };

    let resolveStartupModels!: (value: {
      readonly ok: true;
      readonly models: readonly [];
    }) => void;
    let probeModelsStarted = false;
    const fakeGateway = {
      probeStatus: async () => ({
        ok: true as const,
        status: {
          running: false,
          daemonReachable: true,
          activeRequests: 0,
        },
      }),
      getStatus: async () => ({
        running: false,
        daemonReachable: true,
        activeRequests: 0,
      }),
      probeModels: () => {
        probeModelsStarted = true;
        return new Promise<{ readonly ok: true; readonly models: readonly [] }>(
          (resolve) => {
            resolveStartupModels = resolve;
          },
        );
      },
      listModels: async () => [],
    };

    const daemon = new ComputerDaemonModule({
      spawn: () => fakeChild,
      credentials,
      directory: path.join(dir, "computer"),
      env: { HOME: dir },
      stopGraceMs: 50,
      killFallbackMs: 50,
    });
    const blocker = createFakeBlocker();
    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
      gatewayPollIntervalMs: 0,
      unifiedGateway: fakeGateway as never,
    });
    const host = testHost(
      [stubModule("Config"), stubModule("WorkspaceGrants"), daemon, guard],
      {
        computerId: "cmp-1",
        tenantId: "tenant-1",
        displayName: "Demo Mac",
        workspaceGrants: [
          {
            grantId: "g-1",
            path: dir,
            label: "Work",
            access: "read_write",
            createdAt: "2026-12-01T00:00:00Z",
          },
        ],
      },
    );

    await host.start();
    await vi.waitFor(() => expect(probeModelsStarted).toBe(true));

    // While startup probeModels is still in-flight:
    // 1. Real ComputerDaemonModule reports gateway activity -> locks once (start count = 1).
    emitStatusFrame({ active_gateway_requests: 1, local_model_busy_ids: [] });
    expect(guard.snapshot().effectiveState).toBe("blocking");
    expect(blocker.startedHistory).toHaveLength(1);

    // 2. User manually pauses stay-awake -> paused_manual.
    guard.setTemporaryPause(true);
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      blocking: false,
    });

    // 3. Same-frame handoff from gateway request -> speech:x model busy -> still paused_manual.
    emitStatusFrame({
      active_gateway_requests: 0,
      local_model_busy_ids: ["speech:x"],
    });
    expect(guard.activeRunIds()).toEqual(["gateway:model:speech:x"]);
    expect(guard.snapshot().effectiveState).toBe("paused_manual");

    // 4. Stale startup probeModels resolves with empty [] -> MUST be discarded!
    resolveStartupModels({ ok: true, models: [] });
    await Promise.resolve();
    await Promise.resolve();
    expect(guard.activeRunIds()).toEqual(["gateway:model:speech:x"]);
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      blocking: false,
    });
    expect(blocker.active.size).toBe(0);
    expect(blocker.startedHistory).toHaveLength(1);

    // 5. Subsequent reconcileNow() MUST keep paused_manual and NEVER re-lock (start count stays 1).
    await guard.reconcileNow();
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "paused_manual",
      temporarilyPaused: true,
      blocking: false,
    });
    expect(blocker.active.size).toBe(0);
    expect(blocker.startedHistory).toHaveLength(1);

    await host.stop("quit");
  });

  it("R3 P2-2: clears legacy-daemon renderer:local-models leases on renderer crash, navigation, and IPC teardown", async () => {
    const h = await createHarness({ releaseDebounceMs: 0 });
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    const fakeContents = {
      on(event: string, fn: (...args: unknown[]) => void) {
        let set = listeners.get(event);
        if (!set) {
          set = new Set();
          listeners.set(event, set);
        }
        set.add(fn);
      },
      off(event: string, fn: (...args: unknown[]) => void) {
        listeners.get(event)?.delete(fn);
      },
      emit(event: string, ...args: unknown[]) {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
      },
    };

    const off = registerPowerAwakeIpc({
      ctx: h.host.ctx,
      powerAwake: h.guard,
      handleMainFrame: (ch, fn) => handlers.set(ch, fn),
      handleMainOrGateway: (ch, fn) => handlers.set(ch, fn),
      sendToWindowAndGateway: () => {},
      rejectForbiddenKeys,
      getMainWebContents: () => fakeContents,
    });

    // Legacy daemon accepts renderer:local-models lease.
    handlers.get(POWER_AWAKE_IPC.powerAwakeSyncActiveRuns)!([
      "local-model-download:m",
    ]);
    expect(h.guard.activeRunIds()).toEqual(["local-model-download:m"]);
    expect(h.guard.snapshot().blocking).toBe(true);

    // 1. Renderer crash clears renderer:local-models immediately!
    fakeContents.emit("render-process-gone");
    expect(h.guard.activeRunIds()).toEqual([]);
    expect(h.guard.snapshot().blocking).toBe(false);

    // 2. Main-frame navigation clears renderer:local-models immediately!
    handlers.get(POWER_AWAKE_IPC.powerAwakeSyncActiveRuns)!([
      "local-model-download:m",
    ]);
    expect(h.guard.snapshot().blocking).toBe(true);
    fakeContents.emit(
      "did-start-navigation",
      {},
      "http://127.0.0.1/",
      false,
      true,
    );
    expect(h.guard.activeRunIds()).toEqual([]);
    expect(h.guard.snapshot().blocking).toBe(false);

    // 3. IPC teardown unregister clears renderer:local-models immediately!
    handlers.get(POWER_AWAKE_IPC.powerAwakeSyncActiveRuns)!([
      "local-model-download:m",
    ]);
    expect(h.guard.snapshot().blocking).toBe(true);
    off();
    expect(h.guard.activeRunIds()).toEqual([]);
    expect(h.guard.snapshot().blocking).toBe(false);

    await h.host.stop("quit");
  });

  it("R5 P1-1a (real loopback HTTP): reads each response body inside its worker slot so 9 slow-body rooms never exceed peak concurrency 4", async () => {
    const runningTasks = Array.from({ length: 9 }, (_, idx) => ({
      task_id: `slow-${String(idx + 1)}`,
      title: `Slow ${String(idx + 1)}`,
      status: "running",
      origin_room_id: `room-${String(idx + 1)}`,
    }));

    let openBodies = 0;
    let maxOpenBodies = 0;
    const requestedRooms = new Set<string>();
    const pendingTimers = new Set<NodeJS.Timeout>();

    const server = http.createServer((req, res) => {
      const pathname = req.url ?? "";
      if (pathname.includes("/room-activity")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            running_room_ids: runningTasks.map((t) => t.origin_room_id),
            running_tasks: runningTasks,
            failed_rooms: [],
          }),
        );
        return;
      }
      const match = /\/v0\/rooms\/([^/]+)\/background-tasks/.exec(pathname);
      if (match) {
        const roomId = decodeURIComponent(match[1]!);
        const idx = Number(roomId.replace("room-", ""));
        requestedRooms.add(roomId);
        openBodies += 1;
        maxOpenBodies = Math.max(maxOpenBodies, openBodies);
        // Flush headers immediately, then delay the body so header-only
        // worker pools would spike to concurrency 9.
        res.writeHead(200, { "content-type": "application/json" });
        res.flushHeaders();
        const timer = setTimeout(() => {
          pendingTimers.delete(timer);
          if (!res.writableEnded && !res.destroyed) {
            res.end(
              JSON.stringify({
                items: [
                  {
                    id: `slow-${String(idx)}`,
                    status: idx === 9 ? "running" : "queued",
                  },
                ],
              }),
            );
          }
          openBodies = Math.max(0, openBodies - 1);
        }, 55);
        pendingTimers.add(timer);
        res.on("close", () => {
          if (!res.writableEnded && pendingTimers.delete(timer)) {
            clearTimeout(timer);
            openBodies = Math.max(0, openBodies - 1);
          }
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decisions: [] }));
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    const serverUrl = `http://127.0.0.1:${String(port)}`;

    const blocker = createFakeBlocker();
    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
    });
    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
    });
    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
        guard,
      ],
      { serverUrl, tenantId: "tenant-1" },
    );

    try {
      await host.start();
      await pocket.refreshNow();
      await guard.reconcileNow();

      expect(requestedRooms.size).toBe(9);
      expect(maxOpenBodies).toBeLessThanOrEqual(4);
      expect(guard.activeRunIds()).toEqual(["task:slow-9"]);
      expect(guard.snapshot().blocking).toBe(true);
    } finally {
      await host.stop("quit");
      for (const t of pendingTimers) clearTimeout(t);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("R5 P1-1b (real loopback HTTP): publishes fast room-1 running task immediately without per-request timeout kill while 8 slow 503 siblings outlive timeoutMs", async () => {
    const runningTasks = Array.from({ length: 9 }, (_, idx) => ({
      task_id: `fast-${String(idx + 1)}`,
      title: `Task ${String(idx + 1)}`,
      status: "running",
      origin_room_id: `room-${String(idx + 1)}`,
    }));

    const pendingTimers = new Set<NodeJS.Timeout>();
    const server = http.createServer((req, res) => {
      const pathname = req.url ?? "";
      if (pathname.includes("/room-activity")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            running_room_ids: runningTasks.map((t) => t.origin_room_id),
            running_tasks: runningTasks,
            failed_rooms: [],
          }),
        );
        return;
      }
      const match = /\/v0\/rooms\/([^/]+)\/background-tasks/.exec(pathname);
      if (match) {
        const roomId = decodeURIComponent(match[1]!);
        if (roomId === "room-1") {
          const timer = setTimeout(() => {
            pendingTimers.delete(timer);
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  items: [{ id: "fast-1", status: "running" }],
                }),
              );
            }
          }, 10);
          pendingTimers.add(timer);
          return;
        }
        // Rooms 2..9 each take 260ms (< 450ms individual timeout), so across
        // 4 workers the full batch takes > 520ms (> 450ms inboxTimeoutMs!).
        const timer = setTimeout(() => {
          pendingTimers.delete(timer);
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "unavailable" }));
          }
        }, 260);
        pendingTimers.add(timer);
        res.on("close", () => {
          if (!res.writableEnded && pendingTimers.delete(timer)) {
            clearTimeout(timer);
          }
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decisions: [] }));
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    const serverUrl = `http://127.0.0.1:${String(port)}`;

    const blocker = createFakeBlocker();
    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      inboxTimeoutMs: 450,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
    });
    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
    });
    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
        guard,
      ],
      { serverUrl, tenantId: "tenant-1" },
    );

    try {
      await host.start();
      const refreshPromise = pocket.refreshNow();
      // Fast room-1 MUST publish and acquire lock promptly BEFORE slow rooms 2..9 finish!
      await vi.waitFor(
        () => {
          expect(guard.activeRunIds()).toEqual(["task:fast-1"]);
          expect(guard.snapshot().blocking).toBe(true);
        },
        { timeout: 220 },
      );

      await refreshPromise;
      // After the entire >520ms batch finishes, fast room-1 MUST still be held!
      expect(guard.activeRunIds()).toEqual(["task:fast-1"]);
      expect(guard.snapshot().blocking).toBe(true);
      expect(blocker.active.size).toBe(1);
    } finally {
      await host.stop("quit");
      for (const t of pendingTimers) clearTimeout(t);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("R5 P1-1c (real loopback HTTP): 401 on room-1 immediately aborts slow sibling requests and clears authenticated + lock", async () => {
    const runningTasks = Array.from({ length: 6 }, (_, idx) => ({
      task_id: `auth-${String(idx + 1)}`,
      title: `Task ${String(idx + 1)}`,
      status: "running",
      origin_room_id: `room-${String(idx + 1)}`,
    }));

    let trigger401 = false;
    let abortedSlowSiblings = 0;
    const pendingTimers = new Set<NodeJS.Timeout>();

    const server = http.createServer((req, res) => {
      const pathname = req.url ?? "";
      if (pathname.includes("/room-activity")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            running_room_ids: runningTasks.map((t) => t.origin_room_id),
            running_tasks: runningTasks,
            failed_rooms: [],
          }),
        );
        return;
      }
      const match = /\/v0\/rooms\/([^/]+)\/background-tasks/.exec(pathname);
      if (match) {
        const roomId = decodeURIComponent(match[1]!);
        if (!trigger401) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              items: [
                {
                  id: `auth-${roomId.replace("room-", "")}`,
                  status: roomId === "room-1" ? "running" : "queued",
                },
              ],
            }),
          );
          return;
        }
        if (roomId === "room-1") {
          const timer = setTimeout(() => {
            pendingTimers.delete(timer);
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(401, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: "unauthorized" }));
            }
          }, 15);
          pendingTimers.add(timer);
          return;
        }
        // Slow sibling rooms hang for 4_000ms unless aborted!
        const timer = setTimeout(() => {
          pendingTimers.delete(timer);
          if (!res.writableEnded && !res.destroyed) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ items: [] }));
          }
        }, 4_000);
        pendingTimers.add(timer);
        res.on("close", () => {
          if (!res.writableEnded && pendingTimers.delete(timer)) {
            clearTimeout(timer);
            abortedSlowSiblings += 1;
          }
        });
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decisions: [] }));
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    const serverUrl = `http://127.0.0.1:${String(port)}`;

    const blocker = createFakeBlocker();
    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      inboxTimeoutMs: 5_000,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
    });
    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
    });
    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
        guard,
      ],
      { serverUrl, tenantId: "tenant-1" },
    );

    try {
      await host.start();
      await pocket.refreshNow();
      expect(guard.activeRunIds()).toEqual(["task:auth-1"]);
      expect(guard.snapshot().blocking).toBe(true);

      // Now room-1 returns 401 while siblings would otherwise hang for 4s!
      trigger401 = true;
      const startedAt = Date.now();
      await pocket.refreshNow();
      const elapsedMs = Date.now() - startedAt;

      expect(elapsedMs).toBeLessThan(1_000);
      expect(pocket.powerAwakeActivity().authenticated).toBe(false);
      expect(pocket.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
      expect(guard.activeRunIds()).toEqual([]);
      expect(guard.snapshot().blocking).toBe(false);
      expect(blocker.active.size).toBe(0);
      await vi.waitFor(
        () => {
          expect(abortedSlowSiblings).toBeGreaterThan(0);
        },
        { timeout: 500 },
      );
    } finally {
      await host.stop("quit");
      for (const t of pendingTimers) clearTimeout(t);
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("R5 P1-2: refreshPowerAwakeIfLocal re-checks epoch, loopback URL, and tenant after awaiting hanging local refresh so switching to remote triggers zero extra remote requests", async () => {
    const blocker = createFakeBlocker();
    let resolveHangingLocal!: (res: Response) => void;
    let hangingLocalStarted = false;
    const remoteRequests: string[] = [];

    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
      fetcher: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.startsWith("https://teamhub.example.com")) {
          remoteRequests.push(url);
          if (url.includes("/room-activity")) {
            return new Response(
              JSON.stringify({
                running_room_ids: ["room-remote"],
                running_tasks: [
                  {
                    task_id: "remote-1",
                    title: "Remote Task",
                    status: "running",
                    origin_room_id: "room-remote",
                  },
                ],
                failed_rooms: [],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ decisions: [] }), {
            status: 200,
          });
        }
        // Local loopback server: hang the initial /room-activity request!
        if (url.includes("/room-activity") && !hangingLocalStarted) {
          hangingLocalStarted = true;
          return new Promise<Response>((resolve) => {
            resolveHangingLocal = resolve;
          });
        }
        return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
      },
    });

    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
    });

    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
        guard,
      ],
      {
        serverUrl: "http://127.0.0.1:8080",
        tenantId: "tenant-1",
        powerAwake: { mode: "off", pauseOnLowBattery: true },
      },
    );

    await host.start();
    await vi.waitFor(() => expect(hangingLocalStarted).toBe(true));

    // While local refresh is hanging: enable Power Awake (off -> on) so
    // refreshPowerAwakeIfLocal() awaits the hanging local refresh.
    guard.updatePreferences({ mode: "prevent-app-suspension" });

    // Before the old local refresh resolves, switch to a remote server!
    host.ctx.config.update({ serverUrl: "https://teamhub.example.com" });
    host.ctx.bus.emit("server.changed", "https://teamhub.example.com");
    await vi.waitFor(() => expect(remoteRequests.length).toBeGreaterThan(0));
    // Let the single legitimate remote server.changed sync settle.
    await new Promise((r) => setTimeout(r, 20));
    const remoteCountAfterSwitch = remoteRequests.length;

    // Now release the old hanging local refresh -> refreshPowerAwakeIfLocal()
    // MUST notice the epoch/URL change and issue ZERO additional remote requests!
    resolveHangingLocal(
      new Response(
        JSON.stringify({
          running_room_ids: ["room-local"],
          running_tasks: [
            {
              task_id: "local-1",
              title: "Local Task",
              status: "running",
              origin_room_id: "room-local",
            },
          ],
          failed_rooms: [],
        }),
        { status: 200 },
      ),
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(remoteRequests.length).toBe(remoteCountAfterSwitch);
    expect(
      remoteRequests.filter((u) => u.includes("/background-tasks")),
    ).toEqual([]);

    await host.stop("quit");
  });

  it("R5 P1-3: immediately clears verified running tasks when /background-tasks or /room-activity returns 501 instead of retaining as transient 5xx", async () => {
    const blocker = createFakeBlocker();
    let nowMs = 1_700_000_000_000;
    let roomActivityStatus = 200;
    let bgTaskStatus = 200;

    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      now: () => nowMs,
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
      fetcher: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/room-activity")) {
          if (roomActivityStatus !== 200) {
            return new Response(JSON.stringify({ error: "not_implemented" }), {
              status: roomActivityStatus,
            });
          }
          return new Response(
            JSON.stringify({
              running_room_ids: ["room-1"],
              running_tasks: [
                {
                  task_id: "exec-501",
                  title: "Running Task",
                  status: "running",
                  origin_room_id: "room-1",
                },
              ],
              failed_rooms: [],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/v0/rooms/room-1/background-tasks")) {
          if (bgTaskStatus !== 200) {
            return new Response(JSON.stringify({ error: "not_implemented" }), {
              status: bgTaskStatus,
            });
          }
          return new Response(
            JSON.stringify({
              items: [{ id: "exec-501", status: "running" }],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
      },
    });

    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
      now: () => nowMs,
    });

    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
        guard,
      ],
      { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
    );

    await host.start();
    await pocket.refreshNow();
    expect(guard.activeRunIds()).toEqual(["task:exec-501"]);
    expect(guard.snapshot().blocking).toBe(true);

    // 1. running -> 501 on /background-tasks MUST clear immediately (not kept as 5xx)!
    nowMs += 5_000;
    bgTaskStatus = 501;
    await pocket.refreshNow();
    expect(pocket.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot().blocking).toBe(false);
    expect(blocker.active.size).toBe(0);

    // 2. Re-verify running -> 501 on /room-activity MUST ALSO clear immediately!
    nowMs += 5_000;
    bgTaskStatus = 200;
    await pocket.refreshNow();
    expect(guard.activeRunIds()).toEqual(["task:exec-501"]);
    expect(guard.snapshot().blocking).toBe(true);

    nowMs += 5_000;
    roomActivityStatus = 501;
    await pocket.refreshNow();
    expect(pocket.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot().blocking).toBe(false);
    expect(blocker.active.size).toBe(0);

    await host.stop("quit");
  });

  it("R5 P1-4: increments verifyEpoch and aborts in-flight verification on every mode -> off (even when cache is empty) so late running + fresh 503 stays idle", async () => {
    const blocker = createFakeBlocker();
    let nowMs = 1_700_000_000_000;
    let bgCallCount = 0;
    let firstBgSignal: AbortSignal | undefined;
    let resolveFirstBg!: (res: Response) => void;

    const pocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      now: () => nowMs,
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
      fetcher: async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/room-activity")) {
          return new Response(
            JSON.stringify({
              running_room_ids: ["room-1"],
              running_tasks: [
                {
                  task_id: "stale-after-off",
                  title: "Stale Task",
                  status: "running",
                  origin_room_id: "room-1",
                },
              ],
              failed_rooms: [],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/v0/rooms/room-1/background-tasks")) {
          bgCallCount += 1;
          if (bgCallCount === 1) {
            firstBgSignal = init?.signal ?? undefined;
            // Intentionally ignore AbortSignal here so we prove BOTH
            // AbortController cancellation AND epoch rejection on late resolve!
            return new Promise<Response>((resolve) => {
              resolveFirstBg = resolve;
            });
          }
          // Second poll (after off -> on) returns 503!
          return new Response(JSON.stringify({ error: "unavailable" }), {
            status: 503,
          });
        }
        return new Response(JSON.stringify({ decisions: [] }), { status: 200 });
      },
    });

    const guard = new PowerAwakeLingerxModule({
      host: { blocker: blocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
      now: () => nowMs,
    });

    const host = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket,
        guard,
      ],
      { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
    );

    await host.start();
    // Wait for initial empty-cache verification call #1 to hang in-flight.
    await vi.waitFor(() => expect(bgCallCount).toBe(1));
    expect(guard.snapshot().blocking).toBe(false);
    expect(firstBgSignal?.aborted).toBe(false);

    // 1. Switch to "off" while cache is still EMPTY -> MUST abort batch #1 & bump verifyEpoch!
    guard.updatePreferences({ mode: "off" });
    expect(firstBgSignal?.aborted).toBe(true);

    // 2. Immediately switch back to "prevent-app-suspension" -> triggers fresh poll #2 (503).
    nowMs += 1_000;
    guard.updatePreferences({ mode: "prevent-app-suspension" });

    // 3. Stale poll #1 resolves late with 200 running -> MUST be discarded!
    resolveFirstBg(
      new Response(
        JSON.stringify({
          items: [{ id: "stale-after-off", status: "running" }],
        }),
        { status: 200 },
      ),
    );

    // Wait for poll #2 (503) to settle and reconcile.
    await vi.waitFor(() => expect(bgCallCount).toBeGreaterThanOrEqual(2));
    await new Promise((r) => setTimeout(r, 20));
    await guard.reconcileNow();

    // Guard MUST remain completely idle with 0 locks and 0 starts throughout!
    expect(pocket.powerAwakeActivity().remoteActiveRunIds).toEqual([]);
    expect(guard.activeRunIds()).toEqual([]);
    expect(guard.snapshot()).toMatchObject({
      effectiveState: "idle",
      blocking: false,
    });
    expect(blocker.active.size).toBe(0);
    expect(blocker.startedHistory).toHaveLength(0);

    await host.stop("quit");
  });

  it("R6 P1-1 (real loopback HTTP): preserves paused_manual across room-A-first, room-B-first, and same-room T1->T2 handoffs without transient empty resets", async () => {
    const runHandoffScenario = async (
      order: "a-first" | "b-first" | "same-room-replace",
    ) => {
      type Phase = "initial" | "handoff";
      let phase: Phase = "initial";
      const pendingTimers = new Set<NodeJS.Timeout>();

      const server = http.createServer((req, res) => {
        const pathname = req.url ?? "";
        if (pathname.includes("/room-activity")) {
          res.writeHead(200, { "content-type": "application/json" });
          if (order === "same-room-replace") {
            const taskId = phase === "initial" ? "t1" : "t2";
            res.end(
              JSON.stringify({
                running_room_ids: ["room-1"],
                running_tasks: [
                  {
                    task_id: taskId,
                    title: `Task ${taskId}`,
                    status: "running",
                    origin_room_id: "room-1",
                  },
                ],
                failed_rooms: [],
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              running_room_ids: ["room-a", "room-b"],
              running_tasks: [
                {
                  task_id: "ta",
                  title: "Task A",
                  status: "running",
                  origin_room_id: "room-a",
                },
                {
                  task_id: "tb",
                  title: "Task B",
                  status: "running",
                  origin_room_id: "room-b",
                },
              ],
              failed_rooms: [],
            }),
          );
          return;
        }

        const match = /\/v0\/rooms\/([^/]+)\/background-tasks/.exec(pathname);
        if (match) {
          const roomId = decodeURIComponent(match[1]!);
          if (order === "same-room-replace") {
            const taskId = phase === "initial" ? "t1" : "t2";
            const timer = setTimeout(() => {
              pendingTimers.delete(timer);
              if (!res.writableEnded && !res.destroyed) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    items: [{ id: taskId, status: "running" }],
                  }),
                );
              }
            }, 25);
            pendingTimers.add(timer);
            return;
          }

          if (phase === "initial") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                items: [
                  {
                    id: roomId === "room-a" ? "ta" : "tb",
                    status: roomId === "room-a" ? "running" : "queued",
                  },
                ],
              }),
            );
            return;
          }

          // Handoff phase: room-a transitioned running -> queued, room-b transitioned queued -> running.
          const delayMs =
            order === "a-first"
              ? roomId === "room-a"
                ? 10
                : 150
              : roomId === "room-b"
                ? 10
                : 150;
          const timer = setTimeout(() => {
            pendingTimers.delete(timer);
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  items: [
                    {
                      id: roomId === "room-a" ? "ta" : "tb",
                      status: roomId === "room-a" ? "queued" : "running",
                    },
                  ],
                }),
              );
            }
          }, delayMs);
          pendingTimers.add(timer);
          res.on("close", () => {
            if (!res.writableEnded && pendingTimers.delete(timer)) {
              clearTimeout(timer);
            }
          });
          return;
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ decisions: [] }));
      });

      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const { port } = server.address() as AddressInfo;
      const serverUrl = `http://127.0.0.1:${String(port)}`;

      const blocker = createFakeBlocker();
      const pocket = new PocketHandoffModule({
        screenLock: { onLockChange: () => () => {} },
        sessionCookie: async () => "linger_session=test",
        pollIntervalMs: 0,
        minRefreshGapMs: 0,
        readHerdrActivity: async () => ({
          available: false,
          workingCount: 0,
          blockedCount: 0,
        }),
      });
      const guard = new PowerAwakeLingerxModule({
        host: { blocker: blocker.api },
        releaseDebounceMs: 0,
        reconcileIntervalMs: 0,
      });
      const host = testHost(
        [
          stubModule("Config"),
          {
            ...stubModule("ComputerDaemon"),
            running: () => 0,
            executingOperations: () => 0,
            reportsExecutingOperations: () => true,
            modelInvokes: () => 0,
            state: () => "ready",
            connection: () => "connected",
          } as never,
          {
            ...stubModule("Status"),
            current: () => ({ tone: "online", label: "Online", running: 0 }),
          } as never,
          stubModule("Language"),
          pocket,
          guard,
        ],
        { serverUrl, tenantId: "tenant-1" },
      );

      try {
        await host.start();
        await pocket.refreshNow();
        expect(guard.snapshot().effectiveState).toBe("blocking");
        expect(blocker.startedHistory).toHaveLength(1);

        // User pauses for this run -> paused_manual.
        guard.setTemporaryPause(true);
        expect(guard.snapshot()).toMatchObject({
          effectiveState: "paused_manual",
          temporarilyPaused: true,
          blocking: false,
        });

        // Trigger handoff batch -> paused_manual MUST NEVER reset & blocker MUST NEVER re-lock!
        phase = "handoff";
        await pocket.refreshNow();
        await guard.reconcileNow();

        const expectedRunId =
          order === "same-room-replace" ? "task:t2" : "task:tb";
        expect(guard.activeRunIds()).toEqual([expectedRunId]);
        expect(guard.snapshot()).toMatchObject({
          effectiveState: "paused_manual",
          temporarilyPaused: true,
          blocking: false,
        });
        expect(blocker.active.size).toBe(0);
        expect(blocker.startedHistory).toHaveLength(1);
      } finally {
        await host.stop("quit");
        for (const t of pendingTimers) clearTimeout(t);
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    };

    await runHandoffScenario("a-first");
    await runHandoffScenario("b-first");
    await runHandoffScenario("same-room-replace");
  });

  it("R6 P1-2 (real loopback HTTP): discards stale parent /room-activity 501 and 401 responses after a newer refresh succeeds so leases and auth stay intact", async () => {
    const runStaleParentScenario = async (staleStatus: 501 | 401) => {
      let roomActivitySeq = 0;
      let bgStatus = 200;

      const server = http.createServer((req, res) => {
        const pathname = req.url ?? "";
        if (pathname.includes("/room-activity")) {
          roomActivitySeq += 1;
          if (roomActivitySeq === 1) {
            res.writeHead(staleStatus, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: staleStatus === 501 ? "not_implemented" : "unauthorized",
              }),
            );
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              running_room_ids: ["room-new"],
              running_tasks: [
                {
                  task_id: "new-run",
                  title: "New Run",
                  status: "running",
                  origin_room_id: "room-new",
                },
              ],
              failed_rooms: [],
            }),
          );
          return;
        }
        if (pathname.includes("/v0/rooms/room-new/background-tasks")) {
          res.writeHead(bgStatus, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              bgStatus === 200
                ? { items: [{ id: "new-run", status: "running" }] }
                : { error: "unavailable" },
            ),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ decisions: [] }));
      });

      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const { port } = server.address() as AddressInfo;
      const serverUrl = `http://127.0.0.1:${String(port)}`;

      // Intercept ONLY the 1st /room-activity real HTTP response so we can
      // deliver it AFTER the 2nd refresh (triggered by off/on + hud-island.changed)
      // has verified `new-run`, proving #roomActivityRefreshSeq discards it even
      // if the response beat wire cancellation.
      let firstActivityStarted = false;
      let releaseFirstActivity!: () => void;
      const firstActivityGate = new Promise<void>((resolve) => {
        releaseFirstActivity = resolve;
      });
      const wrappedFetch: typeof fetch = async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("/room-activity") && !firstActivityStarted) {
          firstActivityStarted = true;
          // Fetch the real HTTP 501/401 response from the loopback server first
          // (without abort signal so the real Response is delivered late!).
          const realRes = await fetch(input, {
            method: init?.method,
            headers: init?.headers,
            redirect: init?.redirect,
          });
          await firstActivityGate;
          return realRes;
        }
        return fetch(input, init);
      };

      const blocker = createFakeBlocker();
      const pocket = new PocketHandoffModule({
        screenLock: { onLockChange: () => () => {} },
        sessionCookie: async () => "linger_session=test",
        pollIntervalMs: 0,
        minRefreshGapMs: 0,
        fetcher: wrappedFetch,
        readHerdrActivity: async () => ({
          available: false,
          workingCount: 0,
          blockedCount: 0,
        }),
      });
      const guard = new PowerAwakeLingerxModule({
        host: { blocker: blocker.api },
        releaseDebounceMs: 0,
        reconcileIntervalMs: 0,
      });
      const host = testHost(
        [
          stubModule("Config"),
          {
            ...stubModule("ComputerDaemon"),
            running: () => 0,
            executingOperations: () => 0,
            reportsExecutingOperations: () => true,
            modelInvokes: () => 0,
            state: () => "ready",
            connection: () => "connected",
          } as never,
          {
            ...stubModule("Status"),
            current: () => ({ tone: "online", label: "Online", running: 0 }),
          } as never,
          stubModule("Language"),
          pocket,
          guard,
        ],
        {
          serverUrl,
          tenantId: "tenant-1",
          hudIsland: { enabled: true, anchor: "top-center" },
        },
      );

      try {
        await host.start();
        await vi.waitFor(() => expect(firstActivityStarted).toBe(true));

        // 1. Toggle off -> on (bumps verifyEpoch) and emit hud-island.changed
        // to trigger a newer refresh (#2) that verifies `new-run` as running!
        guard.updatePreferences({ mode: "off" });
        guard.updatePreferences({ mode: "prevent-app-suspension" });
        host.ctx.bus.emit("hud-island.changed");
        await vi.waitFor(() => {
          expect(guard.activeRunIds()).toEqual(["task:new-run"]);
          expect(guard.snapshot().blocking).toBe(true);
          expect(pocket.powerAwakeActivity().authenticated).toBe(true);
        });

        // 2. Deliver the stale refresh #1's real 501 / 401 response late!
        releaseFirstActivity();
        await new Promise((r) => setTimeout(r, 30));

        // Stale parent response MUST NOT wipe verified lease or flip authenticated!
        expect(pocket.powerAwakeActivity().authenticated).toBe(true);
        expect(pocket.powerAwakeActivity().remoteActiveRunIds).toEqual([
          "task:new-run",
        ]);
        expect(guard.activeRunIds()).toEqual(["task:new-run"]);
        expect(guard.snapshot().blocking).toBe(true);

        // 3. Subsequent poll hits 503 on /background-tasks -> still retains refresh #2's lease!
        bgStatus = 503;
        await pocket.refreshNow();
        await guard.reconcileNow();
        expect(pocket.powerAwakeActivity().authenticated).toBe(true);
        expect(guard.activeRunIds()).toEqual(["task:new-run"]);
        expect(guard.snapshot().blocking).toBe(true);
        expect(blocker.active.size).toBe(1);
      } finally {
        releaseFirstActivity();
        await host.stop("quit");
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    };

    await runStaleParentScenario(501);
    await runStaleParentScenario(401);
  });

  it("R6 P2: clears activeRunCount immediately on 401, 403, and 501 while releasing powerSaveBlocker cleanly after the default 4s debounce", async () => {
    vi.useFakeTimers();

    for (const status of [401, 403, 501] as const) {
      let nowMs = 1_700_000_000_000;
      let bgStatus: number = 200;
      const blocker = createFakeBlocker();
      const pocket = new PocketHandoffModule({
        screenLock: { onLockChange: () => () => {} },
        sessionCookie: async () => "linger_session=test",
        now: () => nowMs,
        pollIntervalMs: 0,
        minRefreshGapMs: 0,
        readHerdrActivity: async () => ({
          available: false,
          workingCount: 0,
          blockedCount: 0,
        }),
        fetcher: async (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.includes("/room-activity")) {
            return new Response(
              JSON.stringify({
                running_room_ids: ["room-1"],
                running_tasks: [
                  {
                    task_id: `deb-${String(status)}`,
                    title: "Debounced Task",
                    status: "running",
                    origin_room_id: "room-1",
                  },
                ],
                failed_rooms: [],
              }),
              { status: 200 },
            );
          }
          if (url.includes("/v0/rooms/room-1/background-tasks")) {
            return new Response(
              JSON.stringify(
                bgStatus === 200
                  ? {
                      items: [
                        { id: `deb-${String(status)}`, status: "running" },
                      ],
                    }
                  : { error: "rejected" },
              ),
              { status: bgStatus },
            );
          }
          return new Response(JSON.stringify({ decisions: [] }), {
            status: 200,
          });
        },
      });

      // Use default releaseDebounceMs (DEFAULT_RELEASE_DEBOUNCE_MS = 4_000ms).
      const guard = new PowerAwakeLingerxModule({
        host: { blocker: blocker.api },
        reconcileIntervalMs: 0,
        now: () => nowMs,
      });

      const host = testHost(
        [
          stubModule("Config"),
          {
            ...stubModule("ComputerDaemon"),
            running: () => 0,
            executingOperations: () => 0,
            reportsExecutingOperations: () => true,
            modelInvokes: () => 0,
            state: () => "ready",
            connection: () => "connected",
          } as never,
          {
            ...stubModule("Status"),
            current: () => ({ tone: "online", label: "Online", running: 0 }),
          } as never,
          stubModule("Language"),
          pocket,
          guard,
        ],
        { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
      );

      await host.start();
      await pocket.refreshNow();
      expect(guard.snapshot().activeRunCount).toBe(1);
      expect(guard.snapshot().blocking).toBe(true);
      expect(blocker.active.size).toBe(1);

      // Trigger 401 / 403 / 501 -> activeRunCount clears IMMEDIATELY, while
      // underlying OS blocker stays debounced for the default 4_000ms window.
      nowMs += 5_000;
      bgStatus = status;
      await pocket.refreshNow();

      expect(guard.activeRunIds()).toEqual([]);
      expect(guard.snapshot().activeRunCount).toBe(0);
      expect(guard.snapshot().debouncingRelease).toBe(true);
      expect(blocker.active.size).toBe(1);

      // Just before 4s debounce completes: OS blocker still active.
      vi.advanceTimersByTime(DEFAULT_RELEASE_DEBOUNCE_MS - 1);
      expect(blocker.active.size).toBe(1);

      // At 4_000ms debounce boundary: OS blocker stops cleanly!
      vi.advanceTimersByTime(1);
      expect(guard.snapshot().blocking).toBe(false);
      expect(guard.snapshot().debouncingRelease).toBe(false);
      expect(blocker.active.size).toBe(0);

      await host.stop("quit");
    }
  });

  it("R7 P1: gates #readHerdrActivity() commits on refreshSeq/syncEpoch/abort (blocking bidirectional stale overwrites) while preserving current-generation offline sampling", async () => {
    const emptyHerdr = {
      available: true,
      workingCount: 0,
      blockedCount: 0,
      terminals: [],
    };
    const workingA7 = {
      available: true,
      workingCount: 1,
      blockedCount: 0,
      terminals: [
        {
          address: "A7",
          label: "Agent A7",
          status: "working" as const,
          isRemote: false,
        },
      ],
    };

    const runHerdrRaceScenario = async (
      mode:
        | "stale-empty-over-working"
        | "stale-empty-while-paused"
        | "stale-working-over-idle",
    ) => {
      let nowMs = 1_700_000_000_000;
      let herdrCall = 0;
      let resolveFirstHerdr!: (
        summary: typeof emptyHerdr | typeof workingA7,
      ) => void;
      const blocker = createFakeBlocker();

      const pocket = new PocketHandoffModule({
        screenLock: { onLockChange: () => () => {} },
        sessionCookie: async () => "linger_session=test",
        now: () => nowMs,
        pollIntervalMs: 0,
        minRefreshGapMs: 0,
        readHerdrActivity: () => {
          herdrCall += 1;
          if (herdrCall === 1) {
            return new Promise((resolve) => {
              resolveFirstHerdr = resolve;
            });
          }
          return Promise.resolve(
            mode === "stale-working-over-idle" ? emptyHerdr : workingA7,
          );
        },
        fetcher: async () =>
          new Response(
            JSON.stringify({
              decisions: [],
              running_room_ids: [],
              running_tasks: [],
              failed_rooms: [],
            }),
            { status: 200 },
          ),
      });

      const guard = new PowerAwakeLingerxModule({
        host: { blocker: blocker.api },
        releaseDebounceMs: 4_000,
        reconcileIntervalMs: 0,
        now: () => nowMs,
      });

      const host = testHost(
        [
          stubModule("Config"),
          {
            ...stubModule("ComputerDaemon"),
            running: () => 0,
            executingOperations: () => 0,
            reportsExecutingOperations: () => true,
            modelInvokes: () => 0,
            state: () => "ready",
            connection: () => "connected",
          } as never,
          {
            ...stubModule("Status"),
            current: () => ({ tone: "online", label: "Online", running: 0 }),
          } as never,
          stubModule("Language"),
          pocket,
          guard,
        ],
        {
          serverUrl: "http://127.0.0.1:8080",
          tenantId: "tenant-1",
          hudIsland: { enabled: true, anchor: "top-center" },
        },
      );

      await host.start();
      await vi.waitFor(() => expect(herdrCall).toBe(1));

      // Trigger a newer refresh (#2) via off -> on + hud-island.changed while #1 hangs!
      guard.updatePreferences({ mode: "off" });
      guard.updatePreferences({ mode: "prevent-app-suspension" });
      host.ctx.bus.emit("hud-island.changed");

      if (mode === "stale-working-over-idle") {
        await vi.waitFor(() => expect(herdrCall).toBeGreaterThanOrEqual(2));
        await new Promise((r) => setTimeout(r, 20));
        expect(guard.activeRunIds()).toEqual([]);
        expect(guard.snapshot().blocking).toBe(false);

        // Late stale #1 resolves with working A7 -> MUST be discarded (no false lock)!
        resolveFirstHerdr(workingA7);
        await new Promise((r) => setTimeout(r, 25));
        await guard.reconcileNow();
        expect(pocket.powerAwakeActivity().localTerminalRunIds).toEqual([]);
        expect(guard.activeRunIds()).toEqual([]);
        expect(guard.snapshot().blocking).toBe(false);
        expect(blocker.startedHistory).toHaveLength(0);
      } else {
        await vi.waitFor(() => {
          expect(guard.activeRunIds()).toEqual(["pocket:terminal:A7"]);
          expect(guard.snapshot().blocking).toBe(true);
        });
        expect(blocker.startedHistory).toHaveLength(1);

        if (mode === "stale-empty-while-paused") {
          guard.setTemporaryPause(true);
          expect(guard.snapshot()).toMatchObject({
            effectiveState: "paused_manual",
            temporarilyPaused: true,
            blocking: false,
          });
        }

        // Late stale #1 resolves with empty herdr -> MUST NOT wipe A7, stop lock, or reset paused_manual!
        resolveFirstHerdr(emptyHerdr);
        await new Promise((r) => setTimeout(r, 25));
        expect(pocket.powerAwakeActivity().localTerminalRunIds).toEqual([
          "pocket:terminal:A7",
        ]);
        expect(guard.activeRunIds()).toEqual(["pocket:terminal:A7"]);

        if (mode === "stale-empty-while-paused") {
          expect(guard.snapshot()).toMatchObject({
            effectiveState: "paused_manual",
            temporarilyPaused: true,
            blocking: false,
          });
          // Subsequent refresh still sees A7 and keeps start count at 1!
          nowMs += 5_000;
          await pocket.refreshNow();
          expect(guard.snapshot().effectiveState).toBe("paused_manual");
          expect(blocker.startedHistory).toHaveLength(1);
        } else {
          expect(guard.snapshot().blocking).toBe(true);
          expect(guard.snapshot().debouncingRelease).toBe(false);
          expect(blocker.active.size).toBe(1);
        }
      }

      await host.stop("quit");
    };

    // 1. Old empty late arrival does not clear working A7 or drop lock.
    await runHerdrRaceScenario("stale-empty-over-working");
    // 2. Old empty late arrival after pause does not reset paused_manual or re-lock (start=1).
    await runHerdrRaceScenario("stale-empty-while-paused");
    // 3. Reverse order: old working A7 late arrival does not lock idle machine.
    await runHerdrRaceScenario("stale-working-over-idle");

    // 4. Offline current-generation local Herdr sampling still commits cleanly!
    const offlineBlocker = createFakeBlocker();
    const offlinePocket = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => undefined,
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      readHerdrActivity: async () => workingA7,
      fetcher: async () => {
        throw new Error("should not fetch while offline");
      },
    });
    const offlineGuard = new PowerAwakeLingerxModule({
      host: { blocker: offlineBlocker.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
    });
    const offlineHost = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "disconnected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "offline", label: "Offline", running: 0 }),
        } as never,
        stubModule("Language"),
        offlinePocket,
        offlineGuard,
      ],
      { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
    );
    await offlineHost.start();
    await offlinePocket.refreshNow();
    expect(offlinePocket.powerAwakeActivity().localTerminalRunIds).toEqual([
      "pocket:terminal:A7",
    ]);
    expect(offlineGuard.activeRunIds()).toEqual(["pocket:terminal:A7"]);
    expect(offlineGuard.snapshot().blocking).toBe(true);
    await offlineHost.stop("quit");
  });

  it("R7 P2 (real loopback HTTP): prevents stale /rooms and delayed network-activity bodies from overwriting newer drop targets, 60s cache TTL, or pendingApprovals", async () => {
    let nowMs = 1_700_000_000_000;
    let roomsServerCall = 0;
    let networkServerCall = 0;

    const server = http.createServer((req, res) => {
      const pathname = req.url ?? "";
      if (pathname.includes("/another-me")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      if (pathname.includes("/rooms")) {
        roomsServerCall += 1;
        const roomId = roomsServerCall === 1 ? "rold" : "rnew";
        const roomName = roomsServerCall === 1 ? "Old Room" : "New Room";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            items: [{ id: roomId, name: roomName, kind: "group" }],
          }),
        );
        return;
      }
      if (pathname.includes("/v0/local/network-activity")) {
        networkServerCall += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            networkServerCall === 1
              ? { pending: [], events: [] }
              : { pending: [{ id: "approval-1" }], events: [] },
          ),
        );
        return;
      }
      if (pathname.includes("/room-activity")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            running_room_ids: [],
            running_tasks: [],
            failed_rooms: [],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decisions: [] }));
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    const serverUrl = `http://127.0.0.1:${String(port)}`;

    // Sub-test 1: Old /rooms response hangs (ignoring abort) while refresh #2 commits `rnew`.
    let firstRoomsIntercepted = false;
    let releaseFirstRooms!: () => void;
    const firstRoomsGate = new Promise<void>((resolve) => {
      releaseFirstRooms = resolve;
    });
    const roomsWrappedFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.includes("/rooms") && !firstRoomsIntercepted) {
        firstRoomsIntercepted = true;
        const realRes = await fetch(input, {
          method: init?.method,
          headers: init?.headers,
          redirect: init?.redirect,
        });
        await firstRoomsGate;
        return realRes;
      }
      return fetch(input, init);
    };

    const blocker1 = createFakeBlocker();
    const pocket1 = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      now: () => nowMs,
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      fetcher: roomsWrappedFetch,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
    });
    const guard1 = new PowerAwakeLingerxModule({
      host: { blocker: blocker1.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
      now: () => nowMs,
    });
    const host1 = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket1,
        guard1,
      ],
      {
        serverUrl,
        tenantId: "tenant-1",
        hudIsland: { enabled: true, anchor: "top-center" },
      },
    );

    try {
      await host1.start();
      await vi.waitFor(() => expect(firstRoomsIntercepted).toBe(true));

      // Trigger refresh #2 at tNew: writes `rnew` and stamps #lastTargetsSyncAt = tNew.
      const tNew = nowMs + 1_000;
      nowMs = tNew;
      guard1.updatePreferences({ mode: "off" });
      guard1.updatePreferences({ mode: "prevent-app-suspension" });
      host1.ctx.bus.emit("hud-island.changed");
      await vi.waitFor(() => {
        expect(pocket1.snapshot().dropTargets[0]?.roomId).toBe("rnew");
      });

      // Advance clock by 30s and release stale /rooms (`rold`) -> MUST NOT overwrite `rnew` or refresh 60s TTL!
      nowMs = tNew + 30_000;
      releaseFirstRooms();
      await new Promise((r) => setTimeout(r, 30));
      expect(pocket1.snapshot().dropTargets[0]?.roomId).toBe("rnew");

      // Advance to tNew + 60_001ms: if stale /rooms had refreshed the 60s TTL at
      // tNew + 30_000, ensureDropTargets() would NOT re-fetch here!
      const callsBeforeExpiry = roomsServerCall;
      nowMs = tNew + 60_001;
      await pocket1.ensureDropTargets();
      expect(roomsServerCall).toBeGreaterThan(callsBeforeExpiry);
    } finally {
      releaseFirstRooms();
      await host1.stop("quit");
    }

    // Sub-test 2: Delayed /v0/local/network-activity body (ignoring abort) MUST NOT
    // overwrite newer pendingApprovals=1 back to 0!
    networkServerCall = 0;
    let firstNetworkBodyIntercepted = false;
    let releaseFirstNetworkBody!: () => void;
    const firstNetworkBodyGate = new Promise<void>((resolve) => {
      releaseFirstNetworkBody = resolve;
    });
    const networkWrappedFetch: typeof fetch = async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (
        url.includes("/v0/local/network-activity") &&
        !firstNetworkBodyIntercepted
      ) {
        firstNetworkBodyIntercepted = true;
        const realRes = await fetch(input, {
          method: init?.method,
          headers: init?.headers,
          redirect: init?.redirect,
        });
        const payload = await realRes.json();
        // Return a Response-like object whose .json() resolves late after refresh #2
        // even if the parent AbortSignal fired.
        return {
          ok: true,
          status: 200,
          body: null,
          bodyUsed: false,
          json: async () => {
            await firstNetworkBodyGate;
            return payload;
          },
        } as unknown as Response;
      }
      return fetch(input, init);
    };

    const blocker2 = createFakeBlocker();
    const pocket2 = new PocketHandoffModule({
      screenLock: { onLockChange: () => () => {} },
      sessionCookie: async () => "linger_session=test",
      now: () => nowMs,
      pollIntervalMs: 0,
      minRefreshGapMs: 0,
      fetcher: networkWrappedFetch,
      readHerdrActivity: async () => ({
        available: false,
        workingCount: 0,
        blockedCount: 0,
      }),
    });
    const guard2 = new PowerAwakeLingerxModule({
      host: { blocker: blocker2.api },
      releaseDebounceMs: 0,
      reconcileIntervalMs: 0,
      now: () => nowMs,
    });
    const host2 = testHost(
      [
        stubModule("Config"),
        {
          ...stubModule("ComputerDaemon"),
          running: () => 0,
          executingOperations: () => 0,
          reportsExecutingOperations: () => true,
          modelInvokes: () => 0,
          state: () => "ready",
          connection: () => "connected",
        } as never,
        {
          ...stubModule("Status"),
          current: () => ({ tone: "online", label: "Online", running: 0 }),
        } as never,
        stubModule("Language"),
        pocket2,
        guard2,
      ],
      {
        serverUrl,
        tenantId: "tenant-1",
        hudIsland: { enabled: true, anchor: "top-center" },
      },
    );

    try {
      await host2.start();
      await vi.waitFor(() => expect(firstNetworkBodyIntercepted).toBe(true));

      // Trigger refresh #2 -> sets pendingApprovals = 1.
      guard2.updatePreferences({ mode: "off" });
      guard2.updatePreferences({ mode: "prevent-app-suspension" });
      host2.ctx.bus.emit("hud-island.changed");
      await vi.waitFor(() => {
        expect(
          pocket2.snapshot().trayActivity.networkPrivacy?.pendingApprovals,
        ).toBe(1);
      });

      // Release delayed stale network-activity body (pending: []) -> MUST NOT overwrite 1 -> 0!
      releaseFirstNetworkBody();
      await new Promise((r) => setTimeout(r, 30));
      expect(
        pocket2.snapshot().trayActivity.networkPrivacy?.pendingApprovals,
      ).toBe(1);
    } finally {
      releaseFirstNetworkBody();
      await host2.stop("quit");
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("R8 P1: shares monotonic #herdrSampleSeq across normal refresh and lock-screen fast sampling so stale normal Herdr responses never clobber lock-screen results", async () => {
    const emptyHerdr = {
      available: true,
      workingCount: 0,
      blockedCount: 0,
      terminals: [],
    };
    const workingA7 = {
      available: true,
      workingCount: 1,
      blockedCount: 0,
      terminals: [
        {
          address: "A7",
          label: "Agent A7",
          status: "working" as const,
          isRemote: false,
        },
      ],
    };

    const runLockRace = async (
      scenario:
        | "empty-then-lock-a7"
        | "empty-then-lock-a7-paused"
        | "working-then-lock-empty",
    ) => {
      let nowMs = 1_700_000_000_000;
      let lockListener:
        | ((event: "lock-screen" | "unlock-screen") => void)
        | undefined;
      let herdrCalls = 0;
      let hangNextHerdr = false;
      let resolveHangingNormalHerdr!: (
        summary: typeof emptyHerdr | typeof workingA7,
      ) => void;
      const blocker = createFakeBlocker();

      const pocket = new PocketHandoffModule({
        screenLock: {
          onLockChange: (fn) => {
            lockListener = fn;
            return () => {
              lockListener = undefined;
            };
          },
        },
        sessionCookie: async () => "linger_session=test",
        now: () => nowMs,
        pollIntervalMs: 0,
        // Keep inbox fresh so lock-screen enters the fast local Herdr branch!
        minRefreshGapMs: 60_000,
        readHerdrActivity: () => {
          herdrCalls += 1;
          if (hangNextHerdr) {
            hangNextHerdr = false;
            return new Promise((resolve) => {
              resolveHangingNormalHerdr = resolve;
            });
          }
          if (herdrCalls === 1) {
            return Promise.resolve(emptyHerdr);
          }
          return Promise.resolve(
            scenario === "working-then-lock-empty" ? emptyHerdr : workingA7,
          );
        },
        fetcher: async () =>
          new Response(
            JSON.stringify({
              decisions: [],
              running_room_ids: [],
              running_tasks: [],
              failed_rooms: [],
            }),
            { status: 200 },
          ),
      });

      const guard = new PowerAwakeLingerxModule({
        host: { blocker: blocker.api },
        releaseDebounceMs: 4_000,
        reconcileIntervalMs: 0,
        now: () => nowMs,
      });

      const host = testHost(
        [
          stubModule("Config"),
          {
            ...stubModule("ComputerDaemon"),
            running: () => 0,
            executingOperations: () => 0,
            reportsExecutingOperations: () => true,
            modelInvokes: () => 0,
            state: () => "ready",
            connection: () => "connected",
          } as never,
          {
            ...stubModule("Status"),
            current: () => ({ tone: "online", label: "Online", running: 0 }),
          } as never,
          stubModule("Language"),
          pocket,
          guard,
        ],
        { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
      );

      await host.start();
      // Finish initial sync so #lastInboxSyncAt is fresh (within 60s minRefreshGapMs).
      await pocket.refreshNow();
      expect(guard.snapshot().blocking).toBe(false);

      // 1. Start a normal refresh whose #readHerdrActivity() hangs in-flight.
      hangNextHerdr = true;
      const normalRefreshPromise = pocket.refreshNow();
      await vi.waitFor(() => expect(herdrCalls).toBe(2));

      // 2. While normal refresh is hanging on Herdr, trigger lock-screen fast sampling!
      lockListener?.("lock-screen");
      await vi.waitFor(() => expect(herdrCalls).toBe(3));

      if (scenario === "working-then-lock-empty") {
        await new Promise((r) => setTimeout(r, 20));
        expect(guard.activeRunIds()).toEqual([]);
        expect(guard.snapshot().blocking).toBe(false);

        // 3. Stale normal refresh resolves late with working A7 -> MUST NOT lock idle machine!
        resolveHangingNormalHerdr(workingA7);
        await normalRefreshPromise;
        await guard.reconcileNow();
        expect(pocket.powerAwakeActivity().localTerminalRunIds).toEqual([]);
        expect(guard.activeRunIds()).toEqual([]);
        expect(guard.snapshot().blocking).toBe(false);
        expect(blocker.startedHistory).toHaveLength(0);
      } else {
        await vi.waitFor(() => {
          expect(guard.activeRunIds()).toEqual(["pocket:terminal:A7"]);
          expect(guard.snapshot().blocking).toBe(true);
        });
        expect(blocker.startedHistory).toHaveLength(1);

        if (scenario === "empty-then-lock-a7-paused") {
          guard.setTemporaryPause(true);
          expect(guard.snapshot()).toMatchObject({
            effectiveState: "paused_manual",
            temporarilyPaused: true,
            blocking: false,
          });
        }

        // 3. Stale normal refresh resolves late with empty herdr -> MUST NOT wipe A7 or paused_manual!
        resolveHangingNormalHerdr(emptyHerdr);
        await normalRefreshPromise;
        expect(pocket.powerAwakeActivity().localTerminalRunIds).toEqual([
          "pocket:terminal:A7",
        ]);
        expect(guard.activeRunIds()).toEqual(["pocket:terminal:A7"]);

        if (scenario === "empty-then-lock-a7-paused") {
          expect(guard.snapshot()).toMatchObject({
            effectiveState: "paused_manual",
            temporarilyPaused: true,
            blocking: false,
          });
          nowMs += 5_000;
          await pocket.refreshNow();
          expect(guard.snapshot().effectiveState).toBe("paused_manual");
          expect(blocker.startedHistory).toHaveLength(1);
        } else {
          expect(guard.snapshot().blocking).toBe(true);
          expect(guard.snapshot().debouncingRelease).toBe(false);
          expect(blocker.active.size).toBe(1);
        }
      }

      await host.stop("quit");
    };

    await runLockRace("empty-then-lock-a7");
    await runLockRace("empty-then-lock-a7-paused");
    await runLockRace("working-then-lock-empty");
  });

  it("R8 P2-1: shares monotonic #dropTargetsSeq across ensureDropTargets and HUD refreshes (old ensure->new HUD, old HUD->new ensure, and dual ensure)", async () => {
    const runTargetsRace = async (
      order: "old-ensure-new-hud" | "old-hud-new-ensure" | "dual-ensure",
    ) => {
      let nowMs = 1_700_000_000_000;
      let roomsFetchCount = 0;
      let hangNextRooms = false;
      let hangingRoomsStarted = false;
      let releaseHangingRooms!: () => void;
      const hangingRoomsGate = new Promise<void>((resolve) => {
        releaseHangingRooms = resolve;
      });
      let nextRoomId = "rinitial";

      const pocket = new PocketHandoffModule({
        screenLock: { onLockChange: () => () => {} },
        sessionCookie: async () => "linger_session=test",
        now: () => nowMs,
        pollIntervalMs: 0,
        minRefreshGapMs: 0,
        readHerdrActivity: async () => ({
          available: false,
          workingCount: 0,
          blockedCount: 0,
        }),
        fetcher: async (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.includes("/another-me")) {
            return new Response(JSON.stringify({ error: "not_found" }), {
              status: 404,
            });
          }
          if (url.includes("/rooms")) {
            roomsFetchCount += 1;
            const assignedRoom = nextRoomId;
            if (hangNextRooms) {
              hangNextRooms = false;
              hangingRoomsStarted = true;
              await hangingRoomsGate;
            }
            return new Response(
              JSON.stringify({
                items: [
                  { id: assignedRoom, name: assignedRoom, kind: "group" },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify({
              decisions: [],
              running_room_ids: [],
              running_tasks: [],
              failed_rooms: [],
            }),
            { status: 200 },
          );
        },
      });

      const host = testHost(
        [
          stubModule("Config"),
          {
            ...stubModule("ComputerDaemon"),
            running: () => 0,
            executingOperations: () => 0,
            reportsExecutingOperations: () => true,
            modelInvokes: () => 0,
            state: () => "ready",
            connection: () => "connected",
          } as never,
          {
            ...stubModule("Status"),
            current: () => ({ tone: "online", label: "Online", running: 0 }),
          } as never,
          stubModule("Language"),
          pocket,
        ],
        {
          serverUrl: "http://127.0.0.1:8080",
          tenantId: "tenant-1",
          hudIsland: { enabled: true, anchor: "top-center" },
        },
      );

      try {
        await host.start();
        await pocket.refreshNow();
        // Expire initial 60s TTL so the next ensure / HUD refresh fetches /rooms.
        nowMs += 65_000;

        nextRoomId = "rold";
        hangNextRooms = true;
        let oldPromise: Promise<unknown>;
        if (order === "old-hud-new-ensure") {
          host.ctx.bus.emit("hud-island.changed");
          oldPromise = Promise.resolve();
        } else {
          oldPromise = pocket.ensureDropTargets();
        }
        await vi.waitFor(() => expect(hangingRoomsStarted).toBe(true));

        // Start the newer target loader at tNew returning `rnew`.
        const tNew = nowMs + 1_000;
        nowMs = tNew;
        nextRoomId = "rnew";
        if (order === "old-ensure-new-hud") {
          host.ctx.bus.emit("hud-island.changed");
          await vi.waitFor(() => {
            expect(pocket.snapshot().dropTargets[0]?.roomId).toBe("rnew");
          });
        } else {
          const newer = await pocket.ensureDropTargets();
          expect(newer[0]?.roomId).toBe("rnew");
        }

        // Advance 30s and release the older hanging `rold` /rooms fetch!
        nowMs = tNew + 30_000;
        releaseHangingRooms();
        await oldPromise;
        await new Promise((r) => setTimeout(r, 20));

        // Newer `rnew` MUST NOT regress to `rold`!
        expect(pocket.snapshot().dropTargets[0]?.roomId).toBe("rnew");

        // Advance to tNew + 60_001: if stale `rold` had reset the 60s TTL at
        // tNew + 30_000, ensureDropTargets() would NOT re-fetch here!
        const callsBeforeExpiry = roomsFetchCount;
        nowMs = tNew + 60_001;
        nextRoomId = "rfresh";
        const refreshed = await pocket.ensureDropTargets();
        expect(roomsFetchCount).toBeGreaterThan(callsBeforeExpiry);
        expect(refreshed[0]?.roomId).toBe("rfresh");
      } finally {
        releaseHangingRooms();
        await host.stop("quit");
      }
    };

    await runTargetsRace("old-ensure-new-hud");
    await runTargetsRace("old-hud-new-ensure");
    await runTargetsRace("dual-ensure");
  });

  it("R8 P2-2: safely validates malformed 200 JSON payloads on /another-me and /rooms without unhandledRejection while preserving valid sibling responses", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const runMalformedCase = async (options: {
      readonly anotherMeBody: string;
      readonly roomsBody: string;
      readonly expectedRoomIds: readonly string[];
    }) => {
      const pocket = new PocketHandoffModule({
        screenLock: { onLockChange: () => () => {} },
        sessionCookie: async () => "linger_session=test",
        pollIntervalMs: 0,
        minRefreshGapMs: 0,
        readHerdrActivity: async () => ({
          available: false,
          workingCount: 0,
          blockedCount: 0,
        }),
        fetcher: async (input) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.includes("/another-me")) {
            return new Response(options.anotherMeBody, {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          if (url.includes("/rooms")) {
            return new Response(options.roomsBody, {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(
            JSON.stringify({
              decisions: [],
              running_room_ids: [],
              running_tasks: [],
              failed_rooms: [],
            }),
            { status: 200 },
          );
        },
      });

      const host = testHost(
        [
          stubModule("Config"),
          {
            ...stubModule("ComputerDaemon"),
            running: () => 0,
            executingOperations: () => 0,
            reportsExecutingOperations: () => true,
            modelInvokes: () => 0,
            state: () => "ready",
            connection: () => "connected",
          } as never,
          {
            ...stubModule("Status"),
            current: () => ({ tone: "online", label: "Online", running: 0 }),
          } as never,
          stubModule("Language"),
          pocket,
        ],
        { serverUrl: "http://127.0.0.1:8080", tenantId: "tenant-1" },
      );

      try {
        await host.start();
        await pocket.refreshNow();
        const targets = await pocket.ensureDropTargets();
        expect(targets.map((t) => t.roomId)).toEqual(options.expectedRoomIds);
      } finally {
        await host.stop("quit");
      }
    };

    try {
      // 1. /another-me returns 200 null -> sibling /rooms target preserved.
      await runMalformedCase({
        anotherMeBody: "null",
        roomsBody: JSON.stringify({
          items: [{ id: "r-ok", name: "Ops Room", kind: "group" }],
        }),
        expectedRoomIds: ["r-ok"],
      });

      // 2. /rooms returns 200 null -> sibling /another-me target preserved.
      await runMalformedCase({
        anotherMeBody: JSON.stringify({ room_id: "am-ok" }),
        roomsBody: "null",
        expectedRoomIds: ["am-ok"],
      });

      // 3. /rooms returns 200 with non-array items -> sibling /another-me target preserved.
      await runMalformedCase({
        anotherMeBody: JSON.stringify({ room_id: "am-ok" }),
        roomsBody: JSON.stringify({ items: { bad: true } }),
        expectedRoomIds: ["am-ok"],
      });

      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
