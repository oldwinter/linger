import { EventEmitter } from "node:events";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { translator } from "../../i18n/language.js";
import {
  POINT_CHAT_IPC,
  type PointChatCardState,
} from "../../shared/point-chat.js";
import { ConfigStore } from "../config.js";
import type { Logger } from "../log.js";
import { EventBus, ModuleHost } from "../modules.js";
import { tempDirectory } from "../test-support.js";
import { trayMenu } from "../tray-menu.js";

const mockState = vi.hoisted(() => {
  class MiniEmitter {
    readonly #listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    on(event: string, fn: (...args: unknown[]) => void) {
      const set = this.#listeners.get(event) ?? new Set();
      set.add(fn);
      this.#listeners.set(event, set);
      return this;
    }
    once(event: string, fn: (...args: unknown[]) => void) {
      const wrap = (...args: unknown[]) => {
        this.off(event, wrap);
        fn(...args);
      };
      return this.on(event, wrap);
    }
    off(event: string, fn: (...args: unknown[]) => void) {
      this.#listeners.get(event)?.delete(fn);
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      for (const fn of [...(this.#listeners.get(event) ?? [])]) fn(...args);
      return true;
    }
    listenerCount(event: string): number {
      return this.#listeners.get(event)?.size ?? 0;
    }
    clear(): void {
      this.#listeners.clear();
    }
  }

  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const createdWindows: FakeWindow[] = [];
  const screenEmitter = new MiniEmitter();
  const openExternal = vi.fn(async () => undefined);
  let displays = [
    {
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      scaleFactor: 2,
    },
    {
      id: 2,
      bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
      workArea: { x: 1440, y: 25, width: 1920, height: 1055 },
      scaleFactor: 1,
    },
  ];

  class FakeWebContents extends MiniEmitter {
    url = "";
    mainFrame = { url: "" };
    readonly sent: { channel: string; payload: unknown }[] = [];
    send = vi.fn((channel: string, payload: unknown) => {
      this.sent.push({ channel, payload });
    });
    getURL = vi.fn(() => this.url);
    setWindowOpenHandler = vi.fn();
  }

  class FakeWindow extends MiniEmitter {
    readonly webContents = new FakeWebContents();
    bounds: { x: number; y: number; width: number; height: number };
    destroyed = false;
    visible = false;
    constructor(options: Record<string, unknown>) {
      super();
      this.bounds = {
        x: Number(options.x ?? 0),
        y: Number(options.y ?? 0),
        width: Number(options.width ?? 424),
        height: Number(options.height ?? 148),
      };
      createdWindows.push(this);
    }
    loadURL = vi.fn(async (url: string) => {
      this.webContents.url = url;
      this.webContents.mainFrame = { url };
      this.emit("ready-to-show");
      this.webContents.emit("did-finish-load");
    });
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
    isVisible = vi.fn(() => this.visible);
    isDestroyed = vi.fn(() => this.destroyed);
    destroy = vi.fn(() => {
      if (this.destroyed) return;
      this.destroyed = true;
      this.visible = false;
      this.emit("closed");
    });
    getBounds = vi.fn(() => ({ ...this.bounds }));
    setBounds = vi.fn(
      (next: { x: number; y: number; width: number; height: number }) => {
        this.bounds = { ...next };
      },
    );
    setOpacity = vi.fn();
    setIgnoreMouseEvents = vi.fn();
    setVisibleOnAllWorkspaces = vi.fn();
    setAlwaysOnTop = vi.fn();
    setMenuBarVisibility = vi.fn();
    setBackgroundColor = vi.fn();
  }

  const fakeSession = {
    protocol: { handle: vi.fn(), unhandle: vi.fn() },
    webRequest: { onBeforeRequest: vi.fn() },
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
  };

  return {
    FakeWindow,
    ipcHandlers,
    ipcListeners,
    createdWindows,
    fakeSession,
    screenEmitter,
    openExternal,
    getDisplays: () => displays,
    setDisplays: (next: typeof displays) => {
      displays = next;
    },
  };
});

vi.mock("electron", () => ({
  app: { commandLine: { getSwitchValue: () => "" }, getFileIcon: vi.fn() },
  BrowserWindow: Object.assign(mockState.FakeWindow, {
    getAllWindows: () => mockState.createdWindows.filter((w) => !w.destroyed),
  }),
  desktopCapturer: { getSources: vi.fn(async () => []) },
  ipcMain: {
    handle: vi.fn(
      (channel: string, handler: (...args: unknown[]) => unknown) => {
        mockState.ipcHandlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      mockState.ipcHandlers.delete(channel);
    }),
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      const set = mockState.ipcListeners.get(channel) ?? new Set();
      set.add(listener);
      mockState.ipcListeners.set(channel, set);
    }),
    removeListener: vi.fn(
      (channel: string, listener: (...args: unknown[]) => void) => {
        mockState.ipcListeners.get(channel)?.delete(listener);
      },
    ),
  },
  nativeTheme: Object.assign(new EventEmitter(), {
    shouldUseDarkColors: false,
    themeSource: "system",
  }),
  screen: {
    getAllDisplays: () => mockState.getDisplays(),
    getPrimaryDisplay: () => mockState.getDisplays()[0],
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    getDisplayNearestPoint: () => mockState.getDisplays()[0],
    getDisplayMatching: () => mockState.getDisplays()[0],
    on: (ev: string, fn: (...args: unknown[]) => void) =>
      mockState.screenEmitter.on(ev, fn),
    off: (ev: string, fn: (...args: unknown[]) => void) =>
      mockState.screenEmitter.off(ev, fn),
  },
  session: { fromPartition: vi.fn(() => mockState.fakeSession) },
  shell: { openExternal: mockState.openExternal },
}));

vi.mock(
  "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
  () => ({ default: new Uint8Array([0x77, 0x4f, 0x46, 0x32]) }),
);
vi.mock("../../shell/messages.html", () => ({ default: "<script></script>" }));
vi.mock("../../shell/point-chat-overlay.html", () => ({
  default: "<!doctype html><html><body></body></html>",
}));
vi.mock("../../shell/point-chat-card.html", () => ({
  default: "<!doctype html><html><body></body></html>",
}));

const { PointChatController } = await import("./controller.js");
const { AppIconCache } = await import("./screen-crop.js");

const log: Logger = { info: () => {}, warn: () => {}, error: () => {} };

function makeFakeImage() {
  const img = {
    getSize: () => ({ width: 1440, height: 900 }),
    isEmpty: () => false,
    crop: () => img,
    resize: () => img,
    toPNG: () => Buffer.alloc(256, 0x41),
    toJPEG: () => Buffer.alloc(256, 0x42),
  };
  return img;
}

function deferred<T>() {
  let resolve!: (val: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockState.ipcHandlers.clear();
  mockState.ipcListeners.clear();
  mockState.screenEmitter.clear();
  mockState.createdWindows.length = 0;
  mockState.setDisplays([
    {
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      scaleFactor: 2,
    },
    {
      id: 2,
      bounds: { x: 1440, y: 0, width: 1920, height: 1080 },
      workArea: { x: 1440, y: 25, width: 1920, height: 1055 },
      scaleFactor: 1,
    },
  ]);
});

function createHarness(
  overrides?: Partial<{
    airgap: () => boolean;
    agents: readonly Record<string, unknown>[];
    now: () => number;
    micState: "granted" | "denied" | "not_determined";
  }>,
) {
  const dir = tempDirectory();
  const config = new ConfigStore(path.join(dir, "config.json"));
  config.update({ serverUrl: "http://127.0.0.1:4100", tenantId: "t_1" });
  const bus = new EventBus();
  let airgapFlag = false;
  const isAirgap = overrides?.airgap ?? (() => airgapFlag);

  const defaultAgents = () => [
    {
      actorId: "actor_cloud",
      displayName: "Cloud Architect",
      isAnotherMe: true,
      modelLabel: "claude-sonnet-4-5",
      isLocal: false,
      supportsVision: true,
      blockedByAirgap: isAirgap(),
    },
    {
      actorId: "actor_local",
      displayName: "Local Qwen",
      isAnotherMe: false,
      modelLabel: "qwen2.5-vl-7b",
      isLocal: true,
      supportsVision: true,
      blockedByAirgap: false,
    },
  ];

  let watchCallback: ((snap: unknown) => void) | null = null;
  const startSideChatTurn = vi.fn(async (input: { actorId: string }) => ({
    ok: true,
    sideChatId: `sc_${input.actorId}`,
    parentRoomId: `room_${input.actorId}`,
    resolvedActorId:
      input.actorId === "another-me" ? "actor_cloud" : input.actorId,
    messageId: "msg_1",
  }));
  const sendFollowUpTurn = vi.fn(async () => ({
    ok: true,
    messageId: "msg_2",
  }));
  const cancelRun = vi.fn(async () => true);
  const promoteSideChat = vi.fn(async () => ({ ok: true }));
  const watchSideChat = vi.fn(
    async (opts: { onUpdate: (snap: unknown) => void }) => {
      watchCallback = opts.onUpdate;
    },
  );
  const service = {
    invalidateCache: vi.fn(),
    resolveAgents: vi.fn(async () => ({
      connected: true,
      signedIn: true,
      airgapEnabled: isAirgap(),
      anotherMeActorId: "actor_cloud",
      anotherMeRoomId: "room_cloud",
      agents: overrides?.agents ?? defaultAgents(),
    })),
    startSideChatTurn,
    sendFollowUpTurn,
    cancelRun,
    promoteSideChat,
    transcribeWav: vi.fn(async () => ({ ok: true as const, transcript: "ok" })),
    watchSideChat,
  };

  const hitTest = vi.fn(async () => ({
    found: true,
    mode: "element" as const,
    token: "tok_1",
    bounds: { x: 300, y: 200, width: 240, height: 60 },
    appName: "Safari",
    appPath: "/Applications/Safari.app",
    label: "Error Banner",
    isSecure: false,
    scopeDepth: 0,
    maxScopeDepth: 2,
  }));
  const adjustScope = vi.fn(async (token: string, delta: -1 | 1) => ({
    found: true,
    mode: "element" as const,
    token,
    bounds: { x: 1600, y: 200, width: 400, height: 120 },
    appName: "VS Code",
    label: delta > 0 ? "Panel" : "Line",
    isSecure: false,
    scopeDepth: delta > 0 ? 1 : 0,
    maxScopeDepth: 2,
  }));
  const inspect = vi.fn(async () => ({
    found: true,
    mode: "element" as const,
    token: "tok_1",
    bounds: { x: 300, y: 200, width: 240, height: 60 },
    appName: "Safari",
    appPath: "/Applications/Safari.app",
    label: "Error Banner",
    text: "Build error",
    isSecure: false,
    scopeDepth: 0,
    maxScopeDepth: 2,
  }));

  const getSources = vi.fn(async () => [
    { id: "screen:1", display_id: "1", thumbnail: makeFakeImage() },
  ]);
  const promptPerm = vi.fn(async () => []);
  const openSettingsPerm = vi.fn(async () => undefined);
  const iconCache = new AppIconCache({
    getFileIcon: async () => makeFakeImage(),
  });

  const controller = new PointChatController({
    overlayPreload: "/fake/overlay.cjs",
    cardPreload: "/fake/card.cjs",
    sessionCookie: async () => "teamhub_session=tok",
    platform: "darwin",
    captureHideDelayMs: 0,
    isAirgapEnabled: isAirgap,
    now: overrides?.now,
    iconCache,
    service: service as never,
    nativeBridge: {
      isAvailable: () => true,
      warmup: vi.fn(async () => undefined),
      hitTest,
      adjustScope,
      inspect,
      windowAt: vi.fn(async () => null),
      dispose: vi.fn(),
    },
    screenCropDeps: {
      getAllDisplays: () => mockState.getDisplays(),
      getDisplayMatching: () => mockState.getDisplays()[0]!,
      getPrimaryDisplay: () => mockState.getDisplays()[0]!,
      getSources,
    },
    permissions: {
      permissions: {
        status: () => [
          {
            id: "accessibility",
            state: "granted",
            prompt: "available",
            relaunch_required: false,
          },
          {
            id: "screen_recording",
            state: "granted",
            prompt: "available",
            relaunch_required: false,
          },
          {
            id: "microphone",
            state: overrides?.micState ?? "denied",
            prompt: "available",
            relaunch_required: false,
          },
        ],
        prompt: promptPerm,
        openSettings: openSettingsPerm,
        request: vi.fn(async () => true),
      } as never,
    } as never,
  });

  const host = new ModuleHost(
    [
      { name: "Config", dependsOn: [], async start() {}, async stop() {} },
      {
        name: "Language",
        dependsOn: [],
        current: () => "en",
        async start() {},
        async stop() {},
      } as never,
      controller,
    ],
    { config, bus, log },
  );

  return {
    host,
    controller,
    config,
    bus,
    service,
    startSideChatTurn,
    sendFollowUpTurn,
    cancelRun,
    promoteSideChat,
    watchSideChat,
    getWatchCallback: () => watchCallback,
    hitTest,
    adjustScope,
    inspect,
    getSources,
    promptPerm,
    openSettingsPerm,
    setAirgap: (v: boolean) => {
      airgapFlag = v;
    },
  };
}

describe("Point & Chat Wave 5 adversarial security, concurrency, and UX regressions", () => {
  it("P0-2 & P0-3: keeps activeRun on cancel failure, fails closed in Air-Gap with unresolved agent, and unbinds Stage 2 Side Chat when switching agents", async () => {
    const h = createHarness();
    await h.host.start();
    await h.controller.startSession();
    const overlay1 = mockState.createdWindows[0]!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      {
        sender: overlay1.webContents,
        senderFrame: overlay1.webContents.mainFrame,
      },
      {
        token: "tok_1",
        x: 320,
        y: 220,
        bounds: { x: 300, y: 200, width: 240, height: 60 },
        mode: "element",
      },
    );
    const cardWin = mockState.createdWindows[2]!;
    const cardEv = {
      sender: cardWin.webContents,
      senderFrame: cardWin.webContents.mainFrame,
    };

    // Turn 1 starts on Cloud Architect (Air-Gap OFF)
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(cardEv, {
        prompt: "Analyze this",
      }),
    ).toEqual({ ok: true });
    expect(h.startSideChatTurn).toHaveBeenCalledTimes(1);
    expect(h.controller.getCardState().sideChatId).toBe("sc_actor_cloud");

    // Simulate active run observed, then cancelRun fails -> activeRun MUST remain & error surfaced
    h.getWatchCallback()?.({
      messages: [
        {
          id: "msg_1",
          role: "human",
          body: "Analyze this",
          createdAt: "2026-12-14T00:00:00Z",
          captureSummary: {
            mode: "element",
            appName: "Safari",
            label: "Error Banner",
            screenshotAttached: true,
          },
        },
      ],
      activeRun: {
        runId: "run_live",
        status: "running",
        activityKind: "thinking",
        activityLabel: "Thinking…",
      },
      error: null,
    });
    // P2-2: Local icon and screenshotDataUrl MUST be preserved across server snapshots
    const turn1Summary =
      h.controller.getCardState().messages[0]?.captureSummary;
    expect(turn1Summary?.appIconDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(turn1Summary?.screenshotDataUrl).toMatch(/^data:image\/png;base64,/);

    h.cancelRun.mockResolvedValueOnce(false);
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardCancelRun)!(cardEv);
    expect(h.controller.getCardState().activeRun?.runId).toBe("run_live");
    expect(h.controller.getCardState().error?.code).toBe("RUN_CANCEL_FAILED");

    h.cancelRun.mockResolvedValueOnce(true);
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardCancelRun)!(cardEv);
    expect(h.controller.getCardState().activeRun).toBeNull();

    // P0-3: Enable Air-Gap in Stage 2 -> switch to Local Qwen -> MUST unbind Cloud Side Chat
    // and preserve captured context so next submit starts a FRESH Local Side Chat!
    h.setAirgap(true);
    h.bus.emit("airgap.changed");
    await Promise.resolve();
    await Promise.resolve();

    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSelectAgent)!(
      cardEv,
      "actor_local",
    );
    const afterSwitch = h.controller.getCardState();
    expect(afterSwitch.sideChatId).toBeNull();
    expect(afterSwitch.messages).toEqual([]);
    expect(afterSwitch.capture?.appName).toBe("Safari");

    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(cardEv, {
        prompt: "Retry locally",
      }),
    ).toEqual({ ok: true });
    expect(h.sendFollowUpTurn).not.toHaveBeenCalled();
    expect(h.startSideChatTurn).toHaveBeenCalledTimes(2);
    expect(h.startSideChatTurn.mock.calls[1]![0].actorId).toBe("actor_local");

    // P0-3: Unresolved unknown actorId under Air-Gap fails CLOSED
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSelectAgent)!(
      cardEv,
      "actor_nonexistent",
    );
    const blocked = (await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(cardEv, {
      prompt: "Should fail closed",
    })) as { ok: boolean };
    expect(blocked.ok).toBe(false);
    expect(h.startSideChatTurn).toHaveBeenCalledTimes(2);
    expect(h.sendFollowUpTurn).not.toHaveBeenCalled();

    await h.host.stop("quit");
  });

  it("P0-4: fails closed when inspect() returns null after secure hover or on element mode", async () => {
    const h = createHarness();
    h.hitTest.mockResolvedValueOnce({
      found: true,
      mode: "element",
      token: "tok_pw",
      bounds: { x: 100, y: 100, width: 200, height: 32 },
      appName: "1Password",
      appPath: "/Applications/1Password.app",
      label: "Password",
      isSecure: true,
      scopeDepth: 0,
      maxScopeDepth: 2,
    });
    h.inspect.mockResolvedValueOnce(null as never);

    await h.host.start();
    await h.controller.startSession();
    const overlay1 = mockState.createdWindows[0]!;
    const overlayEv = {
      sender: overlay1.webContents,
      senderFrame: overlay1.webContents.mainFrame,
    };

    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayHover)!(overlayEv, {
      x: 150,
      y: 115,
    });
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      overlayEv,
      {
        token: "tok_pw",
        x: 150,
        y: 115,
        bounds: { x: 100, y: 100, width: 200, height: 32 },
        mode: "element",
      },
    );

    const secureState = h.controller.getCardState();
    expect(secureState.capture?.isSecure).toBe(true);
    expect(secureState.capture?.screenshotUnavailableReason).toBe(
      "secure_field",
    );
    expect(h.getSources).not.toHaveBeenCalled();

    // Non-secure element inspect() timeout STILL suppresses auto-screenshot fail-closed
    h.controller.cancelSession();
    h.inspect.mockResolvedValueOnce(null as never);
    await h.controller.startSession();
    const overlayNext = mockState.createdWindows[3]!;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      {
        sender: overlayNext.webContents,
        senderFrame: overlayNext.webContents.mainFrame,
      },
      {
        x: 150,
        y: 115,
        bounds: { x: 100, y: 100, width: 200, height: 32 },
        mode: "element",
      },
    );
    expect(
      h.controller.getCardState().capture?.screenshotUnavailableReason,
    ).toBe("capture_failed");
    expect(h.getSources).not.toHaveBeenCalled();

    await h.host.stop("quit");
  });

  it("P0-5: guards async commits, double-clicks, card close during Turn 1, and repoint during screenshot capture", async () => {
    const h = createHarness();
    const inspectGate = deferred<Awaited<ReturnType<typeof h.inspect>>>();
    h.inspect.mockImplementationOnce(() => inspectGate.promise);

    await h.host.start();
    await h.controller.startSession();
    const overlay1 = mockState.createdWindows[0]!;
    const overlayEv = {
      sender: overlay1.webContents,
      senderFrame: overlay1.webContents.mainFrame,
    };
    const commitHandler = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayCommitElement,
    )!;

    // Fire two concurrent commits (double-click)
    const p1 = commitHandler(overlayEv, {
      x: 200,
      y: 200,
      bounds: { x: 100, y: 100, width: 200, height: 60 },
      mode: "element",
    });
    const p2 = commitHandler(overlayEv, {
      x: 200,
      y: 200,
      bounds: { x: 100, y: 100, width: 200, height: 60 },
      mode: "element",
    });
    expect(await p2).toMatchObject({ ok: false });

    // Cancel session while p1 is awaiting inspect() -> MUST NOT spawn a zombie card window!
    h.controller.cancelSession();
    inspectGate.resolve({
      found: true,
      mode: "element",
      token: "tok_1",
      bounds: { x: 100, y: 100, width: 200, height: 60 },
      appName: "Safari",
      appPath: "/Applications/Safari.app",
      label: "Late",
      text: "Late",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 0,
    });
    expect(await p1).toMatchObject({ ok: false });
    expect(mockState.createdWindows).toHaveLength(2);
    expect(h.controller.isActive()).toBe(false);

    // Close card while Turn 1 startSideChatTurn() is in flight -> MUST NOT start leaked watcher!
    const submitGate = deferred<{
      ok: boolean;
      sideChatId: string;
      parentRoomId: string;
      resolvedActorId: string;
      messageId: string;
    }>();
    h.startSideChatTurn.mockImplementationOnce(() => submitGate.promise);
    await h.controller.startSession();
    const overlay3 = mockState.createdWindows[2]!;
    await commitHandler(
      {
        sender: overlay3.webContents,
        senderFrame: overlay3.webContents.mainFrame,
      },
      {
        x: 200,
        y: 200,
        bounds: { x: 100, y: 100, width: 200, height: 60 },
        mode: "element",
      },
    );
    const cardWin = mockState.createdWindows[4]!;
    const submitPromise = mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(
      {
        sender: cardWin.webContents,
        senderFrame: cardWin.webContents.mainFrame,
      },
      { prompt: "In flight" },
    );
    cardWin.destroy();
    submitGate.resolve({
      ok: true,
      sideChatId: "sc_leaked",
      parentRoomId: "room_1",
      resolvedActorId: "actor_cloud",
      messageId: "m1",
    });
    expect(await submitPromise).toMatchObject({ ok: false });
    expect(h.watchSideChat).not.toHaveBeenCalled();

    // Repoint while on-demand screenshot toggle is mid-capture -> card MUST stay hidden & restore skipped
    await h.controller.startSession();
    const overlay5 = mockState.createdWindows[5]!;
    await commitHandler(
      {
        sender: overlay5.webContents,
        senderFrame: overlay5.webContents.mainFrame,
      },
      {
        x: 200,
        y: 200,
        bounds: { x: 100, y: 100, width: 200, height: 60 },
        mode: "element",
      },
    );
    const cardWin2 = mockState.createdWindows[7]!;
    const cardEv2 = {
      sender: cardWin2.webContents,
      senderFrame: cardWin2.webContents.mainFrame,
    };
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardToggleOption)!(cardEv2, {
      option: "includeScreenshot",
      value: false,
    });
    const screenshotGate = deferred<
      Array<{
        id: string;
        display_id: string;
        thumbnail: ReturnType<typeof makeFakeImage>;
      }>
    >();
    h.getSources.mockImplementationOnce(() => screenshotGate.promise);
    const togglePromise = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardToggleOption,
    )!(cardEv2, {
      option: "includeScreenshot",
      value: true,
    });
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardRepoint)!(cardEv2);
    expect(cardWin2.visible).toBe(false);
    screenshotGate.resolve([
      { id: "screen:1", display_id: "1", thumbnail: makeFakeImage() },
    ]);
    await togglePromise;
    expect(cardWin2.visible).toBe(false);

    await h.host.stop("quit");
  });

  it("P1-1, P1-7, P1-8, P1-9, P2-3, P2-5, P2-6: handles pending grace, Turn 1 rollback, openInMain error, enabled:false, secondary display & Esc during repoint, display hot-plug, mic settings, external URL, and subframe rejection", async () => {
    let clock = 10_000;
    const h = createHarness({ now: () => clock, micState: "denied" });
    await h.host.start();

    // P1-8: enabled: false blocks startSession and hides Point & Chat tray item
    h.controller.updateSettings({ enabled: false });
    expect(await h.controller.startSession()).toMatchObject({ ok: false });
    const hiddenTray = trayMenu(
      {
        status: { tone: "online", label: "Online", running: 0 },
        preventSleep: false,
        enrolled: true,
        pointChatEnabled: false,
        pointChatAccelerator: null,
      },
      translator("en"),
    );
    expect(
      hiddenTray.some((i) => i.kind === "action" && i.action === "point-chat"),
    ).toBe(false);

    h.controller.updateSettings({ enabled: true });
    await h.controller.startSession();
    const [overlay1, overlay2] = mockState.createdWindows;

    // P2-6: Subframe with matching URL MUST be rejected
    expect(() =>
      mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayHover)!(
        {
          sender: overlay1!.webContents,
          senderFrame: { url: "app://point-chat/overlay" },
        },
        { x: 100, y: 100 },
      ),
    ).toThrow("Not allowed");

    // P1-9: Secondary display hover focuses Display 2 & adjustScope works without explicit token
    h.hitTest.mockResolvedValueOnce({
      found: true,
      mode: "element",
      token: "tok_disp2",
      bounds: { x: 1600, y: 200, width: 220, height: 50 },
      appName: "VS Code",
      appPath: "/Applications/VSCode.app",
      label: "Line 42",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 2,
    });
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayHover)!(
      {
        sender: overlay2!.webContents,
        senderFrame: overlay2!.webContents.mainFrame,
      },
      { x: 1650, y: 210 },
    );
    expect(overlay2!.focus).toHaveBeenCalled();
    const stepped = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayScopeDelta,
    )!(
      {
        sender: overlay1!.webContents,
        senderFrame: overlay1!.webContents.mainFrame,
      },
      { delta: 1 },
    );
    expect(stepped).toMatchObject({ token: "tok_disp2", scopeDepth: 1 });

    // Commit element -> open card
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      {
        sender: overlay2!.webContents,
        senderFrame: overlay2!.webContents.mainFrame,
      },
      {
        token: "tok_disp2",
        x: 1650,
        y: 210,
        bounds: { x: 1600, y: 200, width: 220, height: 50 },
        mode: "element",
      },
    );
    const cardWin = mockState.createdWindows[2]!;
    const cardEv = {
      sender: cardWin.webContents,
      senderFrame: cardWin.webContents.mainFrame,
    };

    // P2-3: Denied microphone opens System Settings rather than prompt
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardOpenPermission)!(
      cardEv,
      "microphone",
    );
    expect(h.openSettingsPerm).toHaveBeenCalledWith("microphone");
    expect(h.promptPerm).not.toHaveBeenCalled();

    // P2-5: Safe external URL handler allows https:// and rejects javascript:/file:
    const openExt = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardOpenExternalUrl,
    )!;
    expect(await openExt(cardEv, "https://docs.example.com/guide")).toBe(true);
    expect(mockState.openExternal).toHaveBeenCalledWith(
      "https://docs.example.com/guide",
    );
    expect(await openExt(cardEv, "javascript:alert(1)")).toBe(false);
    expect(await openExt(cardEv, "file:///etc/passwd")).toBe(false);

    // P1-7: Turn 1 failure rolls back Stage 2 -> Stage 1 composer & removes phantom optimistic message
    h.startSideChatTurn.mockResolvedValueOnce({
      ok: false,
      code: "SERVER_500",
      error: "Upstream failed",
    } as never);
    const failedTurn = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(cardEv, { prompt: "First try" });
    expect(failedTurn).toEqual({ ok: false, error: "Upstream failed" });
    const afterFail: PointChatCardState = h.controller.getCardState();
    expect(afterFail.stage).toBe("composer");
    expect(afterFail.messages).toEqual([]);
    expect(afterFail.error?.message).toBe("Upstream failed");

    // Successful retry -> P1-1 pending grace keeps optimistic spinner on immediate null activeRun snapshot
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!(cardEv, {
        prompt: "Second try",
      }),
    ).toEqual({ ok: true });
    clock += 500;
    h.getWatchCallback()?.({
      messages: [
        {
          id: "msg_1",
          role: "human",
          body: "Second try",
          createdAt: "2026-12-14T00:00:00Z",
        },
      ],
      activeRun: null,
      error: null,
    });
    expect(h.controller.getCardState().activeRun?.runId).toBe("pending");
    // Once agent replies, pending activeRun clears immediately
    h.getWatchCallback()?.({
      messages: [
        {
          id: "msg_1",
          role: "human",
          body: "Second try",
          createdAt: "2026-12-14T00:00:00Z",
        },
        {
          id: "msg_2",
          role: "agent",
          body: "Done!",
          createdAt: "2026-12-14T00:00:01Z",
        },
      ],
      activeRun: null,
      error: null,
    });
    expect(h.controller.getCardState().activeRun).toBeNull();

    // P1-9: Esc during + Re-point restores card & active Stage 2 conversation instead of destroying it!
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardRepoint)!(cardEv);
    expect(h.controller.getCardState().stage).toBe("picking");
    expect(cardWin.visible).toBe(false);
    const repointOverlay = mockState.createdWindows[3]!;
    for (const fn of mockState.ipcListeners.get(POINT_CHAT_IPC.overlayCancel) ??
      []) {
      fn({
        sender: repointOverlay.webContents,
        senderFrame: repointOverlay.webContents.mainFrame,
      });
    }
    expect(cardWin.destroyed).toBe(false);
    expect(cardWin.visible).toBe(true);
    expect(h.controller.getCardState().stage).toBe("chat");
    expect(h.controller.getCardState().sideChatId).toBe("sc_actor_cloud");
    expect(h.controller.getCardState().messages).toHaveLength(2);

    // P1-9: Display hot-plug removes disconnected Display 2 and clamps card onto Display 1
    mockState.setDisplays([mockState.getDisplays()[0]!]);
    mockState.screenEmitter.emit("display-removed");
    expect(cardWin.getBounds().x).toBeLessThan(1440);

    // P1-7: openInMain failure sets card error state instead of discarding silently
    h.promoteSideChat.mockResolvedValueOnce({
      ok: false,
      error: "Promote rejected",
    } as never);
    const promoteRes = await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardOpenInMain,
    )!(cardEv);
    expect(promoteRes).toEqual({ ok: false, error: "Promote rejected" });
    expect(h.controller.getCardState().error?.code).toBe("OPEN_IN_MAIN_FAILED");

    await h.host.stop("quit");
    expect(mockState.screenEmitter.listenerCount("display-removed")).toBe(0);
  });
});
