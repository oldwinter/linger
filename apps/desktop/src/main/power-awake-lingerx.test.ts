import { mkdirSync, writeFileSync } from "node:fs";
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
});
