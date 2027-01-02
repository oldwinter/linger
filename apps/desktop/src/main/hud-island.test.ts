import {
  mkdtempSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { requestBodyText } from "@linger/service-kit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HUD_ISLAND_IPC, type HudNeedsYouItem } from "../shared/hud-island.js";

const fake = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */

  interface MockEvent {
    readonly sender?: unknown;
    readonly senderFrame?: { readonly url: string } | null;
  }
  type Handler = (event: MockEvent, ...args: unknown[]) => unknown;

  const handlers = new Map<string, Handler>();
  const listeners = new Map<string, Handler>();
  let protocolHandler: ((request: Request) => Response) | undefined;
  let headlessSwitch = "";

  const pages = {
    protocol: {
      handle: (_scheme: string, fn: (request: Request) => Response) => {
        protocolHandler = fn;
      },
      unhandle: () => {
        protocolHandler = undefined;
      },
    },
  };

  const theme = Object.assign(new EventEmitter(), {
    shouldUseDarkColors: false,
  });

  const screen = Object.assign(new EventEmitter(), {
    workArea: { x: 0, y: 25, width: 1440, height: 875 },
    getPrimaryDisplay() {
      return { workArea: this.workArea };
    },
    getDisplayMatching() {
      return { workArea: this.workArea };
    },
  });

  const windows: FakeWindow[] = [];

  class FakeWindow extends EventEmitter {
    readonly options: Record<string, unknown>;
    bounds: { x: number; y: number; width: number; height: number };
    destroyed = false;
    visible = false;
    readonly webContents = {
      on: () => {},
      setWindowOpenHandler: () => {},
      send: vi.fn(),
    };
    loadURL = vi.fn(async () => {});
    show = vi.fn(() => {
      this.visible = true;
    });
    showInactive = vi.fn(() => {
      this.visible = true;
    });
    hide = vi.fn(() => {
      this.visible = false;
    });
    focus = vi.fn();
    destroy = vi.fn(() => {
      this.destroyed = true;
      this.emit("closed");
    });
    isDestroyed = vi.fn(() => this.destroyed);
    setBackgroundColor = vi.fn();
    setTitle = vi.fn();
    setAlwaysOnTop = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setMenuBarVisibility = vi.fn();
    getBounds = vi.fn(() => ({ ...this.bounds }));
    setBounds = vi.fn(
      (next: { x: number; y: number; width: number; height: number }) => {
        this.bounds = { ...next };
        this.emit("moved");
      },
    );

    constructor(options: Record<string, unknown>) {
      super();
      this.options = options;
      this.bounds = {
        x: Number(options.x ?? 0),
        y: Number(options.y ?? 0),
        width: Number(options.width ?? 392),
        height: Number(options.height ?? 80),
      };
      windows.push(this);
    }

    simulateUserDrag(x: number, y: number): void {
      this.bounds = { ...this.bounds, x, y };
      this.emit("moved");
    }
  }

  return {
    handlers,
    listeners,
    pages,
    theme,
    screen,
    windows,
    FakeWindow,
    getProtocolHandler: () => protocolHandler,
    getHeadlessSwitch: () => headlessSwitch,
    setHeadlessSwitch: (v: string) => {
      headlessSwitch = v;
    },
  };
});

vi.mock("electron", () => ({
  app: {
    commandLine: {
      getSwitchValue: (name: string) =>
        name === "ozone-platform" ? fake.getHeadlessSwitch() : "",
    },
  },
  BrowserWindow: fake.FakeWindow,
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => fake.handlers.set(channel, handler),
    removeHandler: (channel: string) => fake.handlers.delete(channel),
    on: (
      channel: string,
      listener: (event: unknown, ...args: unknown[]) => void,
    ) => fake.listeners.set(channel, listener),
    removeListener: (
      channel: string,
      listener: (event: unknown, ...args: unknown[]) => unknown,
    ) => {
      if (fake.listeners.get(channel) === listener) {
        fake.listeners.delete(channel);
      }
    },
  },
  nativeTheme: fake.theme,
  screen: fake.screen,
  session: { fromPartition: () => fake.pages },
}));
vi.mock("../shell/hud-island.html", () => ({
  default: '<html lang="en"><script>/* hud-island */</script></html>',
}));
vi.mock("../shell/messages.html", () => ({
  default: "<script>/* messages */</script>",
}));

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };

const {
  DECISION_CONFIRM_HOLD_MS,
  HANDOFF_GHOST_HIDE_MS,
  HUD_CONFIRM_HEIGHT,
  HUD_EXPANDED_MAX_HEIGHT,
  HUD_EXPANDED_WIDTH,
  HUD_ISLAND_URL,
  HUD_PILL_HEIGHT,
  HUD_PILL_WIDTH,
  HudIslandModule,
  LIVE_PULSE_COMPLETION_HOLD_MS,
  formatAcceleratorCompact,
  hudClampBounds,
  hudDefaultPosition,
  hudIslandInset,
  hudResizeCenteredBounds,
  hudWindowOptions,
  readValidatedDropFile,
  validateDropFilePath,
} = await import("./hud-island.js");
const { LanguageModule } = await import("./language.js");
const { EventBus } = await import("./modules.js");
const { stubModule, testHost } = await import("./test-support.js");

const SERVER = "http://127.0.0.1:4310";
const TENANT = "tenant-1";
const COOKIE = "session=hud-cookie";

const tempDirs: string[] = [];
function makeTempDir(prefix = "linger-hud-test-"): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface FixtureOptions {
  platform?: NodeJS.Platform;
  enabled?: boolean;
  needsYouItems?: HudNeedsYouItem[];
  activeCount?: number;
  cookie?: string | undefined;
  fetcher?: typeof fetch;
  systemLanguages?: string[];
  homeDir?: string;
  userDataDir?: string;
  localServerRootDir?: string | (() => string | undefined);
  extraBlockedRoots?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  maxDropFileBytes?: number;
  maxDropTotalBytes?: number;
}

async function createFixture(options: FixtureOptions = {}) {
  let locked = false;
  let activeCount = options.activeCount ?? 0;
  let needsYouItems: HudNeedsYouItem[] = [...(options.needsYouItems ?? [])];
  const dropTargets = [
    { roomId: "room-am", label: "Another Me", isDefault: true },
    { roomId: "room-eng", label: "Code Reviewer" },
  ];
  const openInMainWindow = vi.fn();
  const openQuickPanel = vi.fn();
  const refreshNow = vi.fn(async () => {});
  const removeDecisionOptimistically = vi.fn((decisionId: string) => {
    needsYouItems = needsYouItems.filter((i) => i.decisionId !== decisionId);
    bus.emit("pocket-handoff.updated");
  });

  const bus = new EventBus();
  const language = new LanguageModule({
    systemLanguages: () => options.systemLanguages ?? ["en-US"],
  });
  const pocketHandoff = {
    ...stubModule("PocketHandoff"),
    isScreenLocked: () => locked,
    buildSummary: () => ({
      active_count: activeCount,
      needs_you_count: needsYouItems.length,
      primary_agent_label: needsYouItems[0]?.requesterName ?? "Another Me",
      ...(activeCount > 0
        ? { progress_current: 1, progress_total: activeCount + 1 }
        : {}),
      risk_tier: needsYouItems[0]?.riskTier ?? "none",
    }),
    snapshot: () => ({
      locked,
      lockedHandoffActive:
        locked && (activeCount > 0 || needsYouItems.length > 0),
      online: true,
      authenticated: true,
      summary: {
        active_count: activeCount,
        needs_you_count: needsYouItems.length,
        primary_agent_label: needsYouItems[0]?.requesterName ?? "Another Me",
        ...(activeCount > 0
          ? { progress_current: 1, progress_total: activeCount + 1 }
          : {}),
        risk_tier: needsYouItems[0]?.riskTier ?? "none",
      },
      needsYouItems,
      dropTargets,
      herdrWorkingCount: 0,
      herdrBlockedCount: 0,
    }),
    ensureDropTargets: vi.fn(async () => dropTargets),
    refreshNow,
    removeDecisionOptimistically,
  };

  const sessionCookie = vi.fn(async () =>
    "cookie" in options ? options.cookie : COOKIE,
  );
  const fetcher =
    options.fetcher ?? vi.fn(async () => new Response(null, { status: 200 }));
  const module = new HudIslandModule({
    preload: "/preload/hud-island.cjs",
    sessionCookie,
    platform: options.platform ?? "darwin",
    fetcher,
    homeDir: options.homeDir,
    userDataDir: options.userDataDir,
    localServerRootDir: options.localServerRootDir,
    extraBlockedRoots: options.extraBlockedRoots,
    env: options.env,
    openInMainWindow,
    openQuickPanel,
    maxDropFileBytes: options.maxDropFileBytes,
    maxDropTotalBytes: options.maxDropTotalBytes,
  });

  const host = testHost(
    [
      stubModule("Config"),
      language,
      {
        ...stubModule("Status"),
        current: () => ({
          tone: activeCount > 0 ? "busy" : "online",
          label:
            activeCount > 0 ? `Running ${activeCount} Tasks` : "Online · Idle",
          running: activeCount,
        }),
      } as never,
      pocketHandoff,
      module,
    ],
    {
      serverUrl: SERVER,
      tenantId: TENANT,
      computerId: "comp-1",
      ...(options.enabled
        ? { hudIsland: { enabled: true, anchor: "top-center" } }
        : {}),
    },
    bus,
  );

  await host.start();
  return {
    bus,
    host,
    language,
    module,
    openInMainWindow,
    openQuickPanel,
    refreshNow,
    removeDecisionOptimistically,
    sessionCookie,
    setLocked(next: boolean) {
      locked = next;
      bus.emit("pocket-handoff.lock-changed", { locked: next });
    },
    setActiveCount(next: number) {
      activeCount = next;
      bus.emit("pocket-handoff.updated");
    },
    setNeedsYou(items: HudNeedsYouItem[]) {
      needsYouItems = items;
      bus.emit("pocket-handoff.updated");
    },
    latestWindow() {
      return fake.windows[fake.windows.length - 1];
    },
  };
}

beforeEach(() => {
  fake.handlers.clear();
  fake.listeners.clear();
  fake.windows.length = 0;
  fake.theme.shouldUseDarkColors = false;
  fake.theme.removeAllListeners();
  fake.screen.removeAllListeners();
  fake.screen.workArea = { x: 0, y: 25, width: 1440, height: 875 };
  fake.setHeadlessSwitch("");
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("HUD Island geometry and window options", () => {
  it("uses frameless transparent shadow-inset geometry on macOS/Windows and centers below menu bar", () => {
    const workArea = { x: 0, y: 25, width: 1440, height: 875 };
    const mac = hudWindowOptions("darwin", workArea);
    expect(mac.frame).toBe(false);
    expect(mac.transparent).toBe(true);
    expect(mac.hasShadow).toBe(false);
    expect(mac.roundedCorners).toBe(false);
    expect(mac.resizable).toBe(false);
    expect(mac.show).toBe(false);
    expect(mac.width).toBe(HUD_PILL_WIDTH + hudIslandInset("darwin") * 2);
    expect(mac.height).toBe(HUD_PILL_HEIGHT + hudIslandInset("darwin") * 2);

    const topCenter = hudDefaultPosition(
      { width: mac.width, height: mac.height },
      workArea,
      "top-center",
      hudIslandInset("darwin"),
    );
    expect(topCenter).toEqual({
      x: Math.round((1440 - mac.width) / 2),
      y: 25,
    });

    const partialInsetTop = hudDefaultPosition(
      { width: mac.width, height: mac.height },
      workArea,
      "top-center",
      4,
    );
    expect(partialInsetTop.y).toBe(25 + 4);

    const linuxTopCenter = hudDefaultPosition(
      { width: HUD_PILL_WIDTH, height: HUD_PILL_HEIGHT },
      workArea,
      "top-center",
      hudIslandInset("linux"),
    );
    expect(linuxTopCenter).toEqual({
      x: Math.round((1440 - HUD_PILL_WIDTH) / 2),
      y: 25 + 8,
    });

    const bottomRight = hudDefaultPosition(
      { width: mac.width, height: mac.height },
      workArea,
      "bottom-right",
      hudIslandInset("darwin"),
    );
    expect(bottomRight.x).toBeGreaterThan(topCenter.x);
    expect(bottomRight.y).toBeGreaterThan(topCenter.y);

    const linux = hudWindowOptions("linux", workArea);
    expect(linux.transparent).toBe(false);
    expect(linux.width).toBe(HUD_PILL_WIDTH);
    expect(linux.height).toBe(HUD_PILL_HEIGHT);
  });

  it("clamps expanded bounds inside the workArea when near screen edges", () => {
    const workArea = { x: 0, y: 25, width: 1440, height: 875 };
    const clamped = hudClampBounds(
      { x: 1300, y: 800 },
      { width: 392, height: 252 },
      workArea,
    );
    expect(clamped).toEqual({
      x: 1440 - 392,
      y: 25 + 875 - 252,
      width: 392,
      height: 252,
    });
  });
});

describe("validateDropFilePath", () => {
  it("accepts regular local files <= 20 MB and rejects symlinks, oversized files, and sensitive paths", () => {
    const root = makeTempDir();
    const fakeHome = path.join(root, "home");
    const userData = path.join(root, "user-data");
    mkdirSync(path.join(fakeHome, ".lingerx"), { recursive: true });
    mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
    mkdirSync(userData, { recursive: true });

    const normalFile = path.join(root, "screenshot.png");
    writeFileSync(normalFile, Buffer.from([1, 2, 3, 4]));

    const valid = validateDropFilePath(normalFile, {
      homeDir: fakeHome,
      userDataDir: userData,
    });
    expect(valid).toEqual({
      ok: true,
      resolvedPath: expect.any(String),
      filename: "screenshot.png",
      size: 4,
      mediaType: "image/png",
      dev: expect.any(BigInt),
      ino: expect.any(BigInt),
    });

    const lingerSecret = path.join(fakeHome, ".lingerx", "token.json");
    writeFileSync(lingerSecret, "{}");
    expect(
      validateDropFilePath(lingerSecret, {
        homeDir: fakeHome,
        userDataDir: userData,
      }),
    ).toEqual({ ok: false, reason: "unsafe_path" });

    const sshKey = path.join(fakeHome, ".ssh", "id_ed25519");
    writeFileSync(sshKey, "secret");
    expect(
      validateDropFilePath(sshKey, {
        homeDir: fakeHome,
        userDataDir: userData,
      }),
    ).toEqual({ ok: false, reason: "unsafe_path" });

    const credFile = path.join(userData, "credential.json");
    writeFileSync(credFile, "{}");
    expect(
      validateDropFilePath(credFile, {
        homeDir: fakeHome,
        userDataDir: userData,
      }),
    ).toEqual({ ok: false, reason: "unsafe_path" });

    const symlinkPath = path.join(root, "link.png");
    symlinkSync(normalFile, symlinkPath);
    expect(
      validateDropFilePath(symlinkPath, {
        homeDir: fakeHome,
        userDataDir: userData,
      }),
    ).toEqual({ ok: false, reason: "unsafe_path" });

    // Oversized file (> custom maxBytes).
    expect(
      validateDropFilePath(normalFile, {
        homeDir: fakeHome,
        userDataDir: userData,
        maxBytes: 2,
      }),
    ).toEqual({ ok: false, reason: "too_large" });

    // Case-insensitive credential filenames, .env*, private key extensions, and
    // additional sensitive credential roots (.orca, Keychains, .docker, etc.).
    mkdirSync(path.join(fakeHome, ".orca"), { recursive: true });
    mkdirSync(path.join(fakeHome, "Library", "Keychains"), { recursive: true });
    mkdirSync(path.join(fakeHome, ".docker"), { recursive: true });
    const blockedSamples = [
      path.join(root, "Credential.json"),
      path.join(root, "CREDENTIAL.JSON"),
      path.join(root, ".env"),
      path.join(root, ".env.local"),
      path.join(root, ".ENV.PRODUCTION"),
      path.join(root, "server.PEM"),
      path.join(root, "private.key"),
      path.join(root, "AuthKey.p8"),
      path.join(root, "bundle.p12"),
      path.join(root, "id_rsa"),
      path.join(root, "ID_ED25519"),
      path.join(fakeHome, ".orca", "state.json"),
      path.join(fakeHome, "Library", "Keychains", "login.keychain-db"),
      path.join(fakeHome, ".docker", "config.json"),
      path.join(fakeHome, ".npmrc"),
      path.join(fakeHome, ".pypirc"),
      path.join(fakeHome, ".git-credentials"),
    ];
    for (const sample of blockedSamples) {
      writeFileSync(sample, "secret");
      expect(
        validateDropFilePath(sample, {
          homeDir: fakeHome,
          userDataDir: userData,
          platform: "darwin",
        }),
        `expected ${sample} to be rejected`,
      ).toEqual({ ok: false, reason: "unsafe_path" });
    }
  });
});

describe("HudIslandModule", () => {
  it("never steals keyboard focus on passive state transitions and focuses only on explicit click or focus()", async () => {
    const f = await createFixture({ enabled: true });
    const win = f.latestWindow()!;
    win.emit("ready-to-show");

    expect(win.showInactive).toHaveBeenCalledOnce();
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();

    // Transition ambient -> live_pulse -> needs_you without stealing focus.
    f.setActiveCount(2);
    expect(f.module.snapshot().state).toBe("live_pulse");
    expect(f.module.snapshot().livePulse?.extraCount).toBe(1);
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();

    f.setNeedsYou([
      {
        decisionId: "dec-1",
        expectedVersion: 1,
        roomId: "room-1",
        roomName: "Build",
        requesterName: "Builder",
        kind: "runtime_permission",
        title: "Read git status",
        riskTier: "low",
        canInlineApprove: true,
        requiresSecondStepConfirm: false,
      },
    ]);
    expect(f.module.snapshot().state).toBe("needs_you");
    expect(win.show).not.toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();

    // Explicit focus() or click focusSelf does focus the HUD.
    f.module.focus();
    expect(win.focus).toHaveBeenCalledTimes(1);

    fake.listeners.get(HUD_ISLAND_IPC.focusSelf)!({
      sender: win.webContents,
      senderFrame: { url: HUD_ISLAND_URL },
    });
    expect(win.focus).toHaveBeenCalledTimes(2);

    await f.host.stop("quit");
  });

  it("holds live_pulse for 4s after completion and collapses cleanly into handoff_ghost on lock-screen", async () => {
    vi.useFakeTimers();
    const f = await createFixture({ enabled: true });
    const win = f.latestWindow()!;
    win.emit("ready-to-show");

    f.setActiveCount(2);
    expect(f.module.snapshot().state).toBe("live_pulse");

    f.setActiveCount(0);
    expect(f.module.snapshot().state).toBe("live_pulse");
    expect(f.module.snapshot().livePulse?.completedRecently).toBe(true);

    vi.advanceTimersByTime(LIVE_PULSE_COMPLETION_HOLD_MS);
    expect(f.module.snapshot().state).toBe("ambient");

    // Screen lock transitions to handoff_ghost and hides after brief collapse delay.
    f.setLocked(true);
    expect(f.module.snapshot().state).toBe("handoff_ghost");
    expect(win.hide).not.toHaveBeenCalled();
    vi.advanceTimersByTime(HANDOFF_GHOST_HIDE_MS);
    expect(win.hide).toHaveBeenCalledOnce();

    // Unlock restores without stealing focus.
    win.showInactive.mockClear();
    f.setLocked(false);
    expect(f.module.snapshot().state).toBe("ambient");
    expect(win.showInactive).toHaveBeenCalled();
    expect(win.focus).not.toHaveBeenCalled();

    await f.host.stop("quit");
  });

  it("persists dragged coordinates in config, pushes hasCustomPosition updates, and resets to top center on demand", async () => {
    const f = await createFixture({ enabled: true });
    const win = f.latestWindow()!;
    win.emit("ready-to-show");

    expect(f.module.hasCustomPosition()).toBe(false);
    expect(f.module.snapshot().hasCustomPosition).toBe(false);
    win.webContents.send.mockClear();

    win.simulateUserDrag(120, 200);
    expect(f.module.hasCustomPosition()).toBe(true);
    expect(f.host.ctx.config.get().hudIsland?.position).toEqual({
      x: 120,
      y: 200,
    });
    expect(win.webContents.send).toHaveBeenLastCalledWith(
      HUD_ISLAND_IPC.stateChanged,
      expect.objectContaining({ hasCustomPosition: true }),
    );

    f.module.resetPosition();
    expect(f.module.hasCustomPosition()).toBe(false);
    expect(f.host.ctx.config.get().hudIsland?.position).toBeUndefined();
    expect(win.getBounds().y).toBe(25);
    expect(win.webContents.send).toHaveBeenLastCalledWith(
      HUD_ISLAND_IPC.stateChanged,
      expect.objectContaining({ hasCustomPosition: false }),
    );

    await f.host.stop("quit");
  });

  it("keeps Needs You collapsed across repeated polls and re-expands only on unseen decisions", async () => {
    const item1: HudNeedsYouItem = {
      decisionId: "dec-1",
      expectedVersion: 1,
      roomId: "room-1",
      roomName: "Build",
      requesterName: "Builder",
      kind: "runtime_permission",
      title: "Run lint",
      riskTier: "low",
      canInlineApprove: true,
      requiresSecondStepConfirm: false,
    };
    const item2: HudNeedsYouItem = {
      ...item1,
      decisionId: "dec-2",
      title: "Run tests",
    };
    const item3: HudNeedsYouItem = {
      ...item1,
      decisionId: "dec-3",
      title: "Deploy staging",
      actionSummary: "Runs staging rollout",
      riskTier: "high",
      requiresSecondStepConfirm: true,
    };

    const pad = hudIslandInset("darwin") * 2;
    const f = await createFixture({
      enabled: true,
      needsYouItems: [item1, item2],
    });
    const win = f.latestWindow()!;
    win.emit("ready-to-show");

    // Initial arrival auto-expands.
    f.setNeedsYou([item1, item2]);
    expect(win.getBounds().height).toBeGreaterThan(HUD_PILL_HEIGHT + pad);

    // User collapses Needs You and syncs the collapsed signature to main.
    fake.listeners.get(HUD_ISLAND_IPC.setExpanded)!(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      { expanded: false, collapsedNeedsYouSignature: "dec-1,dec-2" },
    );
    expect(win.getBounds().height).toBe(HUD_PILL_HEIGHT + pad);

    // Repeated 20s polls with the same items must NOT bounce open.
    win.setBounds.mockClear();
    f.setNeedsYou([item1, item2]);
    f.setNeedsYou([item2, item1]);
    expect(win.setBounds).not.toHaveBeenCalled();
    expect(win.getBounds().height).toBe(HUD_PILL_HEIGHT + pad);

    // A strict subset of dismissed IDs also stays collapsed.
    f.setNeedsYou([item1]);
    expect(win.setBounds).not.toHaveBeenCalled();
    expect(win.getBounds().height).toBe(HUD_PILL_HEIGHT + pad);

    // A genuinely new unseen decision ID re-expands smoothly with full height budget.
    f.setNeedsYou([item1, item3]);
    expect(win.getBounds().height).toBeGreaterThan(HUD_PILL_HEIGHT + pad);

    // Expanded height allows up to HUD_EXPANDED_MAX_HEIGHT (396px).
    expect(HUD_EXPANDED_MAX_HEIGHT).toBe(396);
    fake.listeners.get(HUD_ISLAND_IPC.setExpanded)!(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      { expanded: true, height: 396, collapsedNeedsYouSignature: null },
    );
    expect(win.getBounds().height).toBe(396 + pad);
    expect(win.getBounds().width).toBe(HUD_EXPANDED_WIDTH + pad);

    await f.host.stop("quit");
  });

  it("resizes horizontally around center via hudResizeCenteredBounds, formats shortcuts, serves Geist font, and supports Quick Panel + Hub drawer IPC", async () => {
    const workArea = { x: 0, y: 25, width: 1440, height: 875 };
    const expanded = hudResizeCenteredBounds(
      { x: 540, y: 25, width: 360, height: 76 },
      { width: 436, height: 300 },
      workArea,
    );
    // Horizontal center stays at 540 + 180 = 720 -> new x = 720 - 218 = 502.
    expect(expanded).toEqual({ x: 502, y: 25, width: 436, height: 300 });

    // Clamps cleanly when near right screen edge.
    const edgeClamped = hudResizeCenteredBounds(
      { x: 1080, y: 25, width: 360, height: 76 },
      { width: 436, height: 300 },
      workArea,
    );
    expect(edgeClamped.x).toBe(1440 - 436);

    expect(
      formatAcceleratorCompact("CommandOrControl+Alt+Space", "darwin"),
    ).toBe("⌘⌥Space");
    expect(
      formatAcceleratorCompact("CommandOrControl+Alt+Space", "win32"),
    ).toBe("Ctrl+Alt+Space");

    const f = await createFixture({ enabled: true });
    const win = f.latestWindow()!;
    win.emit("ready-to-show");

    // Serves bundled Geist Variable font and rejects unknown paths.
    const fontRes = fake.getProtocolHandler()!(
      new Request(`${HUD_ISLAND_URL}geist.woff2`),
    );
    expect(fontRes.status).toBe(200);
    expect(fontRes.headers.get("content-type")).toBe("font/woff2");
    const notFoundRes = fake.getProtocolHandler()!(
      new Request(`${HUD_ISLAND_URL}unknown.js`),
    );
    expect(notFoundRes.status).toBe(404);

    // Hub drawer expanded in ambient state persists across background polls.
    const pad = hudIslandInset("darwin") * 2;
    fake.listeners.get(HUD_ISLAND_IPC.setExpanded)!(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      { expanded: true, height: 248 },
    );
    expect(win.getBounds().width).toBe(HUD_EXPANDED_WIDTH + pad);
    expect(win.getBounds().height).toBe(248 + pad);
    f.setActiveCount(1);
    expect(win.getBounds().height).toBe(248 + pad);

    // openQuickPanel enforces origin and forwards validated mode.
    fake.listeners.get(HUD_ISLAND_IPC.openQuickPanel)!(
      { sender: {}, senderFrame: { url: HUD_ISLAND_URL } },
      "ask",
    );
    expect(f.openQuickPanel).not.toHaveBeenCalled();

    fake.listeners.get(HUD_ISLAND_IPC.openQuickPanel)!(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      "note",
    );
    expect(f.openQuickPanel).toHaveBeenCalledWith("note");

    // computer_use.changed populates activeAgents in snapshot.
    f.bus.emit("computer_use.changed", [
      {
        bundleId: "com.apple.Safari",
        appName: "Safari",
        pid: 42,
        windowIds: [1],
      },
    ]);
    expect(f.module.snapshot().activeAgents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: "Safari",
          status: "computer_use",
        }),
      ]),
    );

    await f.host.stop("quit");
  });

  it("holds 1.2s approval/decline confirmation before collapsing to ambient and cancels on new Needs You", async () => {
    vi.useFakeTimers();
    const fetcher: typeof fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "dec-ok" }), { status: 200 }),
    );
    const pad = hudIslandInset("darwin") * 2;
    const f = await createFixture({
      enabled: true,
      fetcher,
      needsYouItems: [
        {
          decisionId: "dec-low",
          expectedVersion: 1,
          roomId: "room-1",
          roomName: "Build",
          requesterName: "Builder",
          kind: "runtime_permission",
          title: "Read git status",
          riskTier: "low",
          canInlineApprove: true,
          requiresSecondStepConfirm: false,
        },
      ],
    });
    const win = f.latestWindow()!;
    win.emit("ready-to-show");

    const result = await fake.handlers.get(HUD_ISLAND_IPC.decide)!(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      { decisionId: "dec-low", expectedVersion: 1, decision: "approve" },
    );
    expect(result).toEqual({ ok: true });
    expect(f.removeDecisionOptimistically).toHaveBeenCalledWith("dec-low");

    // Confirmation state stays visible for the full 1.2s hold before collapsing.
    expect(f.module.snapshot().state).toBe("needs_you");
    expect(f.module.snapshot().decisionFeedback).toEqual({
      decisionId: "dec-low",
      decision: "approve",
      title: "Read git status",
      requesterName: "Builder",
    });
    expect(win.getBounds().height).toBe(HUD_CONFIRM_HEIGHT + pad);

    vi.advanceTimersByTime(DECISION_CONFIRM_HOLD_MS - 1);
    expect(f.module.snapshot().state).toBe("needs_you");
    expect(f.module.snapshot().decisionFeedback).toBeDefined();

    vi.advanceTimersByTime(1);
    expect(f.module.snapshot().state).toBe("ambient");
    expect(f.module.snapshot().decisionFeedback).toBeUndefined();
    expect(win.getBounds().height).toBe(HUD_PILL_HEIGHT + pad);

    // If a new Needs You item arrives during a confirmation hold, cancel hold cleanly.
    f.setNeedsYou([
      {
        decisionId: "dec-2",
        expectedVersion: 1,
        roomId: "room-1",
        roomName: "Build",
        requesterName: "Builder",
        kind: "runtime_permission",
        title: "Run unit tests",
        riskTier: "low",
        canInlineApprove: true,
        requiresSecondStepConfirm: false,
      },
    ]);
    await fake.handlers.get(HUD_ISLAND_IPC.decide)!(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      { decisionId: "dec-2", expectedVersion: 1, decision: "deny" },
    );
    expect(f.module.snapshot().decisionFeedback?.decision).toBe("deny");

    f.setNeedsYou([
      {
        decisionId: "dec-3",
        expectedVersion: 1,
        roomId: "room-2",
        roomName: "Docs",
        requesterName: "Writer",
        kind: "runtime_permission",
        title: "Read changelog",
        riskTier: "low",
        canInlineApprove: true,
        requiresSecondStepConfirm: false,
      },
    ]);
    expect(f.module.snapshot().state).toBe("needs_you");
    expect(f.module.snapshot().decisionFeedback).toBeUndefined();
    expect(f.module.snapshot().needsYouItems[0]?.decisionId).toBe("dec-3");

    await f.host.stop("quit");
  });

  it("blocks inline high-risk approvals unconditionally while allowing decline and low-risk decisions via session cookie", async () => {
    const calls: { url: string; body: unknown; cookie: string | null }[] = [];
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      calls.push({
        url: String(input),
        body: JSON.parse(requestBodyText(init?.body)),
        cookie: new Headers(init?.headers).get("cookie"),
      });
      return new Response(JSON.stringify({ id: "msg-1" }), { status: 200 });
    });

    const f = await createFixture({
      enabled: true,
      fetcher,
      needsYouItems: [
        {
          decisionId: "dec-high",
          expectedVersion: 3,
          roomId: "room-1",
          roomName: "Prod",
          requesterName: "Deployer",
          kind: "runtime_permission",
          title: "Run production migration",
          actionSummary: "Applies schema diff",
          riskTier: "high",
          canInlineApprove: true,
          requiresSecondStepConfirm: true,
        },
      ],
    });
    const win = f.latestWindow()!;
    const invokeDecide = (
      payload: unknown,
      sender: unknown = win.webContents,
    ) =>
      fake.handlers.get(HUD_ISLAND_IPC.decide)!(
        { sender, senderFrame: { url: HUD_ISLAND_URL } },
        payload,
      );

    // Untrusted sender is refused.
    expect(() =>
      invokeDecide(
        { decisionId: "dec-high", expectedVersion: 3, decision: "approve" },
        {},
      ),
    ).toThrow("Not allowed");

    // High-risk approval is ALWAYS rejected from the HUD, even with confirmedHighRisk: true.
    for (const confirmedHighRisk of [false, true]) {
      const blocked = await invokeDecide({
        decisionId: "dec-high",
        expectedVersion: 3,
        decision: "approve",
        confirmedHighRisk,
      });
      expect(blocked).toEqual({
        ok: false,
        message: expect.stringMatching(/High-risk/i),
      });
    }
    expect(calls).toHaveLength(0);

    // Declining a high-risk decision is allowed and posts with session cookie.
    const declined = await invokeDecide({
      decisionId: "dec-high",
      expectedVersion: 3,
      decision: "deny",
    });
    expect(declined).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      url: `${SERVER}/v0/decisions/dec-high`,
      body: { expected_version: 3, decision: "deny" },
      cookie: COOKIE,
    });
    expect(f.removeDecisionOptimistically).toHaveBeenCalledWith("dec-high");

    await f.host.stop("quit");
  });

  it("uploads dropped files via message-attachment-uploads and posts a Room message", async () => {
    const root = makeTempDir();
    const fakeHome = path.join(root, "home");
    mkdirSync(fakeHome, { recursive: true });
    const dropFile = path.join(root, "notes.md");
    writeFileSync(dropFile, "# Release checklist\n");

    const seenUrls: string[] = [];
    let postedBody: unknown;
    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes("/message-attachment-uploads")) {
        expect(new Headers(init?.headers).get("cookie")).toBe(COOKIE);
        expect(new Headers(init?.headers).get("idempotency-key")).toBeTruthy();
        return new Response(JSON.stringify({ id: "upload-token.abc123" }), {
          status: 201,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/messages")) {
        postedBody = JSON.parse(requestBodyText(init?.body));
        return new Response(JSON.stringify({ id: "msg-99" }), { status: 201 });
      }
      return new Response(null, { status: 404 });
    });

    const f = await createFixture({
      enabled: true,
      fetcher,
      homeDir: fakeHome,
      userDataDir: path.join(root, "user-data"),
    });
    const win = f.latestWindow()!;

    const result = await fake.handlers.get(HUD_ISLAND_IPC.handoffFiles)!(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      { targetRoomId: "room-am", filePaths: [dropFile] },
    );

    expect(result).toEqual({
      ok: true,
      targetName: "Another Me",
      count: 1,
    });
    expect(seenUrls).toEqual([
      `${SERVER}/v0/rooms/room-am/message-attachment-uploads`,
      `${SERVER}/v0/rooms/room-am/messages`,
    ]);
    expect(postedBody).toEqual({
      message_kind: "conversation",
      raw_message: "",
      segments: [],
      attachment_upload_ids: ["upload-token.abc123"],
    });

    await f.host.stop("quit");
  });

  it.skipIf(process.platform === "win32")(
    "blocks mid-batch ancestor-swap TOCTOU during multi-file handoffFiles while allowing benign multi-file handoff (#3535)",
    async () => {
      const root = makeTempDir();
      const fakeHome = path.join(root, "home");
      const ghDir = path.join(fakeHome, ".config", "gh");
      mkdirSync(ghDir, { recursive: true });
      writeFileSync(
        path.join(ghDir, "hosts.yml"),
        "github.com:\n  oauth_token: SECRET_MID_BATCH_SWAP_3535\n",
      );

      const file1 = path.join(root, "first.txt");
      const subDir = path.join(root, "sub");
      mkdirSync(subDir, { recursive: true });
      const file2 = path.join(subDir, "hosts.yml");
      writeFileSync(file1, "first benign payload\n");
      writeFileSync(file2, "second benign payload\n");

      const uploadedPayloads: string[] = [];
      let swapped = false;
      const fetcher: typeof fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url.includes("/message-attachment-uploads")) {
          const form = init?.body as FormData;
          const blob = form.get("content") as Blob;
          uploadedPayloads.push(await blob.text());
          if (!swapped) {
            swapped = true;
            // Attacker swaps ancestor directory `sub` to symlink -> fakeHome/.config/gh between file 1 and file 2 reads.
            renameSync(subDir, path.join(root, "sub-old"));
            symlinkSync(ghDir, subDir);
          }
          return new Response(
            JSON.stringify({ id: `upload-${uploadedPayloads.length}` }),
            {
              status: 201,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ id: "msg-unexpected" }), {
          status: 201,
        });
      });

      const f = await createFixture({
        enabled: true,
        fetcher,
        homeDir: fakeHome,
        userDataDir: path.join(root, "user-data"),
      });
      const win = f.latestWindow()!;

      const attackResult = await fake.handlers.get(
        HUD_ISLAND_IPC.handoffFiles,
      )!(
        { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
        { targetRoomId: "room-am", filePaths: [file1, file2] },
      );

      expect(attackResult).toEqual({
        ok: false,
        message: expect.any(String),
      });
      expect(uploadedPayloads).toEqual(["first benign payload\n"]);
      expect(uploadedPayloads.join("\n")).not.toContain(
        "SECRET_MID_BATCH_SWAP_3535",
      );

      // Benign multi-file handoff still succeeds cleanly.
      const okFileA = path.join(root, "benign-a.txt");
      const okFileB = path.join(root, "benign-b.txt");
      writeFileSync(okFileA, "alpha\n");
      writeFileSync(okFileB, "beta\n");

      const benignUploads: string[] = [];
      const benignFetcher: typeof fetch = vi.fn(async (input, init) => {
        const url = String(input);
        if (url.includes("/message-attachment-uploads")) {
          const form = init?.body as FormData;
          const blob = form.get("content") as Blob;
          benignUploads.push(await blob.text());
          return new Response(
            JSON.stringify({ id: `ok-upload-${benignUploads.length}` }),
            {
              status: 201,
              headers: { "content-type": "application/json" },
            },
          );
        }
        return new Response(JSON.stringify({ id: "msg-ok" }), { status: 201 });
      });

      const fOk = await createFixture({
        enabled: true,
        fetcher: benignFetcher,
        homeDir: fakeHome,
        userDataDir: path.join(root, "user-data"),
      });
      const winOk = fOk.latestWindow()!;
      const okResult = await fake.handlers.get(HUD_ISLAND_IPC.handoffFiles)!(
        { sender: winOk.webContents, senderFrame: { url: HUD_ISLAND_URL } },
        { targetRoomId: "room-am", filePaths: [okFileA, okFileB] },
      );
      expect(okResult).toEqual({
        ok: true,
        targetName: "Another Me",
        count: 2,
      });
      expect(benignUploads).toEqual(["alpha\n", "beta\n"]);

      await fOk.host.stop("quit");
      await f.host.stop("quit");
    },
  );

  it("syncs Town Dark theme changes and pushes zh-CN messages in place without reloading", async () => {
    const f = await createFixture({
      enabled: true,
      systemLanguages: ["en-US"],
    });
    const win = f.latestWindow()!;

    fake.theme.shouldUseDarkColors = true;
    fake.theme.emit("updated");
    expect(f.module.snapshot().theme).toBe("dark");
    expect(win.webContents.send).toHaveBeenCalledWith(
      HUD_ISLAND_IPC.stateChanged,
      expect.objectContaining({ theme: "dark" }),
    );

    f.language.choose("zh-CN");
    expect(win.setTitle).toHaveBeenLastCalledWith(zhCN.hudIsland.pageTitle);
    expect(win.webContents.send).toHaveBeenCalledWith(
      HUD_ISLAND_IPC.languageChanged,
      expect.objectContaining({
        language: "zh-CN",
        messages: expect.objectContaining({
          handedOffTo: ["zh-CN", zhCN.hudIsland.handedOffTo],
        }),
      }),
    );

    const served = await fake.getProtocolHandler()!(
      new Request(HUD_ISLAND_URL),
    ).text();
    expect(served).toContain('<html lang="zh-CN"');
    expect(served).toContain(zhCN.hudIsland.dropTitle);

    await f.host.stop("quit");
  });

  it("fails closed in #handleDecide for uncached decision IDs, non-inline kinds, and blind-approve kinds", async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "msg-1" }), { status: 200 }),
    );
    const f = await createFixture({
      enabled: true,
      fetcher,
      needsYouItems: [
        {
          decisionId: "dec-non-inline",
          expectedVersion: 1,
          roomId: "room-1",
          roomName: "Setup",
          requesterName: "Assistant",
          kind: "question",
          title: "Pick environment",
          riskTier: "low",
          canInlineApprove: false,
          requiresSecondStepConfirm: false,
        },
        {
          decisionId: "dec-ext-access",
          expectedVersion: 1,
          roomId: "room-1",
          roomName: "External",
          requesterName: "Another Me",
          kind: "external_access_request",
          title: "Allow Slack user",
          riskTier: "medium",
          canInlineApprove: true,
          requiresSecondStepConfirm: false,
        },
      ],
    });
    const win = f.latestWindow()!;
    const invokeDecide = (payload: unknown) =>
      fake.handlers.get(HUD_ISLAND_IPC.decide)!(
        { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
        payload,
      );

    // Unknown/uncached decision ID must be rejected fail-closed (both approve and deny).
    expect(
      await invokeDecide({
        decisionId: "dec-uncached",
        expectedVersion: 1,
        decision: "approve",
      }),
    ).toEqual({ ok: false, message: expect.any(String) });
    expect(
      await invokeDecide({
        decisionId: "dec-uncached",
        expectedVersion: 1,
        decision: "deny",
      }),
    ).toEqual({ ok: false, message: expect.any(String) });

    // Non-inline decision kind must be rejected fail-closed.
    expect(
      await invokeDecide({
        decisionId: "dec-non-inline",
        expectedVersion: 1,
        decision: "approve",
      }),
    ).toEqual({ ok: false, message: expect.any(String) });

    // external_access_request approve is blocked even if riskTier/flag were stale.
    expect(
      await invokeDecide({
        decisionId: "dec-ext-access",
        expectedVersion: 1,
        decision: "approve",
      }),
    ).toEqual({ ok: false, message: expect.stringMatching(/High-risk/i) });

    expect(fetcher).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("readValidatedDropFile rejects symlinks (O_NOFOLLOW TOCTOU), directories, and oversized files", async () => {
    const root = makeTempDir();
    const targetFile = path.join(root, "real.txt");
    writeFileSync(targetFile, "hello world");
    const subDir = path.join(root, "subdir");
    mkdirSync(subDir);

    // Regular file within budget reads cleanly.
    const ok = await readValidatedDropFile(targetFile, 32);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.bytes.toString("utf8")).toBe("hello world");

    // Oversized file is rejected before full read.
    expect(await readValidatedDropFile(targetFile, 4)).toEqual({
      ok: false,
      reason: "too_large",
    });

    // Directory is rejected.
    expect(await readValidatedDropFile(subDir, 32)).toEqual({
      ok: false,
      reason: "unsafe_path",
    });

    // Symlink swapped after validation is rejected via O_NOFOLLOW (ELOOP).
    if (process.platform !== "win32") {
      const linkPath = path.join(root, "swapped.txt");
      symlinkSync(targetFile, linkPath);
      expect(await readValidatedDropFile(linkPath, 32)).toEqual({
        ok: false,
        reason: "unsafe_path",
      });
    }
  });

  it("enforces targetRoomId whitelist and total batch byte limit on drag-and-drop handoff", async () => {
    const root = makeTempDir();
    const fakeHome = path.join(root, "home");
    mkdirSync(fakeHome, { recursive: true });
    const fileA = path.join(root, "a.txt");
    const fileB = path.join(root, "b.txt");
    writeFileSync(fileA, "a".repeat(60));
    writeFileSync(fileB, "b".repeat(60));

    const fetcher = vi.fn(
      async () => new Response(JSON.stringify({ id: "u-1" }), { status: 201 }),
    );
    const f = await createFixture({
      enabled: true,
      fetcher,
      homeDir: fakeHome,
      userDataDir: path.join(root, "user-data"),
      maxDropFileBytes: 100,
      maxDropTotalBytes: 100,
    });
    const win = f.latestWindow()!;
    const invokeDrop = (payload: unknown) =>
      fake.handlers.get(HUD_ISLAND_IPC.handoffFiles)!(
        { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
        payload,
      );

    // Unlisted targetRoomId is rejected before any file upload.
    expect(
      await invokeDrop({
        targetRoomId: "room-not-in-whitelist",
        filePaths: [fileA],
      }),
    ).toEqual({ ok: false, message: expect.any(String) });

    // Combined batch size (120 bytes) exceeding maxDropTotalBytes (100 bytes) is rejected.
    expect(
      await invokeDrop({
        targetRoomId: "room-am",
        filePaths: [fileA, fileB],
      }),
    ).toEqual({ ok: false, message: expect.stringMatching(/20 MB/i) });

    expect(fetcher).not.toHaveBeenCalled();
    await f.host.stop("quit");
  });

  it("readValidatedDropFile rejects symlinks (O_NOFOLLOW TOCTOU), directories, and oversized files", async () => {
    const root = makeTempDir();
    const targetFile = path.join(root, "real.txt");
    writeFileSync(targetFile, "hello world");
    const subDir = path.join(root, "subdir");
    mkdirSync(subDir);

    // Regular file within budget reads cleanly.
    const ok = await readValidatedDropFile(targetFile, 32);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.bytes.toString("utf8")).toBe("hello world");

    // Oversized file is rejected before full read.
    expect(await readValidatedDropFile(targetFile, 4)).toEqual({
      ok: false,
      reason: "too_large",
    });

    // Directory is rejected.
    expect(await readValidatedDropFile(subDir, 32)).toEqual({
      ok: false,
      reason: "unsafe_path",
    });

    // Symlink swapped after validation is rejected via O_NOFOLLOW (ELOOP).
    if (process.platform !== "win32") {
      const linkPath = path.join(root, "swapped.txt");
      symlinkSync(targetFile, linkPath);
      expect(await readValidatedDropFile(linkPath, 32)).toEqual({
        ok: false,
        reason: "unsafe_path",
      });
    }
  });

  it("destroys BrowserWindow on hide(), ignores display events while hidden, and deduplicates unchanged state IPC", async () => {
    const f = await createFixture({ enabled: true });
    const win1 = f.latestWindow()!;
    win1.emit("ready-to-show");

    win1.showInactive.mockClear();
    win1.setAlwaysOnTop.mockClear();
    win1.webContents.send.mockClear();

    // Unchanged poll updates emit zero redundant showInactive / setAlwaysOnTop / IPC calls.
    f.bus.emit("pocket-handoff.updated");
    f.bus.emit("pocket-handoff.updated");
    expect(win1.showInactive).not.toHaveBeenCalled();
    expect(win1.setAlwaysOnTop).not.toHaveBeenCalled();
    expect(win1.webContents.send).not.toHaveBeenCalled();

    // hide() destroys the hidden BrowserWindow so Chromium renderer is released.
    f.module.hide();
    expect(win1.destroy).toHaveBeenCalledOnce();
    expect(win1.isDestroyed()).toBe(true);

    // Display metric changes while hidden must not recreate or touch a destroyed window.
    fake.screen.emit("display-metrics-changed");
    expect(fake.windows).toHaveLength(1);

    // Re-enabling via show() cleanly creates a fresh BrowserWindow.
    f.module.show();
    expect(fake.windows).toHaveLength(2);
    const win2 = f.latestWindow()!;
    expect(win2).not.toBe(win1);
    expect(win2.isDestroyed()).toBe(false);

    await f.host.stop("quit");
  });

  it("localizes the required decline comment via Desktop i18n instead of hardcoded English in zh-CN", async () => {
    const sentBodies: unknown[] = [];
    const fetcher: typeof fetch = vi.fn(async (_input, init) => {
      sentBodies.push(JSON.parse(requestBodyText(init?.body)));
      return new Response(JSON.stringify({ id: "msg-deny" }), { status: 200 });
    });

    const f = await createFixture({
      enabled: true,
      fetcher,
      systemLanguages: ["zh-CN"],
      needsYouItems: [
        {
          decisionId: "dec-deny-zh",
          expectedVersion: 4,
          roomId: "room-1",
          roomName: "Deploy",
          requesterName: "Ops",
          kind: "runtime_permission",
          title: "Restart production worker",
          riskTier: "high",
          canInlineApprove: true,
          requiresSecondStepConfirm: true,
          requiresDenyComment: true,
        },
      ],
    });
    const win = f.latestWindow()!;

    const resZh = await fake.handlers.get(HUD_ISLAND_IPC.decide)!(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      { decisionId: "dec-deny-zh", expectedVersion: 4, decision: "deny" },
    );
    expect(resZh).toEqual({ ok: true });
    expect(sentBodies[0]).toEqual({
      expected_version: 4,
      decision: "deny",
      comment: zhCN.hudIsland.declinedComment,
    });

    // Switching back to English sends the English localized decline comment.
    f.language.choose("en");
    f.setNeedsYou([
      {
        decisionId: "dec-deny-en",
        expectedVersion: 2,
        roomId: "room-1",
        roomName: "Deploy",
        requesterName: "Ops",
        kind: "runtime_permission",
        title: "Restart production worker",
        riskTier: "high",
        canInlineApprove: true,
        requiresSecondStepConfirm: true,
        requiresDenyComment: true,
      },
    ]);
    const resEn = await fake.handlers.get(HUD_ISLAND_IPC.decide)!(
      { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
      { decisionId: "dec-deny-en", expectedVersion: 2, decision: "deny" },
    );
    expect(resEn).toEqual({ ok: true });
    expect(sentBodies[1]).toEqual({
      expected_version: 2,
      decision: "deny",
      comment: "Declined from Desktop HUD",
    });

    await f.host.stop("quit");
  });

  it("blocks process.env.LINGER_HOME and dynamically relocated localServerRootDir during handoffFiles even when homeDir is set and env is omitted (#3686)", async () => {
    const root = makeTempDir();
    const fakeHome = path.join(root, "home");
    const userData = path.join(root, "user-data");
    const customLingerHome = path.join(root, "custom-linger-home");
    let activeLocalServerRoot = path.join(root, "relocated-install-v1");
    mkdirSync(fakeHome, { recursive: true });
    mkdirSync(userData, { recursive: true });
    mkdirSync(customLingerHome, { recursive: true });
    mkdirSync(activeLocalServerRoot, { recursive: true });

    const lingerSecret = path.join(customLingerHome, "notes.txt");
    writeFileSync(lingerSecret, "LINGER_HOME_SECRET_3686\n");
    const relocatedSecret = path.join(activeLocalServerRoot, "runtime.txt");
    writeFileSync(relocatedSecret, "RELOCATED_SECRET_3686\n");
    const benignFile = path.join(fakeHome, "Documents", "ok.txt");
    mkdirSync(path.dirname(benignFile), { recursive: true });
    writeFileSync(benignFile, "SAFE_DROP_3686\n");

    const prevLingerHome = process.env.LINGER_HOME;
    process.env.LINGER_HOME = customLingerHome;
    try {
      const fetcher = vi.fn(async (input: RequestInfo | URL) => {
        const url =
          input instanceof Request
            ? input.url
            : input instanceof URL
              ? input.href
              : input;
        if (url.includes("message-attachment-uploads")) {
          return new Response(JSON.stringify({ id: "u-3686" }), {
            status: 201,
          });
        }
        return new Response(JSON.stringify({ id: "m-3686" }), { status: 200 });
      });
      const f = await createFixture({
        enabled: true,
        platform: "linux",
        fetcher,
        homeDir: fakeHome,
        userDataDir: userData,
        localServerRootDir: () => activeLocalServerRoot,
      });
      const win = f.latestWindow()!;
      const invokeDrop = (filePath: string) =>
        fake.handlers.get(HUD_ISLAND_IPC.handoffFiles)!(
          { sender: win.webContents, senderFrame: { url: HUD_ISLAND_URL } },
          { targetRoomId: "room-am", filePaths: [filePath] },
        );

      // LINGER_HOME from process.env is blocked even with homeDir passed and env omitted.
      expect(await invokeDrop(lingerSecret)).toEqual({
        ok: false,
        message: expect.any(String),
      });
      // Initial localServerRootDir is blocked.
      expect(await invokeDrop(relocatedSecret)).toEqual({
        ok: false,
        message: expect.any(String),
      });
      // Dynamically relocated localServerRootDir is also blocked at drop time.
      activeLocalServerRoot = path.join(root, "relocated-install-v2");
      mkdirSync(activeLocalServerRoot, { recursive: true });
      const relocatedSecretV2 = path.join(
        activeLocalServerRoot,
        "runtime2.txt",
      );
      writeFileSync(relocatedSecretV2, "RELOCATED_V2_SECRET_3686\n");
      expect(await invokeDrop(relocatedSecretV2)).toEqual({
        ok: false,
        message: expect.any(String),
      });
      expect(fetcher).not.toHaveBeenCalled();

      // Benign file outside sensitive roots uploads normally.
      expect(await invokeDrop(benignFile)).toMatchObject({ ok: true });
      expect(fetcher).toHaveBeenCalled();

      await f.host.stop("quit");
    } finally {
      if (prevLingerHome === undefined) {
        delete process.env.LINGER_HOME;
      } else {
        process.env.LINGER_HOME = prevLingerHome;
      }
    }
  });
});
