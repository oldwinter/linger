import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_QUICK_NOTE_ACCELERATOR,
  DEFAULT_QUICK_PANEL_ACCELERATOR,
  IPC,
  type DesktopQuickNoteShortcutPatch,
  type DesktopQuickNoteShortcutState,
} from "../../shared/api.js";
import type { OnboardingLxRadarSnapshot } from "../../shared/onboarding-lx.js";
import type { ConfigStore, DesktopConfig } from "../config.js";
import type { Logger } from "../log.js";
import { EventBus, type Module, type ModuleContext } from "../modules.js";
import { registerOnboardingLxDesktopIpc } from "./ipc.js";
import { OnboardingLxModule } from "./module.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function sampleRadar(): OnboardingLxRadarSnapshot {
  return {
    scannedAt: "2026-12-13T10:00:00.000Z",
    durationMs: 42,
    outboundBytes: 0,
    scanning: false,
    hardware: {
      platform: "darwin",
      arch: "arm64",
      totalMemoryBytes: 24 * 1024 ** 3,
      freeDiskBytes: 120 * 1024 ** 3,
      gpuName: "Apple M4",
      unifiedMemory: true,
      tier: "high",
      recommendedModelId: "qwen3-8b:Q4_K_M",
      recommendedModelName: "Qwen3 8B",
      recommendedModelBytes: 5.2 * 1024 ** 3,
      recommendedEngine: "mlx",
      diskSufficient: true,
      availableModels: [],
    },
    harnesses: [
      {
        id: "claude",
        label: "Claude Code",
        installed: true,
        authenticated: true,
        version: "1.0.0",
        source: "daemon",
      },
    ],
    engines: [
      {
        id: "ollama",
        label: "Ollama",
        status: "ready",
        baseUrl: "http://127.0.0.1:11434",
        modelCount: 2,
        models: ["qwen3:8b", "llama3.2:3b"],
        recommendedModel: "qwen3:8b",
        latencyMs: 12,
        localOnly: true,
      },
    ],
    installAudit: {
      schema: "linger.web-installer-audit/v1",
      verified: true,
      ed25519Verified: true,
      sha256AllVerified: true,
      installerVersion: "0.21.0",
      componentCount: 3,
      verifiedComponentCount: 3,
      totalBytesReceived: 84_000_000,
      domains: ["github.com"],
    },
    summary: {
      hasReadyLocalEngine: true,
      hasReadyHarness: true,
      hasMagpie: false,
      readyCount: 2,
      defaultRoute: "local",
    },
  };
}

function createHarness(initialConfig: Partial<DesktopConfig> = {}) {
  const userData = makeTempDir("lingerx-mod-ud-");
  const home = makeTempDir("lingerx-mod-home-");
  const bus = new EventBus();
  const logger: Logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as Logger;

  let configState: Partial<DesktopConfig> = { ...initialConfig };
  const config: ConfigStore = {
    get: () => configState as DesktopConfig,
    update: (patch: Partial<DesktopConfig>) => {
      configState = { ...configState, ...patch };
    },
    replace: (next: DesktopConfig) => {
      configState = { ...next };
    },
  } as unknown as ConfigStore;

  let openAtLogin = false;
  let hudVisible = false;
  let shortcutState: DesktopQuickNoteShortcutState = {
    enabled: true,
    accelerator: DEFAULT_QUICK_NOTE_ACCELERATOR,
    defaultAccelerator: DEFAULT_QUICK_NOTE_ACCELERATOR,
    registered: true,
    conflict: false,
    quickAskReasoningEffort: "default",
    quickPanel: {
      enabled: true,
      accelerator: DEFAULT_QUICK_PANEL_ACCELERATOR,
      defaultAccelerator: DEFAULT_QUICK_PANEL_ACCELERATOR,
      registered: true,
      conflict: false,
    },
  };

  const sentEvents: { channel: string; payload: unknown }[] = [];
  const mainWebContents = {
    isDestroyed: () => false,
    send: vi.fn((channel: string, payload: unknown) => {
      sentEvents.push({ channel, payload });
    }),
  };
  const showWindow = vi.fn();
  const showQuickNote = vi.fn();
  const grantsList: {
    grantId: string;
    label: string;
    path: string;
    access: "read_only" | "read_write";
  }[] = [];

  let localServerStatus: {
    localModels: { state: string };
    runtimes: readonly unknown[];
    location: { freeBytes: number };
    backgroundModel?: {
      model: string;
      state: "downloading" | "done" | "failed";
      completed: number;
      total?: number;
    };
  } = {
    localModels: { state: "checked" },
    runtimes: [],
    location: { freeBytes: 120 * 1024 ** 3 },
  };

  const modules = new Map<string, Module>();
  const localServer = {
    name: "LocalServer",
    dependsOn: [],
    home,
    status: () => localServerStatus,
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
    list: () => grantsList,
    pick: vi.fn(async (opts?: { access?: "read_only" | "read_write" }) => {
      const created = {
        grantId: "grant-1",
        label: "Obsidian Vault",
        path: "/Users/test/Obsidian",
        access: opts?.access ?? "read_only",
      };
      grantsList.push(created);
      bus.emit("grants.changed");
      return created;
    }),
    start: async () => {},
    stop: async () => {},
  } as unknown as Module;
  const globalShortcut = {
    name: "GlobalShortcut",
    dependsOn: [],
    state: () => shortcutState,
    update: vi.fn((patch: DesktopQuickNoteShortcutPatch) => {
      const currentQuickPanel = shortcutState.quickPanel;
      const nextAccel =
        patch.quickPanel?.accelerator === null
          ? DEFAULT_QUICK_PANEL_ACCELERATOR
          : (patch.quickPanel?.accelerator ??
            currentQuickPanel?.accelerator ??
            DEFAULT_QUICK_PANEL_ACCELERATOR);
      const conflict = nextAccel === DEFAULT_QUICK_NOTE_ACCELERATOR;
      shortcutState = {
        ...shortcutState,
        quickPanel: {
          enabled: patch.quickPanel?.enabled ?? true,
          accelerator: nextAccel,
          defaultAccelerator:
            currentQuickPanel?.defaultAccelerator ??
            DEFAULT_QUICK_PANEL_ACCELERATOR,
          registered: !conflict,
          conflict,
        },
      };
      bus.emit("shortcuts.changed");
      return shortcutState;
    }),
    start: async () => {},
    stop: async () => {},
  } as unknown as Module;
  const hudIsland = {
    name: "HudIsland",
    dependsOn: [],
    isEnabled: () => hudVisible,
    show: vi.fn(() => {
      hudVisible = true;
      bus.emit("hud-island.changed");
    }),
    hide: vi.fn(() => {
      hudVisible = false;
      bus.emit("hud-island.changed");
    }),
    start: async () => {},
    stop: async () => {},
  } as unknown as Module;
  const quickNote = {
    name: "QuickNote",
    dependsOn: [],
    show: showQuickNote,
    start: async () => {},
    stop: async () => {},
  } as unknown as Module;

  const scanRadar = vi.fn(async () => sampleRadar());
  const mod = new OnboardingLxModule({
    userData,
    version: "0.21.0",
    home,
    loginItem: {
      get: () => openAtLogin,
      set: (on) => {
        openAtLogin = on;
      },
    },
    scanRadar,
    now: () => Date.parse("2026-12-13T10:00:00.000Z"),
  });

  for (const m of [
    localServer,
    windowManager,
    workspaceGrants,
    globalShortcut,
    hudIsland,
    quickNote,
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

  return {
    mod,
    ctx,
    bus,
    userData,
    home,
    sentEvents,
    showWindow,
    showQuickNote,
    scanRadar,
    setLocalServerStatus: (next: typeof localServerStatus) => {
      localServerStatus = next;
    },
    getOpenAtLogin: () => openAtLogin,
    getHudVisible: () => hudVisible,
  };
}

describe("OnboardingLxModule headless native capability service", () => {
  it("runs headlessly without creating BrowserWindows and routes tray open events into the main window", async () => {
    const h = createHarness({ computerId: "comp_123" });
    await h.mod.start(h.ctx);
    await h.mod.refreshRadar();

    const state = h.mod.getState();
    expect(state.enrolled).toBe(true);
    expect(state.hudIslandEnabled).toBe(false);
    expect(state.radar.outboundBytes).toBe(0);
    expect(state.radar.installAudit?.ed25519Verified).toBe(true);
    expect(state.radar.summary.readyCount).toBe(2);

    h.bus.emit("onboarding-lx.open", { mode: "revisit", step: 1 });
    expect(h.showWindow).toHaveBeenCalledTimes(1);
    expect(h.sentEvents).toContainEqual({
      channel: IPC.onboardingLxOpenEvent,
      payload: { mode: "revisit", step: 1 },
    });

    await h.mod.stop();
  });

  it("handles shortcut conflict checks, Quick Panel rehearsal, login item, Dynamic Island HUD, and read-only folder grants via IPC", async () => {
    const h = createHarness();
    await h.mod.start(h.ctx);

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerOnboardingLxDesktopIpc((channel, fn) => {
      handlers.set(channel, fn);
    }, h.ctx);

    // Default shortcut -> Alt+Space -> conflict with Quick Note
    const altState = (await handlers.get(
      IPC.onboardingLxSetQuickPanelShortcut,
    )!("Alt+Space")) as ReturnType<OnboardingLxModule["getState"]>;
    expect(altState.shortcuts.quickPanel.accelerator).toBe("Alt+Space");
    expect(altState.shortcuts.quickPanel.conflict).toBe(false);

    const conflictState = (await handlers.get(
      IPC.onboardingLxSetQuickPanelShortcut,
    )!(DEFAULT_QUICK_NOTE_ACCELERATOR)) as ReturnType<
      OnboardingLxModule["getState"]
    >;
    expect(conflictState.shortcuts.quickPanel.conflict).toBe(true);

    // Quick Panel trial marks quick_panel milestone
    const afterTry = (await handlers.get(
      IPC.onboardingLxTryQuickPanel,
    )!()) as ReturnType<OnboardingLxModule["getState"]>;
    expect(h.showQuickNote).toHaveBeenCalledWith("ask");
    expect(afterTry.milestones.quick_panel).toBe("2026-12-13T10:00:00.000Z");

    // Login item and Dynamic Island toggles
    const loginOn = (await handlers.get(IPC.onboardingLxSetOpenAtLogin)!(
      true,
    )) as ReturnType<OnboardingLxModule["getState"]>;
    expect(loginOn.openAtLogin).toBe(true);
    expect(h.getOpenAtLogin()).toBe(true);

    const hudOn = (await handlers.get(IPC.onboardingLxSetHudIsland)!(
      true,
    )) as ReturnType<OnboardingLxModule["getState"]>;
    expect(hudOn.hudIslandEnabled).toBe(true);
    expect(h.getHudVisible()).toBe(true);

    // Read-only folder grant marks folder_grant milestone
    const folderResult = (await handlers.get(
      IPC.onboardingLxPickReadOnlyFolder,
    )!()) as Awaited<ReturnType<OnboardingLxModule["pickReadOnlyFolder"]>>;
    expect(folderResult.granted).toMatchObject({
      label: "Obsidian Vault",
      access: "read_only",
    });
    expect(folderResult.state.milestones.folder_grant).toBe(
      "2026-12-13T10:00:00.000Z",
    );

    // State patch updates completedAt / checklistDismissed / interfaceMode
    const patched = (await handlers.get(IPC.onboardingLxUpdateState)!({
      completedAt: "2026-12-13T10:05:00.000Z",
      checklistDismissed: true,
      interfaceMode: "expert",
    })) as ReturnType<OnboardingLxModule["getState"]>;
    expect(patched.completedAt).toBe("2026-12-13T10:05:00.000Z");
    expect(patched.checklistDismissed).toBe(true);
    expect(patched.interfaceMode).toBe("expert");

    // Reloading OnboardingLxModule from disk preserves completedAt and interfaceMode across restarts / port shifts.
    await h.mod.stop();
    const reloaded = new OnboardingLxModule({
      userData: h.userData,
      version: "0.21.0",
      home: h.home,
      loginItem: { get: () => false, set: () => {} },
      scanRadar: async () => sampleRadar(),
      now: () => Date.parse("2026-12-13T10:10:00.000Z"),
    });
    expect(reloaded.getState().completedAt).toBe("2026-12-13T10:05:00.000Z");
    expect(reloaded.getState().interfaceMode).toBe("expert");
    await h.mod.start(h.ctx);

    // Rejects invalid IPC input payloads
    expect(() =>
      handlers.get(IPC.onboardingLxSetOpenAtLogin)!("not-a-boolean"),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.onboardingLxUpdateState)!({ unknownField: 123 }),
    ).toThrow();
    expect(() =>
      handlers.get(IPC.onboardingLxUpdateState)!({ interfaceMode: "invalid" }),
    ).toThrow();

    await h.mod.stop();
  });

  it("tracks background downloads from LocalServer and records quick-panel.shown bus events", async () => {
    const h = createHarness();
    await h.mod.start(h.ctx);

    h.setLocalServerStatus({
      localModels: { state: "checked" },
      runtimes: [],
      location: { freeBytes: 120 * 1024 ** 3 },
      backgroundModel: {
        model: "qwen3-8b:Q4_K_M",
        state: "downloading",
        completed: 512,
        total: 1024,
      },
    });
    h.bus.emit("local-server.changed");
    expect(h.mod.getState().backgroundResume).toMatchObject({
      modelId: "qwen3-8b:Q4_K_M",
      completed: 512,
      total: 1024,
    });

    h.bus.emit("quick-panel.shown", "ask");
    expect(h.mod.getState().milestones.quick_panel).toBe(
      "2026-12-13T10:00:00.000Z",
    );

    await h.mod.stop();
  });
});
