import { EventEmitter } from "node:events";
import { readdirSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { translator } from "../../i18n/language.js";
import {
  POINT_CHAT_DEFAULT_SHORTCUT,
  POINT_CHAT_IPC,
  type PointChatCardState,
  type PointChatOverlayState,
} from "../../shared/point-chat.js";
import { ConfigStore } from "../config.js";
import { CoreModulesController } from "../core-modules-controller.js";
import type { Logger } from "../log.js";
import { EventBus, ModuleHost, type Module } from "../modules.js";
import { tempDirectory } from "../test-support.js";
import { trayMenu } from "../tray-menu.js";

const QUICK_NOTE_URL = "app://quick-note/";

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
  }
  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();
  const ipcListeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const shortcutCallbacks = new Map<string, () => void>();
  const protocolHandlers = new Map<
    string,
    (req: Request) => Response | Promise<Response>
  >();
  const createdWindows: FakeWindow[] = [];
  const externalWindows: FakeWindow[] = [];
  let permissionCheckHandler:
    | ((
        wc: unknown,
        permission: string,
        origin: string,
        details: unknown,
      ) => boolean)
    | null = null;
  let permissionRequestHandler:
    | ((
        wc: unknown,
        permission: string,
        callback: (granted: boolean) => void,
        details: unknown,
      ) => void)
    | null = null;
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
    readonly options: Record<string, unknown>;
    readonly webContents = new FakeWebContents();
    bounds: { x: number; y: number; width: number; height: number };
    destroyed = false;
    visible = false;
    opacity = 1;
    ignoreMouseEvents = false;

    constructor(options: Record<string, unknown>) {
      super();
      this.options = options;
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
    setOpacity = vi.fn((value: number) => {
      this.opacity = value;
    });
    setIgnoreMouseEvents = vi.fn((ignore: boolean) => {
      this.ignoreMouseEvents = ignore;
    });
    setVisibleOnAllWorkspaces = vi.fn();
    setAlwaysOnTop = vi.fn();
    setMenuBarVisibility = vi.fn();
    setBackgroundColor = vi.fn();
  }

  const fakeSession = {
    protocol: {
      handle: vi.fn(
        (
          scheme: string,
          handler: (req: Request) => Response | Promise<Response>,
        ) => {
          protocolHandlers.set(scheme, handler);
        },
      ),
      unhandle: vi.fn((scheme: string) => {
        protocolHandlers.delete(scheme);
      }),
    },
    webRequest: {
      onBeforeRequest: vi.fn(),
    },
    setPermissionCheckHandler: vi.fn((handler) => {
      permissionCheckHandler = handler;
    }),
    setPermissionRequestHandler: vi.fn((handler) => {
      permissionRequestHandler = handler;
    }),
  };

  return {
    FakeWindow,
    screenEvents: new MiniEmitter(),
    ipcHandlers,
    ipcListeners,
    shortcutCallbacks,
    protocolHandlers,
    createdWindows,
    externalWindows,
    fakeSession,
    getPermissionCheckHandler: () => permissionCheckHandler,
    getPermissionRequestHandler: () => permissionRequestHandler,
    getDisplays: () => displays,
    setDisplays: (next: typeof displays) => {
      displays = next;
    },
    registerShortcut: vi.fn((accel: string, cb: () => void) => {
      shortcutCallbacks.set(accel, cb);
      return true;
    }),
    unregisterShortcut: vi.fn((accel: string) => {
      shortcutCallbacks.delete(accel);
    }),
  };
});

vi.mock("electron", () => {
  const BrowserWindowMock = Object.assign(mockState.FakeWindow, {
    getAllWindows: () => [
      ...mockState.externalWindows,
      ...mockState.createdWindows.filter((w) => !w.destroyed),
    ],
  });
  return {
    app: {
      commandLine: { getSwitchValue: () => "" },
      getFileIcon: vi.fn(),
    },
    BrowserWindow: BrowserWindowMock,
    desktopCapturer: { getSources: vi.fn(async () => []) },
    globalShortcut: {
      register: mockState.registerShortcut,
      unregister: mockState.unregisterShortcut,
    },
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
      on: mockState.screenEvents.on.bind(mockState.screenEvents),
      off: mockState.screenEvents.off.bind(mockState.screenEvents),
      getAllDisplays: () => mockState.getDisplays(),
      getPrimaryDisplay: () => mockState.getDisplays()[0],
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => mockState.getDisplays()[0],
      getDisplayMatching: () => mockState.getDisplays()[0],
    },
    session: {
      fromPartition: vi.fn(() => mockState.fakeSession),
    },
  };
});

vi.mock(
  "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
  () => ({ default: new Uint8Array([0x77, 0x4f, 0x46, 0x32]) }),
);
vi.mock("../../shell/messages.html", () => ({
  default: "<script>/* messages */</script>",
}));
vi.mock("../../shell/point-chat-overlay.html", () => ({
  default:
    '<!doctype html><html lang="en"><head><title data-t="overlayPageTitle"></title></head><body></body></html>',
}));
vi.mock("../../shell/point-chat-card.html", () => ({
  default:
    '<!doctype html><html lang="en"><head><title data-t="cardPageTitle"></title></head><body></body></html>',
}));

const { PointChatController } = await import("./controller.js");
const { GlobalShortcutModule } = await import("../global-shortcut.js");
const { loadPointNativeBridge } = await import("./native-bridge-types.js");
const {
  AppIconCache,
  POINT_CHAT_MAX_PNG_BYTES,
  POINT_CHAT_MAX_SCREENSHOT_EDGE,
  captureScreenRegion,
} = await import("./screen-crop.js");

const log: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

function makeFakeImage(
  size: { width: number; height: number },
  pngSizeBytes = 1024,
) {
  let currentSize = { ...size };
  const img = {
    getSize: () => ({ ...currentSize }),
    isEmpty: () => false,
    crop: vi.fn(
      (rect: { x: number; y: number; width: number; height: number }) =>
        makeFakeImage({ width: rect.width, height: rect.height }, pngSizeBytes),
    ),
    resize: vi.fn((opts: { width?: number; height?: number }) => {
      currentSize = {
        width: opts.width ?? currentSize.width,
        height: opts.height ?? currentSize.height,
      };
      return img;
    }),
    toPNG: vi.fn(() => Buffer.alloc(pngSizeBytes, 0x41)),
    toJPEG: vi.fn(() => Buffer.alloc(4096, 0x42)),
  };
  return img;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockState.ipcHandlers.clear();
  mockState.ipcListeners.clear();
  mockState.shortcutCallbacks.clear();
  mockState.protocolHandlers.clear();
  mockState.createdWindows.length = 0;
  mockState.externalWindows.length = 0;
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

describe("native-bridge-types and screen-crop", () => {
  it("falls back to a safe no-op bridge when native-ax is absent and loads injected factories when present", async () => {
    const noop = await loadPointNativeBridge({
      moduleLoader: async () => {
        const err = new Error("missing") as NodeJS.ErrnoException;
        err.code = "ERR_MODULE_NOT_FOUND";
        throw err;
      },
    });
    expect(noop.isAvailable?.()).toBe(false);
    expect(await noop.hitTest(10, 20)).toBeNull();
    expect(await noop.adjustScope("tok", 1)).toBeNull();
    expect(await noop.inspect({ x: 10, y: 20 })).toBeNull();

    const customHit = {
      found: true,
      bounds: { x: 1, y: 2, width: 30, height: 40 },
      appName: "Finder",
      label: "Sidebar",
      isSecure: false,
      scopeDepth: 0,
      maxScopeDepth: 2,
    };
    const loaded = await loadPointNativeBridge({
      moduleLoader: async () => ({
        createPointNativeBridge: () => ({
          isAvailable: () => true,
          hitTest: async () => customHit,
          adjustScope: async () => customHit,
          inspect: async () => customHit,
        }),
      }),
    });
    expect(loaded.isAvailable?.()).toBe(true);
    expect(await loaded.hitTest(1, 2)).toEqual(customHit);
  });

  it("crops using actual thumbnail scale ratio, caps longest edge at 1440px, falls back to JPEG > 1.5 MiB, and enforces LRU 64 on AppIconCache", async () => {
    // Display is 1440x900 DIP, thumbnail returned at 2880x1800 (2x actual ratio)
    const fullThumb = makeFakeImage({ width: 2880, height: 1800 }, 2048);
    const shot = await captureScreenRegion(
      { x: 100, y: 100, width: 1000, height: 500 },
      {
        getDisplayMatching: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 2,
        }),
        getAllDisplays: () => [
          {
            id: 1,
            bounds: { x: 0, y: 0, width: 1440, height: 900 },
            scaleFactor: 2,
          },
        ],
        getSources: async () => [
          { id: "screen:1", display_id: "1", thumbnail: fullThumb },
        ],
      },
    );
    expect(fullThumb.crop).toHaveBeenCalledWith({
      x: 200,
      y: 200,
      width: 2000,
      height: 1000,
    });
    expect(shot?.mediaType).toBe("image/png");
    expect(shot?.width).toBe(POINT_CHAT_MAX_SCREENSHOT_EDGE);
    expect(shot?.height).toBe(720);

    // Oversized PNG > 1.5 MiB falls back to JPEG quality 88
    const hugeThumb = makeFakeImage(
      { width: 1440, height: 900 },
      POINT_CHAT_MAX_PNG_BYTES + 128,
    );
    const jpegShot = await captureScreenRegion(
      { x: 10, y: 10, width: 400, height: 300 },
      {
        getDisplayMatching: () => ({
          id: 1,
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          scaleFactor: 1,
        }),
        getAllDisplays: () => [
          {
            id: 1,
            bounds: { x: 0, y: 0, width: 1440, height: 900 },
            scaleFactor: 1,
          },
        ],
        getSources: async () => [
          { id: "screen:1", display_id: "1", thumbnail: hugeThumb },
        ],
      },
    );
    expect(jpegShot?.mediaType).toBe("image/jpeg");
    expect(jpegShot?.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);

    // AppIconCache enforces max 64 LRU entries
    const getFileIcon = vi.fn(async () =>
      makeFakeImage({ width: 64, height: 64 }, 64),
    );
    const iconCache = new AppIconCache({ maxEntries: 3, getFileIcon });
    const a1 = await iconCache.getIconDataUrl("/Applications/A.app");
    const a2 = await iconCache.getIconDataUrl("/Applications/A.app");
    expect(a1).toBe(a2);
    expect(getFileIcon).toHaveBeenCalledTimes(1);
    await iconCache.getIconDataUrl("/Applications/B.app");
    await iconCache.getIconDataUrl("/Applications/C.app");
    await iconCache.getIconDataUrl("/Applications/D.app");
    expect(iconCache.size()).toBe(3);
  });
});

describe("PointChatController lifecycle, privacy, permissions, and desktop wiring", () => {
  const createHarness = (overrides?: {
    platform?: NodeJS.Platform;
    airgap?: boolean;
    agents?: {
      actorId: string;
      displayName: string;
      isAnotherMe: boolean;
      modelLabel: string;
      isLocal: boolean;
      supportsVision: boolean | "unknown";
      blockedByAirgap: boolean;
    }[];
    inspectResult?: Record<string, unknown>;
  }) => {
    const directory = tempDirectory();
    const config = new ConfigStore(path.join(directory, "config.json"), {
      serverUrl: "http://127.0.0.1:4100",
      tenantId: "t_1",
    });
    const bus = new EventBus();
    const language: Module & {
      current: () => "en";
      t: ReturnType<typeof translator>;
    } = {
      name: "Language",
      dependsOn: [],
      start: async () => {},
      stop: async () => {},
      current: () => "en",
      t: translator("en"),
    };
    const quickNoteHide = vi.fn();
    const quickNote: Module & {
      show: () => void;
      toggle: () => void;
      hide: () => void;
      setModuleSuspended: (s: boolean) => void;
    } = {
      name: "QuickNote",
      dependsOn: [],
      start: async () => {},
      stop: async () => {},
      show: vi.fn(),
      toggle: vi.fn(),
      hide: quickNoteHide,
      setModuleSuspended: vi.fn(),
    };
    const mainWindowShow = vi.fn();
    const mainWindowNavigate = vi.fn();
    const windowManager: Module & {
      show: () => void;
      navigate: (p: string) => void;
      hasVoiceWindow: () => boolean;
      closeFloatingVoiceWindow: () => void;
    } = {
      name: "WindowManager",
      dependsOn: [],
      start: async () => {},
      stop: async () => {},
      show: mainWindowShow,
      navigate: mainWindowNavigate,
      hasVoiceWindow: () => false,
      closeFloatingVoiceWindow: () => {},
    };

    const startSideChatTurn = vi.fn(async () => ({
      ok: true,
      sideChatId: "sc_1",
      parentRoomId: "room_am",
      messageId: "msg_1",
    }));
    const promoteSideChat = vi.fn(async () => ({ ok: true }));
    const watchSideChat = vi.fn(async () => undefined);
    const service = {
      invalidateCache: vi.fn(),
      resolveAgents: vi.fn(async () => ({
        connected: true,
        signedIn: true,
        airgapEnabled: Boolean(overrides?.airgap),
        anotherMeActorId: "actor_am",
        anotherMeRoomId: "room_am",
        agents: overrides?.agents ?? [
          {
            actorId: "actor_am",
            displayName: "Another Me",
            isAnotherMe: true,
            modelLabel: "Qwen 2.5 VL",
            isLocal: true,
            supportsVision: true,
            blockedByAirgap: false,
          },
          {
            actorId: "actor_text",
            displayName: "Local Text",
            isAnotherMe: false,
            modelLabel: "Qwen 3 8B",
            isLocal: true,
            supportsVision: false,
            blockedByAirgap: false,
          },
          {
            actorId: "actor_cloud",
            displayName: "Cloud Pro",
            isAnotherMe: false,
            modelLabel: "Claude Sonnet",
            isLocal: false,
            supportsVision: "unknown" as const,
            blockedByAirgap: Boolean(overrides?.airgap),
          },
        ],
      })),
      startSideChatTurn,
      sendFollowUpTurn: vi.fn(async () => ({ ok: true, messageId: "msg_2" })),
      cancelRun: vi.fn(async () => true),
      promoteSideChat,
      transcribeWav: vi.fn(async () => ({
        ok: true as const,
        transcript: "hello",
      })),
      watchSideChat,
    };

    const mockIsolatedPng = () => {
      const bytes = makeFakeImage({ width: 240, height: 60 }, 512).toPNG();
      return {
        bytes,
        byteLength: bytes.byteLength,
        mediaType: "image/png" as const,
        filename: "point-chat-capture.png",
        dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
        width: 240,
        height: 60,
      };
    };

    const nativeBridge = {
      isAvailable: () => true,
      beginSession: vi.fn(async () => undefined),
      endSession: vi.fn(async () => undefined),
      captureWindow: vi.fn(async () => mockIsolatedPng()),
      captureApprovedRegion: vi.fn(async () => mockIsolatedPng()),
      hitTest: vi.fn(async () => ({
        found: true,
        mode: "element" as const,
        token: "tok_1",
        windowId: 8801,
        pid: 4242,
        bounds: { x: 300, y: 200, width: 240, height: 60 },
        windowBounds: { x: 200, y: 120, width: 900, height: 600 },
        matchQuality: "exact" as const,
        appName: "VS Code",
        appPath: "/Applications/Visual Studio Code.app",
        label: "Error Banner",
        isSecure: false,
        scopeDepth: 0,
        maxScopeDepth: 3,
      })),
      adjustScope: vi.fn(async () => ({
        found: true,
        mode: "element" as const,
        token: "tok_2",
        bounds: { x: 260, y: 180, width: 320, height: 140 },
        appName: "VS Code",
        label: "Editor Pane",
        isSecure: false,
        scopeDepth: 1,
        maxScopeDepth: 3,
      })),
      inspect: vi.fn(async () => ({
        found: true,
        mode: "element" as const,
        token: "tok_1",
        windowId: 8801,
        pid: 4242,
        bounds: { x: 300, y: 200, width: 240, height: 60 },
        appName: "VS Code",
        label: "Error Banner",
        text: "TypeError: undefined is not a function",
        surrounding: "Build output panel",
        isSecure: false,
        scopeDepth: 0,
        maxScopeDepth: 3,
        ...overrides?.inspectResult,
      })),
      windowAt: vi.fn(async () => ({
        found: true,
        mode: "window" as const,
        bounds: { x: 0, y: 0, width: 1200, height: 800 },
        appName: "Safari",
        label: "Safari Window",
        isSecure: false,
        scopeDepth: 0,
        maxScopeDepth: 0,
      })),
      listVisibleWindows: vi.fn(async () => ({
        complete: true,
        windows: [
          {
            windowId: 8801,
            pid: 4242,
            appName: "Safari",
            bundleId: "com.apple.Safari",
            bounds: { x: 0, y: 0, width: 1440, height: 900 },
            isSecure: false,
          },
        ],
      })),
      dispose: vi.fn(),
    };

    const cropThumb = makeFakeImage({ width: 1440, height: 900 }, 512);
    const getSources = vi.fn(async () => [
      { id: "screen:1", display_id: "1", thumbnail: cropThumb },
    ]);

    const permissions = {
      permissions: {
        status: vi.fn(() => [
          {
            id: "screen_recording" as const,
            state: "granted" as const,
            relaunch_required: false,
          },
          {
            id: "accessibility" as const,
            state: "granted" as const,
            relaunch_required: false,
          },
          {
            id: "microphone" as const,
            state: "granted" as const,
            relaunch_required: false,
          },
        ]),
        prompt: vi.fn(async () => [
          {
            id: "microphone" as const,
            state: "granted" as const,
            relaunch_required: false,
          },
        ]),
        openSettings: vi.fn(async () => []),
      },
      openExternal: vi.fn(async () => undefined),
      relaunch: vi.fn(),
    };

    const getFileIcon = vi.fn(async (_path: string) =>
      makeFakeImage({ width: 32, height: 32 }, 64),
    );
    const controller = new PointChatController({
      overlayPreload: "/tmp/point-chat-overlay.cjs",
      cardPreload: "/tmp/point-chat-card.cjs",
      sessionCookie: async () => "teamhub_session=tok",
      platform: overrides?.platform ?? "darwin",
      permissions,
      nativeBridge,
      service: service as never,
      isAirgapEnabled: () => Boolean(overrides?.airgap),
      captureHideDelayMs: 0,
      screenCropDeps: {
        getDisplayMatching: () => mockState.getDisplays()[0]!,
        getAllDisplays: () => mockState.getDisplays(),
        getSources,
      },
      iconCache: new AppIconCache({ getFileIcon }),
    });

    const shortcuts = new GlobalShortcutModule();
    const coreModules = new CoreModulesController();
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => {},
          stop: async () => {},
        },
        language,
        quickNote,
        windowManager,
        controller,
        shortcuts,
        coreModules,
      ],
      { config, log, bus },
    );

    return {
      host,
      directory,
      permissions,
      config,
      bus,
      controller,
      shortcuts,
      coreModules,
      service,
      nativeBridge,
      getSources,
      getFileIcon,
      mockIsolatedPng,
      quickNoteHide,
      mainWindowShow,
      mainWindowNavigate,
      startSideChatTurn,
      promoteSideChat,
    };
  };

  const crop = { x: 103, y: 119, width: 301, height: 187 };
  const selectRegion = async (includeScreenshot = true) => {
    const h = createHarness();
    const snapshot = await h.nativeBridge.listVisibleWindows();
    Object.assign(snapshot.windows[0]!, {
      appPath: "/Applications/Safari.app",
    });
    h.nativeBridge.listVisibleWindows.mockResolvedValueOnce(snapshot);
    await h.host.start();
    if (!includeScreenshot)
      h.controller.updateSettings({ includeScreenshot: false });
    await h.controller.startSession();
    const sender = mockState.createdWindows[0]!.webContents;
    expect(
      await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
        { sender, senderFrame: sender.mainFrame },
        { bounds: crop },
      ),
    ).toEqual({ ok: true });
    const card = mockState.createdWindows[2]!;
    const invoke = (channel: string, payload?: unknown) =>
      mockState.ipcHandlers.get(channel)!(
        {
          sender: card.webContents,
          senderFrame: card.webContents.mainFrame,
        },
        payload,
      );
    const recapture = () => invoke(POINT_CHAT_IPC.cardRecaptureRegion);
    const state = () => h.controller.getCardState();
    return { ...h, card, invoke, recapture, state };
  };

  const startRegion = async () => {
    const h = await selectRegion();
    const { state } = h;
    const before: Awaited<ReturnType<typeof h.nativeBridge.captureWindow>> =
      await h.nativeBridge.captureWindow.mock.results[0]!.value;
    const bytes = Buffer.alloc(512, 0x42);
    const after = {
      ...before,
      bytes,
      dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
    };
    h.nativeBridge.captureWindow.mockResolvedValueOnce(after);
    expect(state().capture?.screenshotDataUrl).toEqual(before.dataUrl);
    expect(state().regionPreview).toMatchObject({ busy: false });
    return { ...h, before, after };
  };

  it("compares the same exact crop, only attaches After on submit and wipes both buffers on close", async () => {
    const h = await startRegion();
    expect(() =>
      mockState.ipcHandlers.get(POINT_CHAT_IPC.cardRecaptureRegion)!({
        sender: mockState.createdWindows[0]!.webContents,
      }),
    ).toThrow("Not allowed");
    expect(h.nativeBridge.captureWindow).toHaveBeenCalledTimes(1);
    const icon = h.state().capture?.appIconDataUrl;
    expect(icon).toBeTruthy();
    await h.recapture();
    expect(h.state().capture?.appIconDataUrl).toBe(icon);
    expect(h.nativeBridge.captureWindow).toHaveBeenCalledTimes(2);
    for (const n of [1, 2])
      expect(h.nativeBridge.captureWindow).toHaveBeenNthCalledWith(
        n,
        expect.objectContaining({ cropBounds: crop }),
      );
    expect(h.before.dataUrl).not.toEqual(h.after.dataUrl);
    expect(h.state().regionPreview?.beforeDataUrl).toEqual(h.before.dataUrl);
    expect(h.state().capture?.screenshotDataUrl).toEqual(h.after.dataUrl);
    expect(h.getSources).not.toHaveBeenCalled();
    expect(h.startSideChatTurn).not.toHaveBeenCalled();
    expect(readdirSync(h.directory)).toEqual([]);
    expect(
      await h.invoke(POINT_CHAT_IPC.cardSubmit, { prompt: "Review" }),
    ).toEqual({ ok: true });
    expect(h.startSideChatTurn).toHaveBeenCalledWith(
      expect.objectContaining({
        attachment: expect.objectContaining({ bytes: h.after.bytes }),
      }),
    );
    expect(h.before.bytes.every((b) => b === 0)).toBe(true);
    expect(h.after.bytes[0]).toBe(0x42);
    expect(h.state().regionPreview?.beforeDataUrl).toBeUndefined();
    expect(h.state().pendingTurnCapture).toBe(false);
    await h.invoke(POINT_CHAT_IPC.cardSelectAgent, "actor_cloud");
    expect(h.state().regionPreview?.beforeDataUrl).toBeUndefined();
    await h.invoke(POINT_CHAT_IPC.cardDiscardRecapture);
    expect(h.state().capture?.screenshotDataUrl).toBe(h.after.dataUrl);
    h.card.destroy();
    expect(h.state()).toMatchObject({ capture: null, regionPreview: null });
    for (const shot of [h.before, h.after])
      expect(shot.bytes.equals(Buffer.alloc(512))).toBe(true);
    await h.host.stop("quit");
  });

  it("uses the last sent frame as the comparison baseline on each follow-up", async () => {
    const h = await startRegion();
    await h.recapture();
    expect(
      await h.invoke(POINT_CHAT_IPC.cardSubmit, { prompt: "First" }),
    ).toEqual({ ok: true });
    expect(h.state().stage).toBe("chat");
    await h.recapture();
    expect(h.state().regionPreview?.beforeDataUrl).toBe(h.after.dataUrl);
    expect(h.state().capture?.screenshotDataUrl).not.toBe(h.after.dataUrl);
    await h.invoke(POINT_CHAT_IPC.cardDiscardRecapture);
    expect(h.state().capture?.screenshotDataUrl).toBe(h.after.dataUrl);
    expect(h.state().pendingTurnCapture).toBe(false);
    await h.recapture();
    expect(
      await h.invoke(POINT_CHAT_IPC.cardSubmit, { prompt: "Second" }),
    ).toEqual({ ok: true });
    expect(h.service.sendFollowUpTurn).toHaveBeenCalledOnce();
    expect(h.state().regionPreview?.beforeDataUrl).toBeUndefined();
    expect(h.after.bytes.every((b) => b === 0)).toBe(true);
    await h.host.stop("quit");
  });

  it("refreshes a changed app icon, keeps it when unavailable and restores the original on discard", async () => {
    const h = await startRegion();
    const original = h.state().capture?.appIconDataUrl;
    const snapshot = await h.nativeBridge.listVisibleWindows();
    const appPath = "/Applications/Editor.app";
    Object.assign(snapshot.windows[0]!, { appName: "Editor", appPath });
    h.nativeBridge.listVisibleWindows.mockResolvedValueOnce(snapshot);
    const image = makeFakeImage({ width: 32, height: 32 }, 96);
    h.getFileIcon.mockResolvedValueOnce(image);
    await h.recapture();
    const updated = h.state().capture?.appIconDataUrl;
    expect(h.getFileIcon).toHaveBeenLastCalledWith(appPath, { size: "normal" });
    expect(updated).toBe(
      "data:image/png;base64," + image.toPNG().toString("base64"),
    );
    expect(updated).not.toEqual(original);
    h.nativeBridge.listVisibleWindows.mockResolvedValueOnce(snapshot);
    await h.recapture();
    expect(h.getFileIcon).toHaveBeenCalledTimes(2);
    expect(h.state().capture?.appIconDataUrl).toBe(updated);
    Object.assign(snapshot.windows[0]!, {
      appPath: "/Applications/Unavailable.app",
    });
    h.nativeBridge.listVisibleWindows.mockResolvedValueOnce(snapshot);
    h.getFileIcon.mockRejectedValueOnce(new Error("unavailable"));
    await h.recapture();
    expect(h.state().capture?.appIconDataUrl).toBe(updated);
    await h.invoke(POINT_CHAT_IPC.cardDiscardRecapture);
    expect(h.state().capture?.appIconDataUrl).toBe(original);
    await h.host.stop("quit");
  });

  it.each(["block_all", "no_screenshot"] as const)(
    "wipes the first on-demand shot if returned identities trigger %s",
    async (exclusionPolicy) => {
      const h = await selectRegion(false);
      const shot = h.mockIsolatedPng();
      expect(shot.bytes.some((value) => value !== 0)).toBe(true);
      const helper = vi
        .spyOn(
          await import("./controller-helpers.js"),
          "captureScreenshotOnDemandForCard",
        )
        .mockResolvedValueOnce({
          kind: "captured",
          shot,
          capturedIdentities: [
            { appName: "Private", isSecure: false, exclusionPolicy },
          ],
        });
      try {
        await h.invoke(POINT_CHAT_IPC.cardToggleOption, {
          includeScreenshot: true,
        });
        expect(helper).toHaveBeenCalledOnce();
        expect(h.state().capture?.privacyExclusionPolicy).toBe(exclusionPolicy);
        expect(h.state().capture?.screenshotDataUrl).toBeUndefined();
        expect(h.state().regionPreview).toBeNull();
        expect(shot.bytes.every((value) => value === 0)).toBe(true);
      } finally {
        helper.mockRestore();
        await h.host.stop("quit");
      }
    },
  );

  it("retries a denied first on-demand region screenshot after permission returns", async () => {
    const h = await selectRegion(false);
    const status = h.permissions.permissions.status;
    const granted = status();
    status.mockReturnValue([]);
    await h.invoke(POINT_CHAT_IPC.cardToggleOption, {
      includeScreenshot: true,
    });
    expect(h.state().regionPreview?.error).toBe("permissionDenied");
    expect(h.state().capture?.screenshotUnavailableReason).toBe(
      "permission_denied",
    );
    expect(h.nativeBridge.captureWindow).not.toHaveBeenCalled();
    status.mockReturnValue(granted);
    await h.recapture();
    expect(h.nativeBridge.captureWindow).toHaveBeenCalledOnce();
    expect(h.state().capture?.screenshotDataUrl).toBeTruthy();
    expect(h.state().capture?.screenshotUnavailableReason).toBeUndefined();
    expect(h.state().regionPreview).toEqual({ busy: false });
    await h.host.stop("quit");
  });

  it("retries a first image after a corrupt privacy list is repaired", async () => {
    const h = await selectRegion(false);
    const guard = vi
      .spyOn(h.config, "pointChatPrivacyExclusionsCorrupted")
      .mockReturnValue(true);
    await h.invoke(POINT_CHAT_IPC.cardToggleOption, {
      includeScreenshot: true,
    });
    expect(h.state().regionPreview?.error).toBe("privacyBlocked");
    expect(h.nativeBridge.captureWindow).not.toHaveBeenCalled();
    guard.mockRestore();
    await h.recapture();
    expect(h.nativeBridge.captureWindow).toHaveBeenCalledOnce();
    expect(h.state().regionPreview?.error).toBeUndefined();
    expect(h.state().capture?.screenshotDataUrl).toBeTruthy();
    await h.host.stop("quit");
  });

  it("keeps the original available for discard if sending the update fails", async () => {
    const h = await startRegion();
    await h.recapture();
    h.startSideChatTurn.mockRejectedValueOnce(new Error("offline"));
    expect(
      await h.invoke(POINT_CHAT_IPC.cardSubmit, { prompt: "Try" }),
    ).toMatchObject({ ok: false });
    expect(h.state().regionPreview?.beforeDataUrl).toBe(h.before.dataUrl);
    expect(h.before.bytes[0]).toBe(0x41);
    await h.invoke(POINT_CHAT_IPC.cardDiscardRecapture);
    expect(h.state().capture?.screenshotDataUrl).toBe(h.before.dataUrl);
    await h.host.stop("quit");
  });

  it("scrubs both frames when a new exclusion only matches the original window", async () => {
    const h = await startRegion();
    const snapshot = await h.nativeBridge.listVisibleWindows();
    Object.assign(snapshot.windows[0]!, {
      appName: "Editor",
      bundleId: "org.example.Editor",
      windowId: 99,
      pid: 123,
    });
    h.nativeBridge.listVisibleWindows.mockResolvedValueOnce(snapshot);
    await h.recapture();
    expect(h.state().capture?.appName).toBe("Editor");
    expect(h.state().regionPreview?.beforeDataUrl).toBeTruthy();
    h.controller.updateSettings({
      privacyExclusions: [
        { id: "original", pattern: "Safari", policy: "no_screenshot" },
      ],
    });
    expect(h.state().regionPreview).toBeNull();
    for (const shot of [h.before, h.after])
      expect(shot.bytes.every((b) => b === 0)).toBe(true);
    await h.host.stop("quit");
  });

  it.each(["composer", "chat"])(
    "silently drops a recapture if the agent switches to text in %s",
    async (stage) => {
      const h = await startRegion();
      if (stage === "chat")
        await h.invoke(POINT_CHAT_IPC.cardSubmit, { prompt: "First" });
      let finish!: (shot: typeof h.after) => void;
      const pending = new Promise<typeof h.after>((resolve) => {
        finish = resolve;
      });
      h.nativeBridge.captureWindow.mockReset().mockReturnValueOnce(pending);
      const capture = h.recapture();
      await vi.waitFor(() =>
        expect(h.nativeBridge.captureWindow).toHaveBeenCalledOnce(),
      );
      await h.invoke(POINT_CHAT_IPC.cardSelectAgent, "actor_text");
      finish(h.after);
      await capture;
      expect(h.after.bytes.every((b) => b === 0)).toBe(true);
      await h.invoke(POINT_CHAT_IPC.cardSelectAgent, "actor_am");
      await h.invoke(POINT_CHAT_IPC.cardToggleOption, {
        includeScreenshot: true,
      });
      expect(h.state().regionPreview).toEqual({ busy: false });
      expect(h.state().capture?.screenshotDataUrl).toBe(h.before.dataUrl);
      await h.host.stop("quit");
    },
  );

  it.each(["display-metrics-changed", "display-removed"])(
    "requires re-selection immediately on %s",
    async (event) => {
      const h = await startRegion();
      const [first, second] = mockState.getDisplays();
      if (event === "display-removed") mockState.setDisplays([second!]);
      else first!.scaleFactor = 1;
      mockState.screenEvents.emit(event, {}, first);
      expect(h.state().regionPreview?.error).toBe("displayChanged");
      expect(h.nativeBridge.captureWindow).toHaveBeenCalledOnce();
      await h.host.stop("quit");
    },
  );

  it("discards only the update and cancels without saving or sending anything", async () => {
    const h = await startRegion();
    await h.recapture();
    await h.invoke(POINT_CHAT_IPC.cardDiscardRecapture);
    expect(h.state().regionPreview?.beforeDataUrl).toBeUndefined();
    expect(h.state().capture?.screenshotDataUrl).toEqual(h.before.dataUrl);
    expect(h.after.bytes.equals(Buffer.alloc(512))).toBe(true);
    h.controller.cancelSession();
    expect(h.state()).toMatchObject({ capture: null, regionPreview: null });
    expect(h.before.bytes.equals(Buffer.alloc(512))).toBe(true);
    expect(h.startSideChatTurn).not.toHaveBeenCalled();
    expect(readdirSync(h.directory)).toEqual([]);
    await h.host.stop("quit");
  });

  it.each(["scale", "bounds", "disconnect", "mid-probe"])(
    "requires re-selection after %s without any wrong crop",
    async (change) => {
      const h = await startRegion();
      const [display, second] = mockState.getDisplays();
      if (change === "disconnect") mockState.setDisplays([second!]);
      else if (change === "bounds") display!.bounds.x -= 10;
      else if (change === "scale") display!.scaleFactor = 1;
      else {
        const snapshot = await h.nativeBridge.listVisibleWindows();
        h.nativeBridge.listVisibleWindows.mockImplementationOnce(async () => {
          display!.scaleFactor = 1;
          return snapshot;
        });
      }
      await h.recapture();
      expect(h.state().regionPreview?.error).toBe("displayChanged");
      expect(h.state().capture?.screenshotDataUrl).toEqual(h.before.dataUrl);
      expect(h.nativeBridge.captureWindow).toHaveBeenCalledTimes(1);
      expect(h.nativeBridge.captureApprovedRegion).not.toHaveBeenCalled();
      await h.host.stop("quit");
    },
  );

  it.each(["permission", "secure", "block_all", "no_screenshot", "incomplete"])(
    "rechecks %s before any second native capture",
    async (reason) => {
      const h = await startRegion();
      const snapshot = await h.nativeBridge.listVisibleWindows();
      if (reason === "permission")
        h.permissions.permissions.status.mockReturnValue([]);
      else if (reason === "incomplete") snapshot.complete = false;
      else if (reason === "secure") snapshot.windows[0]!.isSecure = true;
      else if (reason === "block_all" || reason === "no_screenshot") {
        h.controller.updateSettings({
          privacyExclusions: [
            { id: "vault", pattern: "PrivateVault", policy: reason },
          ],
        });
        snapshot.windows.push({
          ...snapshot.windows[0]!,
          windowId: 123,
          appName: "PrivateVault",
          bounds: { x: 99, y: 110, width: 12, height: 12 },
        });
      }
      h.nativeBridge.listVisibleWindows.mockResolvedValueOnce(snapshot);
      await h.recapture();
      expect(h.state().regionPreview?.error).toBe(
        reason === "permission"
          ? "permissionDenied"
          : reason === "incomplete"
            ? "captureFailed"
            : "privacyBlocked",
      );
      expect(h.nativeBridge.captureWindow).toHaveBeenCalledTimes(1);
      expect(h.nativeBridge.captureApprovedRegion).not.toHaveBeenCalled();
      expect(h.state().capture?.screenshotDataUrl).toEqual(h.before.dataUrl);
      await h.host.stop("quit");
    },
  );

  it("scrubs the pair on a privacy change and on switching regions", async () => {
    const h = await startRegion();
    await h.recapture();
    await h.invoke(POINT_CHAT_IPC.cardRepoint);
    const sender = mockState.createdWindows[3]!.webContents;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitRegion)!(
      { sender, senderFrame: sender.mainFrame },
      { bounds: { ...crop, x: crop.x + 30 } },
    );
    for (const shot of [h.before, h.after])
      expect(shot.bytes.equals(Buffer.alloc(512))).toBe(true);
    expect(h.state().regionPreview?.beforeDataUrl).toBeUndefined();
    await h.recapture();
    expect(h.state().regionPreview?.beforeDataUrl).toBeTruthy();
    h.controller.updateSettings({
      privacyExclusions: [
        { id: "browser", pattern: "Safari", policy: "no_screenshot" },
      ],
    });
    expect(h.state().regionPreview).toBeNull();
    expect(h.state().capture?.screenshotDataUrl).toBeUndefined();
    await h.host.stop("quit");
  });

  it("drops a late frame after cancel and ignores overlapping requests", async () => {
    const h = await startRegion();
    let finish!: (shot: typeof h.after) => void;
    const gate = new Promise<typeof h.after>((resolve) => {
      finish = resolve;
    });
    h.nativeBridge.captureWindow.mockReset().mockReturnValueOnce(gate);
    const attempt = h.recapture();
    await vi.waitFor(() =>
      expect(h.nativeBridge.captureWindow).toHaveBeenCalledTimes(1),
    );
    await h.recapture();
    expect(h.nativeBridge.captureWindow).toHaveBeenCalledTimes(1);
    h.controller.cancelSession();
    finish(h.after);
    await attempt;
    expect(h.after.bytes.equals(Buffer.alloc(512))).toBe(true);
    expect(h.state()).toMatchObject({ capture: null, regionPreview: null });
    await h.host.stop("quit");
  });

  it("handles dual-window overlay->locked handoff, 1-frame hide during capture, Quick Panel hide, morph on submit, and cleanup on card close", async () => {
    const h = createHarness();
    // Simulate a visible Quick Panel window before entering Point & Chat.
    const quickPanelWin = new mockState.FakeWindow({});
    quickPanelWin.webContents.url = QUICK_NOTE_URL;
    quickPanelWin.visible = true;
    mockState.createdWindows.length = 0;
    mockState.externalWindows.push(quickPanelWin);

    await h.host.start();
    // Shortcut is registered automatically alongside Quick Panel.
    expect(mockState.registerShortcut).toHaveBeenCalledWith(
      POINT_CHAT_DEFAULT_SHORTCUT,
      expect.any(Function),
    );
    expect(h.controller.getSettings().shortcutRegistered).toBe(true);

    const started = await h.controller.startSession();
    expect(started).toEqual({ ok: true });
    expect(h.quickNoteHide).toHaveBeenCalledTimes(1);
    expect(quickPanelWin.hide).toHaveBeenCalledTimes(1);
    // Main window is NEVER shown when entering Point & Chat.
    expect(h.mainWindowShow).not.toHaveBeenCalled();

    // Two overlays created (one per display, macOS type: "panel", never fullscreen).
    expect(mockState.createdWindows).toHaveLength(2);
    const [overlay1, overlay2] = mockState.createdWindows;
    expect(overlay1!.options.type).toBe("panel");
    expect(overlay1!.options.fullscreen).toBeUndefined();
    expect(overlay1!.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });

    // Reject spoofed overlay IPC sender from foreign URL.
    const commitHandler = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayCommitElement,
    )!;
    expect(() =>
      commitHandler(
        {
          sender: overlay1!.webContents,
          senderFrame: { url: "https://evil.example/" },
        },
        {
          x: 320,
          y: 220,
          bounds: { x: 300, y: 200, width: 240, height: 60 },
          mode: "element",
        },
      ),
    ).toThrow("Not allowed");

    // Verify target overlay is hidden during isolated native window capture!
    let overlayVisibleDuringCapture: boolean | undefined;
    h.nativeBridge.captureWindow.mockImplementationOnce(async () => {
      overlayVisibleDuringCapture = overlay1!.visible;
      const bytes = makeFakeImage({ width: 240, height: 60 }, 512).toPNG();
      return {
        bytes,
        byteLength: bytes.byteLength,
        mediaType: "image/png" as const,
        filename: "point-chat-capture.png",
        dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
        width: 240,
        height: 60,
      };
    });

    const commitRes = await commitHandler(
      {
        sender: overlay1!.webContents,
        senderFrame: overlay1!.webContents.mainFrame,
      },
      {
        token: "tok_1",
        x: 320,
        y: 220,
        bounds: { x: 300, y: 200, width: 240, height: 60 },
        mode: "element",
      },
    );
    expect(commitRes).toEqual({ ok: true });
    expect(overlayVisibleDuringCapture).toBe(false);
    // Non-target display overlay destroyed immediately; target overlay locked & click-through.
    expect(overlay2!.destroyed).toBe(true);
    expect(overlay1!.destroyed).toBe(false);
    expect(overlay1!.ignoreMouseEvents).toBe(true);
    const lastOverlayPush = overlay1!.webContents.sent.at(-1)
      ?.payload as PointChatOverlayState;
    expect(lastOverlayPush.stage).toBe("locked");
    expect(lastOverlayPush.lockedBounds).toEqual({
      x: 300,
      y: 200,
      width: 240,
      height: 60,
    });

    // Card window created as macOS panel, main window still untouched!
    expect(mockState.createdWindows).toHaveLength(3);
    const cardWin = mockState.createdWindows[2]!;
    expect(cardWin.options.type).toBe("panel");
    expect(h.mainWindowShow).not.toHaveBeenCalled();

    // Strict media permission check on linger-point-chat session (P1-6):
    // Unarmed requests MUST fail closed; arming via cardArmDictation allows audio-only on exact /chat.
    const permRequest = mockState.getPermissionRequestHandler()!;
    const permCheck = mockState.getPermissionCheckHandler()!;
    const unarmedCb = vi.fn();
    permRequest(cardWin.webContents, "media", unarmedCb, {
      requestingUrl: "app://point-chat/chat",
      mediaTypes: ["audio"],
    });
    expect(unarmedCb).toHaveBeenCalledWith(false);
    expect(
      permCheck(cardWin.webContents, "media", "app://point-chat", {
        mediaType: "audio",
        requestingUrl: "app://point-chat/chat",
      }),
    ).toBe(false);

    const armHandler = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardArmDictation,
    )!;
    expect(
      armHandler({
        sender: cardWin.webContents,
        senderFrame: cardWin.webContents.mainFrame,
      }),
    ).toBe(true);

    const cardAudioCb = vi.fn();
    permRequest(cardWin.webContents, "media", cardAudioCb, {
      requestingUrl: "app://point-chat/chat",
      mediaTypes: ["audio"],
    });
    expect(cardAudioCb).toHaveBeenCalledWith(true);

    const emptyMediaCb = vi.fn();
    permRequest(cardWin.webContents, "media", emptyMediaCb, {
      requestingUrl: "app://point-chat/chat",
      mediaTypes: [],
    });
    expect(emptyMediaCb).toHaveBeenCalledWith(false);

    const evilPathCb = vi.fn();
    permRequest(cardWin.webContents, "media", evilPathCb, {
      requestingUrl: "app://point-chat/chat-evil",
      mediaTypes: ["audio"],
    });
    expect(evilPathCb).toHaveBeenCalledWith(false);

    expect(
      permCheck(cardWin.webContents, "media", "app://point-chat", {
        requestingUrl: "app://point-chat/chat",
      }),
    ).toBe(false);

    const cardVideoCb = vi.fn();
    permRequest(cardWin.webContents, "media", cardVideoCb, {
      requestingUrl: "app://point-chat/chat",
      mediaTypes: ["video"],
    });
    expect(cardVideoCb).toHaveBeenCalledWith(false);

    const overlayAudioCb = vi.fn();
    permRequest(overlay1!.webContents, "media", overlayAudioCb, {
      requestingUrl: "app://point-chat/overlay",
      mediaTypes: ["audio"],
    });
    expect(overlayAudioCb).toHaveBeenCalledWith(false);

    // Submit Turn 1 -> morphs Card from compact to expanded keeping top edge fixed!
    const compactTop = cardWin.getBounds().y;
    const submitHandler = mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!;
    const submitRes = await submitHandler(
      {
        sender: cardWin.webContents,
        senderFrame: cardWin.webContents.mainFrame,
      },
      { prompt: "What caused this error?" },
    );
    expect(submitRes).toEqual({ ok: true });
    expect(h.startSideChatTurn).toHaveBeenCalledTimes(1);
    expect(cardWin.getBounds().y).toBe(compactTop);
    expect(cardWin.getBounds().width).toBe(448);

    // Open in main promotes Side Chat, navigates main window, and tears down overlays + card!
    const openInMainHandler = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardOpenInMain,
    )!;
    expect(
      await openInMainHandler({
        sender: cardWin.webContents,
        senderFrame: cardWin.webContents.mainFrame,
      }),
    ).toEqual({ ok: true });
    expect(h.promoteSideChat).toHaveBeenCalledWith({
      parentRoomId: "room_am",
      sideChatId: "sc_1",
    });
    expect(h.mainWindowShow).toHaveBeenCalledTimes(1);
    expect(h.mainWindowNavigate).toHaveBeenCalledWith("/t/t_1/rooms/sc_1/chat");
    expect(overlay1!.destroyed).toBe(true);
    expect(cardWin.destroyed).toBe(true);

    await h.host.stop("quit");
  });

  it("suppresses screenshots for secure fields and text-only local models, blocks cloud in Air-Gap, and suspends with quick-capture core module", async () => {
    const h = createHarness({
      airgap: true,
      inspectResult: {
        isSecure: true,
        role: "AXSecureTextField",
        text: "my-password",
      },
    });
    await h.host.start();
    await h.controller.startSession();
    const overlay1 = mockState.createdWindows[0]!;
    const commitHandler = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayCommitElement,
    )!;
    await commitHandler(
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
    const stateAfterSecure = h.controller.getCardState();
    expect(stateAfterSecure.capture?.isSecure).toBe(true);
    expect(stateAfterSecure.capture?.text).toBe("");
    expect(stateAfterSecure.capture?.screenshotUnavailableReason).toBe(
      "secure_field",
    );
    expect(h.getSources).not.toHaveBeenCalled();

    // Switching to text-only local model forces includeScreenshot = false & text_only_model
    const selectAgent = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSelectAgent,
    )!;
    await selectAgent(
      {
        sender: cardWin.webContents,
        senderFrame: cardWin.webContents.mainFrame,
      },
      "actor_text",
    );
    const textOnlyState: PointChatCardState = h.controller.getCardState();
    expect(textOnlyState.includeScreenshot).toBe(false);
    expect(textOnlyState.capture?.screenshotUnavailableReason).toBe(
      "text_only_model",
    );

    // Switching to cloud agent under Air-Gap blocks submit with 0 service submit calls
    await selectAgent(
      {
        sender: cardWin.webContents,
        senderFrame: cardWin.webContents.mainFrame,
      },
      "actor_cloud",
    );
    const submitHandler = mockState.ipcHandlers.get(POINT_CHAT_IPC.cardSubmit)!;
    const blocked = await submitHandler(
      {
        sender: cardWin.webContents,
        senderFrame: cardWin.webContents.mainFrame,
      },
      { prompt: "Send to cloud" },
    );
    expect((blocked as { ok: boolean }).ok).toBe(false);
    expect(h.startSideChatTurn).not.toHaveBeenCalled();

    // Disabling Core Module "quick-capture" closes Point & Chat and blocks startSession
    await h.coreModules.setEnabled("quick-capture", false);
    expect(cardWin.destroyed).toBe(true);
    expect(overlay1.destroyed).toBe(true);
    expect(await h.controller.startSession()).toMatchObject({ ok: false });

    await h.host.stop("quit");
  });

  it("includes Point & Chat in Tray Group 2 beside Quick Panel and hides when quick-capture is disabled", () => {
    const t = translator("en");
    const enabledItems = trayMenu(
      {
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: true,
        quickPanelAccelerator: "CommandOrControl+Alt+Space",
        pointChatEnabled: true,
        pointChatAccelerator: POINT_CHAT_DEFAULT_SHORTCUT,
      },
      t,
    );
    const quickPanelIdx = enabledItems.findIndex(
      (i) => i.kind === "action" && i.action === "quick-panel",
    );
    const pointChatItem = enabledItems[quickPanelIdx + 1];
    expect(pointChatItem).toMatchObject({
      kind: "action",
      action: "point-chat",
      icon: "point-chat",
      label: "Point & Chat",
      accelerator: POINT_CHAT_DEFAULT_SHORTCUT,
    });

    const disabledItems = trayMenu(
      {
        status: { tone: "online", label: "Online · Idle", running: 0 },
        preventSleep: false,
        enrolled: true,
        pointChatEnabled: true,
        pointChatAccelerator: POINT_CHAT_DEFAULT_SHORTCUT,
        disabledCoreModules: ["quick-capture"],
      },
      t,
    );
    expect(
      disabledItems.some(
        (i) => i.kind === "action" && i.action === "point-chat",
      ),
    ).toBe(false);
  });

  it("supports manual marquee region capture, closing card destroys overlays, and settings update re-registers shortcut", async () => {
    const h = createHarness();
    await h.host.start();
    await h.controller.startSession();
    const overlay1 = mockState.createdWindows[0]!;

    const regionHandler = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayCommitRegion,
    )!;
    const res = await regionHandler(
      {
        sender: overlay1.webContents,
        senderFrame: overlay1.webContents.mainFrame,
      },
      { bounds: { x: 100, y: 120, width: 300, height: 180 } },
    );
    expect(res).toEqual({ ok: true });
    const cardState = h.controller.getCardState();
    expect(cardState.capture?.mode).toBe("region");
    expect(cardState.capture?.screenshotDataUrl).toMatch(
      /^data:image\/png;base64,/,
    );

    // Updating shortcut persists & re-registers accelerator cleanly
    const updated = h.controller.updateSettings({
      shortcut: "CommandOrControl+Alt+P",
      includeScreenshot: false,
    });
    expect(updated.settings.shortcut).toBe("CommandOrControl+Alt+P");
    expect(updated.settings.includeScreenshot).toBe(false);
    expect(mockState.registerShortcut).toHaveBeenCalledWith(
      "CommandOrControl+Alt+P",
      expect.any(Function),
    );

    // Closing card destroys locked overlay immediately
    const closeListeners = mockState.ipcListeners.get(
      POINT_CHAT_IPC.cardClose,
    )!;
    const cardWin = mockState.createdWindows[2]!;
    for (const fn of closeListeners) {
      fn({
        sender: cardWin.webContents,
        senderFrame: cardWin.webContents.mainFrame,
      });
    }
    expect(cardWin.destroyed).toBe(true);
    expect(overlay1.destroyed).toBe(true);
    expect(h.controller.isWindowAlive()).toBe(false);

    await h.host.stop("quit");
  });

  it("probes initial cursor position on start/repoint, surfaces matchQuality, manages session ops, and prefers native macOS window capture", async () => {
    const h = createHarness({
      inspectResult: {
        windowId: 8801,
        pid: 4242,
        matchQuality: "exact",
      },
    });
    const nativePng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    h.nativeBridge.captureWindow.mockResolvedValueOnce({
      bytes: nativePng,
      byteLength: nativePng.byteLength,
      mediaType: "image/png",
      filename: "point-chat-capture.png",
      dataUrl: `data:image/png;base64,${nativePng.toString("base64")}`,
      width: 480,
      height: 120,
    } as never);

    await h.host.start();
    await h.controller.startSession();
    expect(h.nativeBridge.beginSession).toHaveBeenCalledTimes(1);

    // Initial cursor probe fires automatically at screen.getCursorScreenPoint() (100, 100)
    await vi.waitFor(() => {
      expect(h.nativeBridge.hitTest).toHaveBeenCalledWith(
        100,
        100,
        expect.objectContaining({
          excludePid: process.pid,
          excludePids: expect.arrayContaining([process.pid]),
        }),
      );
    });
    const overlay1 = mockState.createdWindows[0]!;
    await vi.waitFor(() => {
      const hoverPushes = overlay1.webContents.sent
        .filter((m) => m.channel === POINT_CHAT_IPC.overlayState)
        .map((m) => m.payload as PointChatOverlayState)
        .filter((s) => s.hover !== null);
      expect(hoverPushes.at(-1)?.hover).toMatchObject({
        windowId: 8801,
        matchQuality: "exact",
        windowBounds: { x: 200, y: 120, width: 900, height: 600 },
      });
    });

    // Commit element uses macOS ScreenCaptureKit single-window capture without falling back to desktopCapturer
    const commitHandler = mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayCommitElement,
    )!;
    const commitRes = await commitHandler(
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
    expect(commitRes).toEqual({ ok: true });
    expect(h.nativeBridge.captureWindow).toHaveBeenCalledWith(
      expect.objectContaining({
        windowId: 8801,
        pid: 4242,
        cropBounds: { x: 300, y: 200, width: 240, height: 60 },
      }),
    );
    expect(h.getSources).not.toHaveBeenCalled();
    expect(h.nativeBridge.endSession).toHaveBeenCalledTimes(1);
    expect(h.controller.getCardState().capture?.screenshotDataUrl).toBe(
      `data:image/png;base64,${nativePng.toString("base64")}`,
    );

    // Repoint starts a fresh native session and probes initial cursor again
    const cardWin = mockState.createdWindows[2]!;
    const prevHits = h.nativeBridge.hitTest.mock.calls.length;
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardRepoint)!({
      sender: cardWin.webContents,
      senderFrame: cardWin.webContents.mainFrame,
    });
    expect(h.nativeBridge.beginSession).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => {
      expect(h.nativeBridge.hitTest.mock.calls.length).toBeGreaterThan(
        prevHits,
      );
    });

    await h.host.stop("quit");
  });

  it("passes skipTransformProcessType: true when disabling alwaysOnTop on macOS so Point & Chat unpinning does not pop the hidden Dock back", async () => {
    const { applyPointChatAlwaysOnTop } = await import("./panel-helpers.js");
    const win = {
      setAlwaysOnTop: vi.fn(),
      setVisibleOnAllWorkspaces: vi.fn(),
      setMenuBarVisibility: vi.fn(),
    } as unknown as import("electron").BrowserWindow;

    applyPointChatAlwaysOnTop(win, "darwin", true);
    expect(win.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    });
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, "floating");

    applyPointChatAlwaysOnTop(win, "darwin", false);
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(false);
    expect(win.setVisibleOnAllWorkspaces).toHaveBeenCalledWith(false, {
      skipTransformProcessType: true,
    });
  });
});
