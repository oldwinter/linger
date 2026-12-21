import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  POWER_AWAKE_IPC,
  type PowerAwakeActiveBlockerMode,
  type PowerAwakeStateSnapshot,
} from "../shared/power-awake-api.js";
import { registerPowerAwakeIpc } from "./desktop-ipc-power-awake.js";
import { rejectForbiddenKeys } from "./desktop-ipc-sanitizers.js";
import {
  DEFAULT_RELEASE_DEBOUNCE_MS,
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
  readonly backgroundModelState?: () =>
    | { readonly model: string; readonly state: "downloading" | "done" }
    | undefined;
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

  it("filters out waiting_for_approval tasks in extractActivePocketRunIds", () => {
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
    ).toEqual(["pocket:task:active", "pocket:room:r3"]);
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
});
