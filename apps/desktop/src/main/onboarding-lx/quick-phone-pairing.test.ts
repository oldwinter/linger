import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../../shared/api.js";
import type {
  MobileCompanionCommand,
  MobileCompanionDeviceState,
  MobileCompanionPairingOutcome,
  MobileCompanionPairingState,
  MobileCompanionState,
} from "../../shared/mobile-companion.js";
import type { OnboardingLxRadarSnapshot } from "../../shared/onboarding-lx.js";
import type { ConfigStore, DesktopConfig } from "../config.js";
import type { Logger } from "../log.js";
import { EventBus, type Module, type ModuleContext } from "../modules.js";
import { registerOnboardingLxDesktopIpc } from "./ipc.js";
import { OnboardingLxModule } from "./module.js";
import type { QuickPhoneCompanionHost } from "./quick-phone-pairing.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.useRealTimers();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function minimalRadar(): OnboardingLxRadarSnapshot {
  return {
    scannedAt: "2026-12-13T10:00:00.000Z",
    durationMs: 12,
    outboundBytes: 0,
    scanning: false,
    hardware: {
      platform: "darwin",
      arch: "arm64",
      totalMemoryBytes: 24 * 1024 ** 3,
      unifiedMemory: true,
      tier: "high",
      diskSufficient: true,
      availableModels: [],
    },
    harnesses: [],
    engines: [],
    installAudit: null,
    summary: {
      hasReadyLocalEngine: false,
      hasReadyHarness: false,
      hasMagpie: false,
      readyCount: 0,
      defaultRoute: "local",
    },
  };
}

function createFakeCompanion(
  bus: EventBus,
  options: {
    initiallyEnabled?: boolean;
    reachableUrls?: readonly string[];
    now?: () => number;
  } = {},
) {
  let persistedEnabled = options.initiallyEnabled ?? false;
  let temporaryEnabled = false;
  let running = persistedEnabled;
  let pairing: MobileCompanionPairingState | undefined;
  let lastOutcome: MobileCompanionPairingOutcome | undefined;
  const devices: MobileCompanionDeviceState[] = [];
  const reachableUrls = options.reachableUrls ?? ["https://192.168.1.42:48210"];
  const now = options.now ?? (() => Date.now());
  let pairCounter = 0;

  const setTemporaryCalls: boolean[] = [];
  const persistCalls: number[] = [];
  const commands: MobileCompanionCommand[] = [];

  const buildState = (): MobileCompanionState => ({
    running,
    hostId: "host_studio",
    hostName: "Studio Mac",
    desktopVersion: "0.21.0",
    tlsFingerprint: "AA:BB:CC:DD:EE:FF",
    shortFingerprint: "AABB-CCDD",
    addresses: {
      lan: reachableUrls.length > 0 ? ["192.168.1.42"] : [],
      tailscale: [],
    },
    reachableUrls,
    listenPort: running ? 48210 : undefined,
    mdnsActive: running,
    config: {
      enabled: persistedEnabled,
      port: 48210,
      advertiseMdns: true,
      tls: true,
    },
    ...(pairing ? { pairing } : {}),
    ...(lastOutcome ? { lastPairingOutcome: lastOutcome } : {}),
    devices: [...devices],
  });

  const host: Module & QuickPhoneCompanionHost = {
    name: "MobileCompanion",
    dependsOn: [],
    start: async () => {},
    stop: async () => {},
    state: buildState,
    async setTemporaryPairingEnabled(enabled: boolean) {
      setTemporaryCalls.push(enabled);
      temporaryEnabled = enabled;
      running = persistedEnabled || temporaryEnabled;
      if (!running) pairing = undefined;
      bus.emit("mobile-companion.changed");
      return buildState();
    },
    persistEnabledWithoutRestart() {
      persistCalls.push(now());
      temporaryEnabled = false;
      persistedEnabled = true;
      running = true;
      bus.emit("mobile-companion.changed");
      return buildState();
    },
    async runCommand(command: MobileCompanionCommand) {
      commands.push(command);
      if (command.op === "pairing.open") {
        if (!running) {
          throw new Error("Enable Mobile Companion before opening pairing.");
        }
        pairCounter += 1;
        pairing = {
          pairId: `pair_${pairCounter}`,
          pin: "482915",
          pairingUri: `lingerx://pair?v=1&host=192.168.1.42&port=48210&tls=1&fp=AABBCCDD&code=sec_${pairCounter}&name=Studio%20Mac`,
          qrSvg:
            "<svg viewBox='0 0 10 10'><rect width='10' height='10'/></svg>",
          expiresAt: now() + 5 * 60_000,
        };
        lastOutcome = undefined;
        bus.emit("mobile-companion.changed");
      } else if (command.op === "pairing.close") {
        pairing = undefined;
        lastOutcome = { kind: "closed", at: now() };
        bus.emit("mobile-companion.changed");
      }
      return buildState();
    },
  };

  const simulatePhonePaired = (deviceName = "Pixel 9") => {
    const id = `dev_${devices.length + 1}`;
    pairing = undefined;
    devices.push({
      deviceId: id,
      deviceName,
      platform: "android",
      createdAt: new Date(now()).toISOString(),
      lastSeenAt: new Date(now()).toISOString(),
      sessionMode: "dedicated",
      activeSse: true,
      activeConnections: 1,
    });
    lastOutcome = {
      kind: "paired",
      at: now(),
      deviceId: id,
      deviceName,
    };
    bus.emit("mobile-companion.changed");
  };

  return {
    host,
    simulatePhonePaired,
    isPersistedEnabled: () => persistedEnabled,
    isRunning: () => running,
    setTemporaryCalls,
    persistCalls,
    commands,
  };
}

function createModuleHarness(
  options: {
    initiallyEnabled?: boolean;
    reachableUrls?: readonly string[];
    timeoutMs?: number;
    now?: () => number;
  } = {},
) {
  const userData = makeTempDir("lingerx-qpair-ud-");
  const home = makeTempDir("lingerx-qpair-home-");
  const bus = new EventBus();
  const now = options.now ?? (() => Date.parse("2026-12-13T10:00:00.000Z"));
  const companion = createFakeCompanion(bus, {
    initiallyEnabled: options.initiallyEnabled,
    reachableUrls: options.reachableUrls,
    now,
  });

  const logger: Logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger;

  let configState: Partial<DesktopConfig> = {
    computerId: "comp_1",
    serverUrl: "http://127.0.0.1:8080",
  };
  const config: ConfigStore = {
    get: () => configState as DesktopConfig,
    update: (patch: Partial<DesktopConfig>) => {
      configState = { ...configState, ...patch };
    },
    replace: (next: DesktopConfig) => {
      configState = { ...next };
    },
  } as unknown as ConfigStore;

  const sentEvents: { channel: string; payload: unknown }[] = [];
  const mainWebContents = {
    isDestroyed: () => false,
    send: vi.fn((channel: string, payload: unknown) => {
      sentEvents.push({ channel, payload });
    }),
  };
  const showWindow = vi.fn();

  const modules = new Map<string, Module>();
  const localServer = {
    name: "LocalServer",
    dependsOn: [],
    home,
    status: () => ({
      localModels: { state: "checked" },
      runtimes: [],
      location: { freeBytes: 120 * 1024 ** 3 },
    }),
    start: async () => {},
    stop: async () => {},
  } as unknown as Module;
  const windowManager = {
    name: "WindowManager",
    dependsOn: [],
    show: showWindow,
    webContents: () => mainWebContents,
    start: async () => {},
    stop: async () => {},
  } as unknown as Module;
  const workspaceGrants = {
    name: "WorkspaceGrants",
    dependsOn: [],
    list: () => [],
    start: async () => {},
    stop: async () => {},
  } as unknown as Module;

  const mod = new OnboardingLxModule({
    userData,
    version: "0.21.0",
    home,
    loginItem: { get: () => false, set: () => {} },
    scanRadar: async () => minimalRadar(),
    ...(options.timeoutMs !== undefined
      ? { quickPairingTimeoutMs: options.timeoutMs }
      : {}),
    now,
  });

  for (const m of [
    localServer,
    windowManager,
    workspaceGrants,
    companion.host,
    mod,
  ]) {
    modules.set(m.name, m);
  }

  const ctx: ModuleContext = {
    config,
    log: logger,
    bus,
    get: <T extends Module>(name: string): T => {
      const found = modules.get(name);
      if (!found) throw new Error(`Unknown module ${name}`);
      return found as T;
    },
  };

  return { mod, ctx, bus, companion, sentEvents, showWindow };
}

describe("QuickPhonePairingController & OnboardingLx quick phone pairing IPC", () => {
  it("temporarily activates Mobile Companion when originally disabled and shuts it down cleanly on unpaired close", async () => {
    const h = createModuleHarness({ initiallyEnabled: false });
    await h.mod.start(h.ctx);

    expect(h.companion.isRunning()).toBe(false);
    expect(h.companion.isPersistedEnabled()).toBe(false);

    const started = await h.mod.startQuickPhonePairing();
    expect(started.status).toBe("ready");
    expect(started.active).toBe(true);
    expect(started.temporaryActivation).toBe(true);
    expect(started.originallyEnabled).toBe(false);
    expect(started.gatewayRunning).toBe(true);
    expect(started.pairing?.pin).toBe("482915");
    expect(started.pairing?.pairingUri).toContain("lingerx://pair?");
    // Never persists enabled=true before a real phone actually pairs.
    expect(h.companion.isPersistedEnabled()).toBe(false);

    // Re-calling start (refreshing QR) preserves temporaryActivation & originallyEnabled=false.
    const refreshed = await h.mod.startQuickPhonePairing();
    expect(refreshed.temporaryActivation).toBe(true);
    expect(refreshed.originallyEnabled).toBe(false);
    expect(refreshed.pairing?.pairId).toBe("pair_2");

    // Closing without pairing silently stops the temporary gateway.
    const stopped = await h.mod.stopQuickPhonePairing();
    expect(stopped.status).toBe("idle");
    expect(stopped.active).toBe(false);
    expect(stopped.temporaryActivation).toBe(false);
    expect(h.companion.isRunning()).toBe(false);
    expect(h.companion.isPersistedEnabled()).toBe(false);
    expect(h.mod.getState().milestones.phone_paired).toBeUndefined();

    await h.mod.stop();
  });

  it("auto-closes the temporary pairing channel after timeout when no phone pairs", async () => {
    vi.useFakeTimers();
    const h = createModuleHarness({
      initiallyEnabled: false,
      timeoutMs: 180_000,
    });
    await h.mod.start(h.ctx);

    const started = await h.mod.startQuickPhonePairing();
    expect(started.status).toBe("ready");
    expect(h.companion.isRunning()).toBe(true);

    await vi.advanceTimersByTimeAsync(180_050);

    expect(h.companion.isRunning()).toBe(false);
    expect(h.companion.isPersistedEnabled()).toBe(false);
    expect(h.mod.getQuickPhonePairingState().status).toBe("idle");

    await h.mod.stop();
  });

  it("never disables Mobile Companion on modal close when it was already enabled", async () => {
    const h = createModuleHarness({ initiallyEnabled: true });
    await h.mod.start(h.ctx);

    expect(h.companion.isRunning()).toBe(true);
    expect(h.companion.isPersistedEnabled()).toBe(true);

    const started = await h.mod.startQuickPhonePairing();
    expect(started.status).toBe("ready");
    expect(started.temporaryActivation).toBe(false);
    expect(started.originallyEnabled).toBe(true);

    await h.mod.stopQuickPhonePairing();
    expect(h.companion.isRunning()).toBe(true);
    expect(h.companion.isPersistedEnabled()).toBe(true);
    expect(h.companion.setTemporaryCalls).toEqual([]);

    await h.mod.stop();
  });

  it("promotes temporary activation to persistent enabled state on pairing success and checks off phone_paired milestone", async () => {
    const h = createModuleHarness({ initiallyEnabled: false });
    await h.mod.start(h.ctx);

    await h.mod.startQuickPhonePairing();
    expect(h.companion.isPersistedEnabled()).toBe(false);

    h.companion.simulatePhonePaired("Pixel 9 Pro");

    const afterPair = h.mod.getQuickPhonePairingState();
    expect(afterPair.status).toBe("paired");
    expect(afterPair.temporaryActivation).toBe(false);
    expect(afterPair.lastPairedDevice?.deviceName).toBe("Pixel 9 Pro");
    expect(h.companion.isPersistedEnabled()).toBe(true);
    expect(h.companion.persistCalls).toHaveLength(1);
    expect(h.mod.getState().milestones.phone_paired).toBe(
      "2026-12-13T10:00:00.000Z",
    );

    // Closing the modal after pairing keeps the promoted companion gateway running.
    await h.mod.stopQuickPhonePairing();
    expect(h.companion.isRunning()).toBe(true);
    expect(h.companion.isPersistedEnabled()).toBe(true);

    await h.mod.stop();
  });

  it("routes quick phone pairing IPC and tray pair_phone surface open events to the main window", async () => {
    const h = createModuleHarness({ initiallyEnabled: false });
    await h.mod.start(h.ctx);

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerOnboardingLxDesktopIpc((channel, fn) => {
      handlers.set(channel, fn);
    }, h.ctx);

    handlers.get(IPC.onboardingLxOpen)!({
      mode: "revisit",
      surface: "pair_phone",
    });
    expect(h.showWindow).toHaveBeenCalledTimes(1);
    expect(h.sentEvents).toContainEqual({
      channel: IPC.onboardingLxOpenEvent,
      payload: { mode: "revisit", surface: "pair_phone" },
    });

    const startState = (await handlers.get(
      IPC.onboardingLxQuickPhoneStart,
    )!()) as ReturnType<OnboardingLxModule["getQuickPhonePairingState"]>;
    expect(startState.status).toBe("ready");
    expect(startState.temporaryActivation).toBe(true);

    const polled = handlers.get(
      IPC.onboardingLxQuickPhoneState,
    )!() as ReturnType<OnboardingLxModule["getQuickPhonePairingState"]>;
    expect(polled.pairing?.pin).toBe("482915");

    const stopState = (await handlers.get(
      IPC.onboardingLxQuickPhoneStop,
    )!()) as ReturnType<OnboardingLxModule["getQuickPhonePairingState"]>;
    expect(stopState.status).toBe("idle");
    expect(h.companion.isRunning()).toBe(false);

    await h.mod.stop();
  });
});
