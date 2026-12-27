import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { MenuItemConstructorOptions } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
  BrowserWindow: class {},
  Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  ipcMain: {
    handle: () => {},
    removeHandler: () => {},
    on: () => {},
    removeListener: () => {},
  },
  nativeTheme: {
    shouldUseDarkColors: true,
    on: () => {},
    off: () => {},
  },
  screen: {
    on: () => {},
    off: () => {},
    getPrimaryDisplay: () => ({
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
    }),
    getDisplayMatching: () => ({
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
    }),
  },
  session: {
    fromPartition: () => ({
      protocol: { handle: () => {}, unhandle: () => {} },
    }),
  },
}));

vi.mock("../../shell/watch-pip-lingerx.html", () => ({
  default: readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../shell/watch-pip-lingerx.html",
    ),
    "utf8",
  ),
}));
vi.mock("../../shell/messages.html", () => ({
  default: readFileSync(
    path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../shell/messages.html",
    ),
    "utf8",
  ),
}));

import {
  DEFAULT_WATCH_PIP_PREFERENCES,
  WATCH_PIP_IPC,
  WATCH_PIP_MAX_HEIGHT,
  WATCH_PIP_MAX_WIDTH,
  WATCH_PIP_MIN_HEIGHT,
  WATCH_PIP_MIN_WIDTH,
  WATCH_PIP_WINDOW_IPC,
  type WatchPipWindowSnapshot,
} from "../../shared/watch-pip-api.js";
import type {
  OpenKitchenSessionView,
  OpenKitchenSnapshot,
} from "../../shared/open-kitchen-api.js";
import { ConfigStore } from "../config.js";
import { isRegularInteractiveWindow } from "../dock-visibility-lingerx.js";
import { LanguageModule } from "../language.js";
import { EventBus, ModuleHost, type Module } from "../modules.js";
import { rejectForbiddenKeys } from "../desktop-ipc-sanitizers.js";
import { silentLog } from "../test-support.js";
import { registerWatchPipIpc } from "./ipc.js";
import {
  WATCH_PIP_AIRGAP_AUTO_CLOSE_MS,
  WATCH_PIP_BOUNDS_DEBOUNCE_MS,
  WATCH_PIP_DISMISS_COOLDOWN_MS,
  WATCH_PIP_EXIT_ANIMATION_MS,
  WATCH_PIP_LOCK_HIDE_MS,
  WATCH_PIP_STOP_RELEASE_TIMEOUT_MS,
  WATCH_PIP_URL,
  WatchPipModule,
  resolveWatchPipPrivacyState,
  type WatchPipMainWindowLike,
  type WatchPipOpenKitchenLike,
  type WatchPipSessionLike,
  type WatchPipWindowHandle,
  type WatchPipWindowManagerLike,
} from "./module.js";
import {
  clampWatchPipBounds,
  clampWatchPipSize,
  defaultWatchPipBounds,
  fitWatchPipHeightToFrame,
  sanitizeWatchPipFrameDataUrl,
  type WatchPipRect,
} from "./window-geometry.js";

const VALID_FRAME_A =
  "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkS";
const VALID_FRAME_B =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeSession(
  overrides: Partial<OpenKitchenSessionView> = {},
): OpenKitchenSessionView {
  return {
    sessionId: "ok-sess-1",
    agentId: "agent-1",
    roomId: "room-alpha",
    runRef: "run-1",
    state: "browsing",
    pageTitle: "GitHub Pull Requests",
    displayUrl: "https://github.com/oldwinter/linger",
    domain: "github.com",
    stepKind: "navigate",
    stepSummary: "Opening github.com",
    cursor: {
      x: 420,
      y: 210,
      viewportWidth: 1280,
      viewportHeight: 800,
      action: "click",
      seq: 1,
    },
    frameSeq: 1,
    frameDataUrl: VALID_FRAME_A,
    frameWidth: 1280,
    frameHeight: 800,
    canTakeOver: true,
    interactive: false,
    isolated: true,
    updatedAt: "2026-12-26T00:00:00Z",
    ...overrides,
  };
}

function makeSnapshot(
  sessions: readonly OpenKitchenSessionView[],
  overrides: Partial<OpenKitchenSnapshot> = {},
): OpenKitchenSnapshot {
  return {
    available: true,
    packInstalled: true,
    airgapEnabled: false,
    activeSessionId: sessions[0]?.sessionId,
    sessions,
    updatedAt: "2026-12-26T00:00:00Z",
    ...overrides,
  };
}

class FakePipWindow implements WatchPipWindowHandle {
  bounds: WatchPipRect;
  destroyed = false;
  visible = false;
  minimized = false;
  alwaysOnTop = false;
  alwaysOnTopLevel: string | undefined;
  contentProtection = false;
  visibleOnAllWorkspacesCalls: Array<{
    visible: boolean;
    options?: {
      readonly visibleOnFullScreen?: boolean;
      readonly skipTransformProcessType?: boolean;
    };
  }> = [];
  showInactiveCalls = 0;
  loadedUrls: string[] = [];
  sentEvents: Array<{ channel: string; payload: unknown }> = [];
  willNavigateBlocked = false;
  windowOpenResult: { readonly action: "deny" } | undefined;
  readonly listeners = new Map<string, Set<() => void>>();
  readonly wcListeners = new Map<
    string,
    Set<(event: { preventDefault(): void }) => void>
  >();

  constructor(initial: WatchPipRect) {
    this.bounds = { ...initial };
  }

  readonly webContents = {
    isDestroyed: () => this.destroyed,
    isOffscreen: () => false,
    send: (channel: string, payload: unknown) => {
      this.sentEvents.push({ channel, payload });
    },
    on: (
      event: "will-navigate" | "will-redirect" | "will-attach-webview",
      listener: (event: { preventDefault(): void }) => void,
    ) => {
      let set = this.wcListeners.get(event);
      if (!set) {
        set = new Set();
        this.wcListeners.set(event, set);
      }
      set.add(listener);
    },
    setWindowOpenHandler: (handler: () => { readonly action: "deny" }) => {
      this.windowOpenResult = handler();
    },
  };

  async loadURL(url: string): Promise<void> {
    this.loadedUrls.push(url);
  }
  showInactive(): void {
    this.showInactiveCalls += 1;
    this.visible = true;
  }
  hide(): void {
    this.visible = false;
  }
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.emit("closed");
  }
  isDestroyed(): boolean {
    return this.destroyed;
  }
  isVisible(): boolean {
    return this.visible;
  }
  isMinimized(): boolean {
    return this.minimized;
  }
  getBounds(): WatchPipRect {
    return { ...this.bounds };
  }
  setBounds(bounds: WatchPipRect): void {
    this.bounds = { ...bounds };
  }
  setTitle(_title: string): void {}
  setBackgroundColor(_color: string): void {}
  setAlwaysOnTop(flag: boolean, level?: string): void {
    this.alwaysOnTop = flag;
    this.alwaysOnTopLevel = level;
  }
  setContentProtection(enable: boolean): void {
    this.contentProtection = enable;
  }
  setVisibleOnAllWorkspaces(
    visible: boolean,
    options?: {
      readonly visibleOnFullScreen?: boolean;
      readonly skipTransformProcessType?: boolean;
    },
  ): void {
    this.visibleOnAllWorkspacesCalls.push({ visible, options });
  }
  setMenuBarVisibility(_visible: boolean): void {}
  once(event: "ready-to-show", listener: () => void): void {
    this.on(event, listener);
  }
  on(event: string, listener: () => void): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
  }
  emit(event: string): void {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      fn();
    }
    if (event === "ready-to-show") {
      this.listeners.delete("ready-to-show");
    }
  }
  latestSnapshot(): WatchPipWindowSnapshot | undefined {
    for (let i = this.sentEvents.length - 1; i >= 0; i -= 1) {
      if (this.sentEvents[i]?.channel === WATCH_PIP_WINDOW_IPC.stateChanged) {
        return this.sentEvents[i]!.payload as WatchPipWindowSnapshot;
      }
    }
    return undefined;
  }
}

class FakeMainWindow implements WatchPipMainWindowLike {
  visible = true;
  focused = false;
  minimized = false;
  destroyed = false;
  bounds: WatchPipRect = { x: 100, y: 60, width: 1200, height: 800 };
  readonly listeners = new Map<string, Set<() => void>>();

  isDestroyed(): boolean {
    return this.destroyed;
  }
  isVisible(): boolean {
    return this.visible;
  }
  isFocused(): boolean {
    return this.focused;
  }
  isMinimized(): boolean {
    return this.minimized;
  }
  getBounds(): WatchPipRect {
    return { ...this.bounds };
  }
  on(event: string, listener: () => void): void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
  }
  off(event: string, listener: () => void): void {
    this.listeners.get(event)?.delete(listener);
  }
  emit(event: string): void {
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      fn();
    }
  }
}

describe("watch-pip window-geometry", () => {
  const workArea: WatchPipRect = { x: 0, y: 25, width: 1440, height: 875 };

  it("clamps sizes within min/max and display workArea", () => {
    expect(clampWatchPipSize({ width: 100, height: 80 }, workArea)).toEqual({
      width: WATCH_PIP_MIN_WIDTH,
      height: WATCH_PIP_MIN_HEIGHT,
    });
    expect(clampWatchPipSize({ width: 999, height: 999 }, workArea)).toEqual({
      width: WATCH_PIP_MAX_WIDTH,
      height: WATCH_PIP_MAX_HEIGHT,
    });
    expect(
      clampWatchPipSize(
        { width: 400, height: 300 },
        { x: 0, y: 0, width: 300, height: 200 },
      ),
    ).toEqual({ width: 300, height: 200 });
  });

  it("clamps off-screen bounds back inside primary workArea when external display disconnects", () => {
    const clamped = clampWatchPipBounds(
      { x: 2400, y: 1200, width: 380, height: 250 },
      workArea,
    );
    expect(clamped.x + clamped.width).toBeLessThanOrEqual(
      workArea.x + workArea.width,
    );
    expect(clamped.y + clamped.height).toBeLessThanOrEqual(
      workArea.y + workArea.height,
    );
    expect(clamped.x).toBeGreaterThanOrEqual(workArea.x);
    expect(clamped.y).toBeGreaterThanOrEqual(workArea.y);
  });

  it("anchors default bounds above main window composer and shifts clear of occupied corner rects", () => {
    const mainBounds: WatchPipRect = {
      x: 100,
      y: 60,
      width: 1200,
      height: 800,
    };
    const normal = defaultWatchPipBounds(workArea, {
      mainWindowBounds: mainBounds,
    });
    expect(normal.x + normal.width).toBeLessThanOrEqual(
      mainBounds.x + mainBounds.width,
    );
    expect(normal.y + normal.height).toBeLessThan(
      mainBounds.y + mainBounds.height - 60,
    );

    const shifted = defaultWatchPipBounds(workArea, {
      mainWindowBounds: mainBounds,
      avoidRects: [normal],
    });
    expect(shifted.y + shifted.height).toBeLessThanOrEqual(normal.y);
  });

  it("fits height bottom-anchored on first frame without exceeding 50% workArea height", () => {
    const start = { x: 1000, y: 600, width: 380, height: 250 };
    const fitted = fitWatchPipHeightToFrame(start, 1280, 720, workArea);
    expect(fitted.y + fitted.height).toBe(start.y + start.height);
    expect(fitted.height).toBeGreaterThanOrEqual(WATCH_PIP_MIN_HEIGHT);
    expect(fitted.height).toBeLessThanOrEqual(
      Math.floor(workArea.height * 0.5),
    );
  });

  it("sanitizes frame data URLs and rejects network URLs or tiny blank payloads", () => {
    expect(sanitizeWatchPipFrameDataUrl(VALID_FRAME_A)).toBe(VALID_FRAME_A);
    expect(
      sanitizeWatchPipFrameDataUrl("https://evil.example.com/a.png"),
    ).toBeUndefined();
    expect(
      sanitizeWatchPipFrameDataUrl("data:image/jpeg;base64,/9j/2Q=="),
    ).toBeUndefined();
  });
});

describe("WatchPipModule", () => {
  let tempDir: string;
  let nowMs: number;
  let config: ConfigStore;
  let bus: EventBus;
  let mainWin: FakeMainWindow;
  let windows: WatchPipWindowManagerLike & {
    showCalls: number;
    navigatedPaths: string[];
  };
  let createdWindows: FakePipWindow[];
  let watchCalls: Array<{ sessionId: string; watching: boolean }>;
  let setWatchingImpl:
    | ((
        sessionId: string,
        watching: boolean,
      ) => Promise<{ readonly ok: boolean }>)
    | undefined;
  let takeoverCalls: string[];
  let stopCalls: string[];
  let snapshotListeners: Set<(snap: OpenKitchenSnapshot) => void>;
  let permissionRequestDenied: boolean;
  let permissionCheckResult: boolean | undefined;
  let protocolHandler:
    | ((request: Request) => Response | Promise<Response>)
    | undefined;
  let lastContextMenu: readonly MenuItemConstructorOptions[] | undefined;
  let workArea: WatchPipRect;
  let screenLocked: boolean;
  let mod: WatchPipModule;
  let host: ModuleHost;

  beforeEach(async () => {
    vi.useFakeTimers();
    nowMs = 1_700_000_000_000;
    tempDir = mkdtempSync(path.join(os.tmpdir(), "linger-watch-pip-"));
    config = new ConfigStore(path.join(tempDir, "config.json"), {
      tenantId: "tenant-1",
    });
    bus = new EventBus();
    mainWin = new FakeMainWindow();
    windows = {
      showCalls: 0,
      navigatedPaths: [],
      show: () => {
        windows.showCalls += 1;
        mainWin.visible = true;
        mainWin.focused = true;
      },
      navigate: (targetPath: string) => {
        windows.navigatedPaths.push(targetPath);
      },
      window: () => mainWin,
    };
    createdWindows = [];
    watchCalls = [];
    setWatchingImpl = undefined;
    takeoverCalls = [];
    stopCalls = [];
    snapshotListeners = new Set();
    permissionRequestDenied = false;
    permissionCheckResult = undefined;
    protocolHandler = undefined;
    lastContextMenu = undefined;
    workArea = { x: 0, y: 25, width: 1440, height: 875 };
    screenLocked = false;

    const fakeSession: WatchPipSessionLike = {
      protocol: {
        handle: (_scheme, handler) => {
          protocolHandler = handler;
        },
        unhandle: () => {
          protocolHandler = undefined;
        },
      },
      setPermissionRequestHandler: (handler) => {
        handler?.({}, "media", (granted) => {
          permissionRequestDenied = !granted;
        });
      },
      setPermissionCheckHandler: (handler) => {
        permissionCheckResult = handler?.({}, "notifications");
      },
    };

    const fakeOpenKitchen: WatchPipOpenKitchenLike = {
      getState: async () => makeSnapshot([]),
      addSnapshotListener: (listener) => {
        snapshotListeners.add(listener);
        return () => snapshotListeners.delete(listener);
      },
      setWatching: async (sessionId, watching) => {
        watchCalls.push({ sessionId, watching });
        if (setWatchingImpl) {
          return await setWatchingImpl(sessionId, watching);
        }
        return { ok: true };
      },
      startTakeover: async (sessionId) => {
        takeoverCalls.push(sessionId);
        return { ok: true };
      },
      stopSession: async (sessionId) => {
        stopCalls.push(sessionId);
        return { ok: true };
      },
    };

    const language = new LanguageModule({ systemLanguages: () => ["en"] });
    const pocketHandoffStub: Module & { isScreenLocked(): boolean } = {
      name: "PocketHandoff",
      dependsOn: [],
      start: async () => {},
      stop: async () => {},
      isScreenLocked: () => screenLocked,
    };

    mod = new WatchPipModule({
      preload: "/fake/watch-pip-lingerx.cjs",
      openKitchen: fakeOpenKitchen,
      windows,
      platform: "darwin",
      headless: () => false,
      now: () => nowMs,
      isDarkTheme: () => true,
      getWorkArea: () => workArea,
      getSession: () => fakeSession,
      createWindow: (opts) => {
        const win = new FakePipWindow({
          x: opts.x ?? 0,
          y: opts.y ?? 0,
          width: opts.width ?? 380,
          height: opts.height ?? 250,
        });
        createdWindows.push(win);
        return win;
      },
      showContextMenu: (template) => {
        lastContextMenu = template;
      },
      registerWindowIpc: false,
    });

    host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        language,
        pocketHandoffStub,
        mod,
      ],
      { config, log: silentLog, bus },
    );
    await host.start();
  });

  afterEach(async () => {
    await host.stop("quit");
    vi.useRealTimers();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function pushSnapshot(snap: OpenKitchenSnapshot): void {
    for (const listener of snapshotListeners) {
      listener(snap);
    }
  }

  it("drops the prior environment preview even at the same frame sequence", () => {
    mainWin.focused = false;
    const push = (changes: Partial<OpenKitchenSessionView>) =>
      pushSnapshot(
        makeSnapshot([
          makeSession({
            browserEnvId: "first",
            frameDataUrl: undefined,
            ...changes,
          }),
        ]),
      );
    push({ frameDataUrl: VALID_FRAME_A });
    const win = createdWindows[0]!;
    win.emit("ready-to-show");
    const item = () => mod.windowSnapshot().items[0]!;
    push({ envColor: "#3b82f6" });
    expect(item().frameDataUrl).toBe(VALID_FRAME_A);
    push({ browserEnvId: "second", envColor: "#a855f7" });
    expect(item().envColor).toBe("#a855f7");
    expect(item().frameDataUrl).toBeUndefined();
    push({});
    expect(item().frameDataUrl).toBeUndefined();
    push({ frameDataUrl: VALID_FRAME_B, frameSeq: 2 });
    expect(item().frameDataUrl).toBe(VALID_FRAME_B);
    push({ isolated: false, frameSeq: 2 });
    expect(item().frameDataUrl).toBeUndefined();
  });

  it("does not recover a veiled preview when switching environments", () => {
    mainWin.focused = false;
    pushSnapshot(makeSnapshot([makeSession({ browserEnvId: "first" })]));
    createdWindows[0]!.emit("ready-to-show");
    const item = () => mod.windowSnapshot().items[0]!;
    pushSnapshot(
      makeSnapshot([
        makeSession({ browserEnvId: "second", stepKind: "vault_fill" }),
      ]),
    );
    expect(item().privacyVeil).toBe(true);
    expect(item().frameDataUrl).toBeUndefined();
    pushSnapshot(
      makeSnapshot([
        makeSession({ browserEnvId: "second", frameDataUrl: undefined }),
      ]),
    );
    expect(item().frameDataUrl).toBeUndefined();
  });

  it("auto-shows with showInactive when main window is unfocused, marks transient overlay, and enforces zero-idle watch lease", async () => {
    expect(permissionRequestDenied).toBe(true);
    expect(permissionCheckResult).toBe(false);
    expect(mod.isWindowAlive()).toBe(false);
    expect(watchCalls).toEqual([]);

    // Active session while main window is unfocused (user switched to Safari/Xcode)
    mainWin.focused = false;
    pushSnapshot(makeSnapshot([makeSession()]));

    expect(createdWindows).toHaveLength(1);
    const win = createdWindows[0]!;
    expect(win.loadedUrls).toEqual([WATCH_PIP_URL]);
    expect(win.contentProtection).toBe(true);
    expect(win.alwaysOnTop).toBe(true);
    expect(win.windowOpenResult).toEqual({ action: "deny" });
    // Registered as transient overlay so macOS Dock ghost icons never occur
    expect(isRegularInteractiveWindow(win)).toBe(false);
    expect(win.visibleOnAllWorkspacesCalls[0]).toEqual({
      visible: true,
      options: {
        visibleOnFullScreen: true,
        skipTransformProcessType: true,
      },
    });

    win.emit("ready-to-show");
    expect(win.showInactiveCalls).toBe(1);
    expect(win.visible).toBe(true);
    expect(watchCalls).toEqual([{ sessionId: "ok-sess-1", watching: true }]);

    // Session finishes -> 420ms exit animation -> window destroyed + watch lease released
    pushSnapshot(makeSnapshot([makeSession({ state: "stopped" })]));
    expect(win.latestSnapshot()?.items[0]?.completing).toBe(true);
    expect(watchCalls).toEqual([
      { sessionId: "ok-sess-1", watching: true },
      { sessionId: "ok-sess-1", watching: false },
    ]);

    vi.advanceTimersByTime(WATCH_PIP_EXIT_ANIMATION_MS);
    expect(win.destroyed).toBe(true);
    expect(mod.isWindowAlive()).toBe(false);
    expect(mod.watchedSessionId()).toBeUndefined();
  });

  it("suppresses auto-show during 10-minute manual dismiss cooldown across 5+ steps, and re-opens immediately on manual pop-out", () => {
    mainWin.focused = false;
    pushSnapshot(makeSnapshot([makeSession({ frameSeq: 1 })]));
    const firstWin = createdWindows[0]!;
    firstWin.emit("ready-to-show");

    // User clicks Close (x)
    const dismissed = mod.dismissSession("ok-sess-1", { manual: true });
    expect(dismissed.ok).toBe(true);
    expect(firstWin.destroyed).toBe(true);
    expect(mod.isWindowAlive()).toBe(false);
    expect(watchCalls.at(-1)).toEqual({
      sessionId: "ok-sess-1",
      watching: false,
    });

    // 6 subsequent browsing steps within 10 minutes MUST NOT reopen PiP
    for (let step = 2; step <= 7; step += 1) {
      nowMs += 30_000;
      pushSnapshot(
        makeSnapshot([
          makeSession({
            frameSeq: step,
            stepSummary: `Step ${step}`,
          }),
        ]),
      );
      expect(mod.isWindowAlive()).toBe(false);
    }

    // Manual "Watch in PiP" immediately clears cooldown and opens PiP
    const manual = mod.openManual("ok-sess-1");
    expect(manual.ok).toBe(true);
    expect(createdWindows).toHaveLength(2);
    createdWindows[1]!.emit("ready-to-show");
    expect(mod.desktopState().visible).toBe(true);

    // After 10-minute cooldown expires, autoShow works again
    mod.dismissSession("ok-sess-1", { manual: true });
    nowMs += WATCH_PIP_DISMISS_COOLDOWN_MS + 1_000;
    pushSnapshot(makeSnapshot([makeSession({ frameSeq: 9 })]));
    expect(createdWindows).toHaveLength(3);
  });

  it("never restores a minimized PiP window on automatic step updates", () => {
    mainWin.focused = false;
    pushSnapshot(makeSnapshot([makeSession({ frameSeq: 1 })]));
    const win = createdWindows[0]!;
    win.emit("ready-to-show");
    expect(win.showInactiveCalls).toBe(1);

    win.minimized = true;
    win.visible = false;
    win.emit("minimize");
    expect(watchCalls.at(-1)).toEqual({
      sessionId: "ok-sess-1",
      watching: false,
    });

    pushSnapshot(
      makeSnapshot([
        makeSession({ frameSeq: 2, stepSummary: "Scrolling page" }),
      ]),
    );
    expect(win.showInactiveCalls).toBe(1);
    expect(win.visible).toBe(false);
  });

  it("suppresses duplicate auto-PiP while Web expanded modal views the same session", () => {
    mainWin.focused = false;
    mod.setExpandedModalSession("ok-sess-1");
    pushSnapshot(makeSnapshot([makeSession()]));
    expect(mod.isWindowAlive()).toBe(false);

    // Closing expanded modal restores auto-PiP when main window is unfocused
    mod.setExpandedModalSession(null);
    expect(createdWindows).toHaveLength(1);
  });

  it("supports multi-session switching, one-click takeover navigation, and emergency stop", async () => {
    mainWin.focused = false;
    const s1 = makeSession({
      sessionId: "ok-s1",
      roomId: "room-1",
      domain: "github.com",
      envColor: "#3b82f6",
    });
    const s2 = makeSession({
      sessionId: "ok-s2",
      roomId: "room-2",
      domain: "linear.app",
      frameDataUrl: VALID_FRAME_B,
      envColor: "#10b981",
    });
    pushSnapshot(makeSnapshot([s1, s2]));
    const win = createdWindows[0]!;
    win.emit("ready-to-show");

    expect(win.latestSnapshot()?.items).toHaveLength(2);
    expect(win.latestSnapshot()?.selectedSessionId).toBe("ok-s1");
    expect(watchCalls.at(-1)).toEqual({ sessionId: "ok-s1", watching: true });

    mod.selectSession("ok-s2");
    expect(win.latestSnapshot()?.selectedSessionId).toBe("ok-s2");
    expect(watchCalls.slice(-2)).toEqual([
      { sessionId: "ok-s1", watching: false },
      { sessionId: "ok-s2", watching: true },
    ]);

    await mod.takeoverSession("ok-s2");
    expect(takeoverCalls).toEqual(["ok-s2"]);
    expect(windows.navigatedPaths).toEqual(["/t/tenant-1/rooms/room-2"]);
    expect(windows.showCalls).toBe(1);

    await mod.stopSession("ok-s2");
    expect(stopCalls).toEqual(["ok-s2"]);
  });

  it("activates privacy veil and erases cached frames on login/2FA/captcha/vault_fill and hides within 180ms on screen lock", () => {
    mainWin.focused = false;
    pushSnapshot(makeSnapshot([makeSession({ frameDataUrl: VALID_FRAME_A })]));
    const win = createdWindows[0]!;
    win.emit("ready-to-show");
    expect(win.latestSnapshot()?.items[0]?.frameDataUrl).toBe(VALID_FRAME_A);

    // Login blocker immediately triggers privacy veil and wipes cached frame
    pushSnapshot(
      makeSnapshot([
        makeSession({
          state: "needs_takeover",
          blocker: {
            kind: "two_factor",
            domain: "github.com",
            displayUrl: "https://github.com/sessions/two-factor",
            reasonCode: "two_factor",
            detectedAt: "2026-12-26T00:00:01Z",
          },
          frameDataUrl: VALID_FRAME_B,
        }),
      ]),
    );
    const veiled = win.latestSnapshot()?.items[0];
    expect(veiled?.privacyVeil).toBe(true);
    expect(veiled?.privacyReason).toBe("two_factor");
    expect(veiled?.frameDataUrl).toBeUndefined();

    // Vault fill also activates privacy veil
    const vaultPrivacy = resolveWatchPipPrivacyState(
      makeSession({ stepKind: "vault_fill" }),
      false,
    );
    expect(vaultPrivacy).toEqual({
      privacyVeil: true,
      privacyReason: "vault_fill",
    });

    // Screen lock wipes frames, releases watch lease, and destroys window within <= 180ms
    screenLocked = true;
    bus.emit("pocket-handoff.lock-changed", { locked: true });
    expect(win.latestSnapshot()?.locked).toBe(true);
    expect(win.latestSnapshot()?.items[0]?.frameDataUrl).toBeUndefined();
    expect(watchCalls.at(-1)).toEqual({
      sessionId: "ok-sess-1",
      watching: false,
    });

    expect(WATCH_PIP_LOCK_HIDE_MS).toBeLessThanOrEqual(180);
    vi.advanceTimersByTime(WATCH_PIP_LOCK_HIDE_MS);
    expect(win.destroyed).toBe(true);
    expect(mod.isWindowAlive()).toBe(false);
  });

  it("persists dragged/resized bounds, clamps out-of-bounds displays, and handles Flight Mode auto-pause", () => {
    mainWin.focused = false;
    pushSnapshot(makeSnapshot([makeSession()]));
    const win = createdWindows[0]!;
    win.emit("ready-to-show");

    // Simulate user drag + resize
    win.bounds = { x: 820, y: 400, width: 420, height: 280 };
    win.emit("moved");
    vi.advanceTimersByTime(WATCH_PIP_BOUNDS_DEBOUNCE_MS);
    expect(config.get().watchPip?.bounds).toEqual({
      x: 820,
      y: 400,
      width: 420,
      height: 280,
    });
    expect(mod.hasCustomBounds()).toBe(true);

    // Simulate Flight Mode blocking external session
    pushSnapshot(
      makeSnapshot(
        [makeSession({ state: "airgap_blocked", frameDataUrl: "" })],
        {
          airgapEnabled: true,
        },
      ),
    );
    expect(win.latestSnapshot()?.airgapPaused).toBe(true);
    expect(win.latestSnapshot()?.items).toEqual([]);
    expect(watchCalls.at(-1)).toEqual({
      sessionId: "ok-sess-1",
      watching: false,
    });

    vi.advanceTimersByTime(WATCH_PIP_AIRGAP_AUTO_CLOSE_MS);
    expect(win.destroyed).toBe(true);

    // Loopback session during Flight Mode stays alive offline
    pushSnapshot(
      makeSnapshot(
        [
          makeSession({
            sessionId: "ok-local",
            domain: "127.0.0.1",
            displayUrl: "http://127.0.0.1:3000",
            state: "browsing",
          }),
        ],
        { airgapEnabled: true },
      ),
    );
    const localWin = createdWindows[1]!;
    localWin.emit("ready-to-show");
    expect(localWin.latestSnapshot()?.airgapPaused).toBe(false);
    expect(localWin.latestSnapshot()?.items[0]?.domain).toBe("127.0.0.1");
  });

  it("maintains macOS skipTransformProcessType across 10+ open/close cycles and updates policy from context menu", () => {
    mainWin.focused = false;
    for (let i = 0; i < 10; i += 1) {
      const id = `ok-cycle-${i}`;
      pushSnapshot(makeSnapshot([makeSession({ sessionId: id })]));
      const win = createdWindows[i]!;
      win.emit("ready-to-show");
      expect(isRegularInteractiveWindow(win)).toBe(false);
      expect(
        win.visibleOnAllWorkspacesCalls.every(
          (call) => call.options?.skipTransformProcessType === true,
        ),
      ).toBe(true);
      mod.dismissSession(id, { manual: true });
      expect(win.destroyed).toBe(true);
    }

    // Open again and verify context menu controls
    pushSnapshot(makeSnapshot([makeSession({ sessionId: "ok-menu" })]));
    const menuWin = createdWindows.at(-1)!;
    menuWin.emit("ready-to-show");
    mod.openContextMenu();
    expect(lastContextMenu).toBeDefined();
    expect(lastContextMenu!.length).toBe(6);

    // Toggle "Keep above other apps" off -> alwaysOnTop false
    lastContextMenu![1]!.click?.(
      undefined as never,
      undefined,
      undefined as never,
    );
    expect(mod.preferences().alwaysOnTop).toBe(false);
    expect(menuWin.alwaysOnTop).toBe(false);

    // Toggle "Protect from screen sharing & recording" off
    lastContextMenu![3]!.click?.(
      undefined as never,
      undefined,
      undefined as never,
    );
    expect(mod.preferences().contentProtection).toBe(false);
    expect(menuWin.contentProtection).toBe(false);
  });

  it("serves localized HTML with strict CSP via app://watch-pip/ and registers validated main-window IPC", async () => {
    expect(protocolHandler).toBeDefined();
    const res = await protocolHandler!(new Request("app://watch-pip/"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy")).toContain(
      "connect-src 'none'",
    );
    const html = await res.text();
    expect(html).toContain("watch-pip-root");

    const notFound = await protocolHandler!(
      new Request("app://other-host/index.html"),
    );
    expect(notFound.status).toBe(404);

    // Register IPC and validate handlers
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const dispose = registerWatchPipIpc({
      ctx: host.ctx,
      watchPip: mod,
      handleMainFrame: (channel, fn) => {
        handlers.set(channel, fn);
      },
      sendToWindow: (channel, payload) => {
        sent.push({ channel, payload });
        return true;
      },
      rejectForbiddenKeys,
    });

    const state = handlers.get(WATCH_PIP_IPC.watchPipGetState)!();
    expect(state).toMatchObject({
      supported: true,
      preferences: DEFAULT_WATCH_PIP_PREFERENCES,
    });

    const updated = handlers.get(WATCH_PIP_IPC.watchPipUpdatePreferences)!({
      hideInFullscreen: true,
    });
    expect(updated).toMatchObject({
      preferences: { hideInFullscreen: true },
    });
    expect(
      sent.some((e) => e.channel === WATCH_PIP_IPC.watchPipStateEvent),
    ).toBe(true);

    expect(() =>
      handlers.get(WATCH_PIP_IPC.watchPipOpen)!("../evil-traversal"),
    ).toThrow();
    dispose();
  });

  it("awaits setWatching(false) completion during stop() before resolving", async () => {
    mainWin.focused = false;
    pushSnapshot(makeSnapshot([makeSession({ sessionId: "ok-stop-wait" })]));
    const win = createdWindows[0]!;
    win.emit("ready-to-show");
    expect(mod.watchedSessionId()).toBe("ok-stop-wait");

    let resolveRelease: (() => void) | undefined;
    setWatchingImpl = (_sessionId, watching) => {
      if (watching) return Promise.resolve({ ok: true });
      return new Promise((resolve) => {
        resolveRelease = () => resolve({ ok: true });
      });
    };

    let stopResolved = false;
    const stopPromise = mod.stop().then(() => {
      stopResolved = true;
    });

    // Flush microtasks — stop() must remain pending until daemon confirms release
    await Promise.resolve();
    await Promise.resolve();
    expect(stopResolved).toBe(false);
    expect(watchCalls.at(-1)).toEqual({
      sessionId: "ok-stop-wait",
      watching: false,
    });

    resolveRelease!();
    await stopPromise;
    expect(stopResolved).toBe(true);
    expect(win.destroyed).toBe(true);
  });

  it("bounds stop() lease release timeout on a hung daemon and swallows rejection errors gracefully", async () => {
    mainWin.focused = false;
    pushSnapshot(makeSnapshot([makeSession({ sessionId: "ok-stop-hung" })]));
    const win = createdWindows[0]!;
    win.emit("ready-to-show");

    // Simulate a daemon that never responds to setWatching(false)
    setWatchingImpl = (_sessionId, watching) =>
      watching ? Promise.resolve({ ok: true }) : new Promise(() => {});

    let stopResolved = false;
    const stopPromise = mod.stop().then(() => {
      stopResolved = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    vi.advanceTimersByTime(WATCH_PIP_STOP_RELEASE_TIMEOUT_MS - 1);
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    vi.advanceTimersByTime(1);
    await stopPromise;
    expect(stopResolved).toBe(true);

    // Also verify rejecting daemon never throws unhandled error during stop()
    await host.stop("quit");
    const rejectingMod = new WatchPipModule({
      preload: "/fake/watch-pip-lingerx.cjs",
      openKitchen: {
        getState: async () => makeSnapshot([]),
        addSnapshotListener: (listener) => {
          snapshotListeners.add(listener);
          return () => snapshotListeners.delete(listener);
        },
        setWatching: async (sessionId, watching) => {
          watchCalls.push({ sessionId, watching });
          if (!watching) {
            throw new Error("daemon control socket closed");
          }
          return { ok: true };
        },
        startTakeover: async () => ({ ok: true }),
        stopSession: async () => ({ ok: true }),
      },
      windows,
      platform: "darwin",
      headless: () => false,
      now: () => nowMs,
      isDarkTheme: () => true,
      getWorkArea: () => workArea,
      getSession: () => ({
        protocol: {
          handle: () => {},
          unhandle: () => {},
        },
      }),
      createWindow: (opts) => {
        const w = new FakePipWindow({
          x: opts.x ?? 0,
          y: opts.y ?? 0,
          width: opts.width ?? 380,
          height: opts.height ?? 250,
        });
        createdWindows.push(w);
        return w;
      },
      registerWindowIpc: false,
    });
    const rejectingHost = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        new LanguageModule({ systemLanguages: () => ["en"] }),
        {
          name: "PocketHandoff",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        rejectingMod,
      ],
      { config, log: silentLog, bus: new EventBus() },
    );
    await rejectingHost.start();
    rejectingMod.handleOpenKitchenSnapshot(
      makeSnapshot([makeSession({ sessionId: "ok-stop-reject" })]),
    );
    createdWindows.at(-1)!.emit("ready-to-show");
    await expect(rejectingMod.stop()).resolves.toBeUndefined();
    await rejectingHost.stop("quit");
  });
});
