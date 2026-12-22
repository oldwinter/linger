import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import type { MobileCompanionState } from "../shared/mobile-companion.js";
import type { Module } from "./modules.js";

const mocks = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */

  type InvokeHandler = (event: unknown, ...args: unknown[]) => unknown;
  type Listener = (...args: unknown[]) => void;

  const ipcHandlers = new Map<string, InvokeHandler>();
  const ipcListeners = new Map<string, Set<Listener>>();
  const protocolHandlers = new Map<string, (request: Request) => Response>();
  const partitionProtocols = new Map<
    string,
    Map<string, (request: Request) => Response>
  >();
  const eventTimeline: string[] = [];

  const theme = Object.assign(new EventEmitter(), {
    themeSource: "system",
    shouldUseDarkColors: false,
  });

  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => [
      { workArea: { x: 0, y: 0, width: 1920, height: 1080 } },
    ],
    getPrimaryDisplay: () => ({
      workArea: { x: 0, y: 0, width: 1920, height: 1080 },
    }),
    getDisplayMatching: () => ({
      workArea: { x: 0, y: 0, width: 1920, height: 1080 },
    }),
  });

  const baseWindows: MockBaseWindow[] = [];
  const browserWindows: MockBrowserWindow[] = [];
  const views: MockWebContentsView[] = [];
  const trays: MockTray[] = [];
  const toolTips: string[] = [];
  let lastMenuTemplate: Array<{
    readonly label?: string;
    readonly click?: () => void;
    readonly submenu?: readonly unknown[];
  }> = [];

  class MockWebContents extends EventEmitter {
    readonly id = 1;
    readonly mainFrame = { origin: "http://127.0.0.1:4310" };
    readonly navigationHistory = {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: () => {},
      goForward: () => {},
    };
    url = "";
    loading = false;
    focused = false;
    destroyed = false;
    readonly sent: { readonly channel: string; readonly payload: unknown }[] =
      [];
    readonly loadURL = vi.fn(async (nextUrl: string) => {
      this.url = nextUrl;
      this.loading = true;
      eventTimeline.push(`window.loadURL:${nextUrl}`);
    });
    readonly reload = vi.fn();
    readonly reloadIgnoringCache = vi.fn();
    readonly focus = vi.fn();
    readonly send = vi.fn((channel: string, payload: unknown) => {
      this.sent.push({ channel, payload });
    });
    readonly executeJavaScript = vi.fn(async () => undefined);
    readonly close = vi.fn(() => {
      this.destroyed = true;
    });
    readonly setWindowOpenHandler = vi.fn();
    getURL(): string {
      return this.url;
    }
    isLoading(): boolean {
      return this.loading;
    }
    isFocused(): boolean {
      return this.focused;
    }
    isDestroyed(): boolean {
      return this.destroyed;
    }
  }

  class MockWebContentsView {
    readonly webContents = new MockWebContents();
    readonly setBackgroundColor = vi.fn();
    readonly setBounds = vi.fn();
    constructor() {
      views.push(this);
    }
  }

  class MockContentView extends EventEmitter {
    readonly addChildView = vi.fn();
    getBounds() {
      return { x: 0, y: 0, width: 1280, height: 820 };
    }
  }

  class MockBaseWindow extends EventEmitter {
    readonly contentView = new MockContentView();
    visible = false;
    destroyed = false;
    readonly show = vi.fn(() => {
      this.visible = true;
      eventTimeline.push("window.show");
    });
    readonly showInactive = vi.fn(() => {
      this.visible = true;
    });
    readonly hide = vi.fn(() => {
      this.visible = false;
    });
    readonly focus = vi.fn();
    readonly restore = vi.fn();
    readonly minimize = vi.fn();
    readonly maximize = vi.fn();
    readonly unmaximize = vi.fn();
    readonly close = vi.fn();
    readonly destroy = vi.fn(() => {
      this.destroyed = true;
    });
    readonly setBackgroundColor = vi.fn();
    readonly setTitleBarOverlay = vi.fn();
    readonly setBounds = vi.fn();
    readonly getBounds = () => ({ x: 0, y: 0, width: 1280, height: 820 });
    readonly getContentBounds = () => ({ width: 1280, height: 820 });
    readonly getNormalBounds = () => ({ x: 0, y: 0, width: 1280, height: 820 });
    readonly isMinimized = () => false;
    readonly isMaximized = () => false;
    readonly isFullScreen = () => false;
    readonly isFocused = () => true;
    readonly isVisible = () => this.visible;
    readonly isDestroyed = () => this.destroyed;
    constructor() {
      super();
      baseWindows.push(this);
    }
  }

  class MockBrowserWindow extends EventEmitter {
    readonly options: Record<string, unknown>;
    readonly sent: { readonly channel: string; readonly payload: unknown }[] =
      [];
    readonly webContents = {
      on: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      isDestroyed: () => this.destroyed,
      reload: vi.fn(),
      send: (channel: string, payload: unknown) => {
        this.sent.push({ channel, payload });
      },
    };
    destroyed = false;
    visible = false;
    readonly loadURL = vi.fn(async () => {});
    readonly setTitle = vi.fn();
    readonly setBackgroundColor = vi.fn();
    readonly show = vi.fn(() => {
      this.visible = true;
    });
    readonly showInactive = vi.fn(() => {
      this.visible = true;
    });
    readonly focus = vi.fn();
    readonly close = vi.fn(() => {
      this.emit("closed");
    });
    readonly destroy = vi.fn(() => {
      this.destroyed = true;
    });
    readonly isDestroyed = () => this.destroyed;
    readonly isVisible = () => this.visible;
    constructor(options: Record<string, unknown> = {}) {
      super();
      this.options = options;
      browserWindows.push(this);
    }
  }

  class MockTray extends EventEmitter {
    readonly setToolTip = vi.fn((value: string) => {
      toolTips.push(value);
    });
    readonly setImage = vi.fn();
    readonly setContextMenu = vi.fn();
    readonly destroy = vi.fn();
    constructor() {
      super();
      trays.push(this);
      eventTimeline.push("tray.created");
    }
  }

  const defaultSessionCookies = Object.assign(new EventEmitter(), {
    get: vi.fn(async () => []),
    set: vi.fn(async () => {}),
  });

  const defaultSession = {
    cookies: defaultSessionCookies,
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn(), onHeadersReceived: vi.fn() },
  };

  const sessionForPartition = (partition: string) => {
    let handlers = partitionProtocols.get(partition);
    if (!handlers) {
      handlers = new Map();
      partitionProtocols.set(partition, handlers);
    }
    return {
      protocol: {
        handle: (scheme: string, fn: (request: Request) => Response) =>
          handlers.set(scheme, fn),
        unhandle: (scheme: string) => handlers.delete(scheme),
      },
    };
  };

  const reset = (): void => {
    ipcHandlers.clear();
    ipcListeners.clear();
    protocolHandlers.clear();
    partitionProtocols.clear();
    eventTimeline.length = 0;
    baseWindows.length = 0;
    browserWindows.length = 0;
    views.length = 0;
    trays.length = 0;
    toolTips.length = 0;
    lastMenuTemplate = [];
    theme.themeSource = "system";
    theme.shouldUseDarkColors = false;
    theme.removeAllListeners();
    screen.removeAllListeners();
    defaultSessionCookies.removeAllListeners();
  };

  return {
    ipcHandlers,
    ipcListeners,
    protocolHandlers,
    partitionProtocols,
    eventTimeline,
    theme,
    screen,
    baseWindows,
    browserWindows,
    views,
    trays,
    toolTips,
    defaultSession,
    sessionForPartition,
    MockBaseWindow,
    MockBrowserWindow,
    MockWebContentsView,
    MockTray,
    setLastMenuTemplate: (
      template: typeof lastMenuTemplate,
    ): { readonly template: typeof lastMenuTemplate } => {
      lastMenuTemplate = template;
      return { template };
    },
    getLastMenuTemplate: () => lastMenuTemplate,
    reset,
  };
});

vi.mock("electron", () => ({
  BaseWindow: mocks.MockBaseWindow,
  BrowserWindow: mocks.MockBrowserWindow,
  WebContentsView: mocks.MockWebContentsView,
  Tray: mocks.MockTray,
  Menu: {
    buildFromTemplate: vi.fn((template: unknown) =>
      mocks.setLastMenuTemplate(
        template as ReturnType<typeof mocks.getLastMenuTemplate>,
      ),
    ),
    setApplicationMenu: vi.fn(),
  },
  Notification: Object.assign(vi.fn(), { isSupported: () => false }),
  app: {
    commandLine: { getSwitchValue: () => "" },
    focus: vi.fn(),
    getVersion: () => "0.16.20",
  },
  clipboard: { writeText: vi.fn() },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
  globalShortcut: {
    register: vi.fn(() => true),
    unregister: vi.fn(),
  },
  ipcMain: {
    handle: (
      channel: string,
      handler: (event: unknown, ...args: unknown[]) => unknown,
    ) => {
      if (channel === IPC.computerStatus) {
        mocks.eventTimeline.push("ipc.registered");
      }
      mocks.ipcHandlers.set(channel, handler);
    },
    removeHandler: (channel: string) => {
      mocks.ipcHandlers.delete(channel);
    },
    on: (channel: string, listener: (...args: unknown[]) => void) => {
      let set = mocks.ipcListeners.get(channel);
      if (!set) {
        set = new Set();
        mocks.ipcListeners.set(channel, set);
      }
      set.add(listener);
    },
    removeListener: (
      channel: string,
      listener: (...args: unknown[]) => void,
    ) => {
      const set = mocks.ipcListeners.get(channel);
      set?.delete(listener);
      if (set && set.size === 0) mocks.ipcListeners.delete(channel);
    },
    removeAllListeners: (channel: string) => {
      mocks.ipcListeners.delete(channel);
    },
  },
  nativeImage: {
    createEmpty: () => ({
      addRepresentation: vi.fn(),
      setTemplateImage: vi.fn(),
    }),
    createFromBuffer: () => ({}),
  },
  nativeTheme: mocks.theme,
  net: { fetch: vi.fn() },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: (scheme: string, fn: (request: Request) => Response) => {
      mocks.protocolHandlers.set(scheme, fn);
    },
    unhandle: (scheme: string) => {
      mocks.protocolHandlers.delete(scheme);
    },
  },
  screen: mocks.screen,
  session: {
    defaultSession: mocks.defaultSession,
    fromPartition: (partition: string) => mocks.sessionForPartition(partition),
  },
  shell: {
    openExternal: vi.fn(async () => {}),
    openPath: vi.fn(async () => ""),
    showItemInFolder: vi.fn(),
  },
}));

vi.mock("@linger/local-installation/instance", () => ({
  loadInstance: async () => null,
}));

vi.mock("./tray-icon.js", () => ({
  renderTrayIcon: () => Buffer.alloc(16),
  renderComputerUseBadgeIcon: () => Buffer.alloc(16),
}));

vi.mock("../shell/messages.html", () => ({ default: "<script></script>" }));
vi.mock("../shell/offline.html", () => ({ default: "<html>offline</html>" }));
vi.mock("../shell/titlebar.html", () => ({ default: "<html>titlebar</html>" }));
vi.mock("../shell/gateway.html", () => ({ default: "<html>gateway</html>" }));
vi.mock("../shell/startup-recovery-lingerx.html", () => ({
  default: "<html>recovery</html>",
}));
vi.mock("../shell/setup.html", () => ({ default: "<html>setup</html>" }));
vi.mock("../shell/quick-note.html", () => ({ default: "<html>note</html>" }));
vi.mock("../shell/point-chat-overlay.html", () => ({
  default: "<html>overlay</html>",
}));
vi.mock("../shell/point-chat-card.html", () => ({
  default: "<html>card</html>",
}));
vi.mock("../shell/mobile-companion.html", () => ({
  default: "<html>companion</html>",
}));
vi.mock("../../resources/icon.png", () => ({ default: new Uint8Array([1]) }));
vi.mock("../../resources/logo-horizontal.png", () => ({
  default: new Uint8Array([1]),
}));
vi.mock("../../resources/brand/codex.png", () => ({
  default: new Uint8Array([1]),
}));
vi.mock("../../resources/harnesses/claude.svg", () => ({
  default: new Uint8Array([1]),
}));
vi.mock("../../resources/harnesses/codex.svg", () => ({
  default: new Uint8Array([1]),
}));
vi.mock("../../resources/harnesses/pi.svg", () => ({
  default: new Uint8Array([1]),
}));
vi.mock(
  "../../../linger-installer/public/onboarding/welcome-scene.png",
  () => ({
    default: new Uint8Array([1]),
  }),
);
vi.mock(
  "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
  () => ({
    default: new Uint8Array([1]),
  }),
);
vi.mock("./model-logos.js", () => ({ MODEL_LOGOS: {} }));

const { AppMenuModule } = await import("./app-menu.js");
const { DesktopIpcModule } = await import("./desktop-ipc.js");
const { DiagnosticsModule } = await import("./diagnostics.js");
const { LanguageModule } = await import("./language.js");
const { LocalServerModule } = await import("./local-server.js");
const { MobileCompanionModule } = await import("./mobile-companion.js");
const { EventBus, startLayers, stopLayers } = await import("./modules.js");
const { PowerGuardModule } = await import("./power-guard.js");
const { QuickNoteModule } = await import("./quick-note.js");
const { createQuitGuard } = await import("./quit-guard.js");
const { SetupWindowModule } = await import("./setup-window.js");
const { StatusModule } = await import("./status.js");
const { TrayModule } = await import("./tray.js");
const { UpdaterModule } = await import("./updater.js");
const { WindowManagerModule } = await import("./window-manager.js");
const { stubModule, tempDirectory, testHost } =
  await import("./test-support.js");

const SERVER = "http://127.0.0.1:4310";

interface LifecycleHarnessOptions {
  readonly enrolled?: boolean;
  readonly background?: boolean;
  readonly companionEnabled?: boolean;
  readonly beforeResume?: () => Promise<void>;
  readonly gatewayStart?: () => Promise<number>;
  readonly gatewayStop?: () => Promise<void>;
  readonly mdnsStart?: () => Promise<boolean>;
  readonly mdnsStop?: () => Promise<void>;
  readonly bundleStoreGate?: Promise<void>;
  readonly writeLocalRecord?: boolean;
}

function buildDesktopStack(options: LifecycleHarnessOptions = {}) {
  const root = tempDirectory();
  const home = path.join(root, "home");
  const userData = path.join(root, "userData");
  mkdirSync(home, { recursive: true });
  mkdirSync(userData, { recursive: true });

  if (options.writeLocalRecord) {
    const desktopDir = path.join(home, "desktop");
    mkdirSync(desktopDir, { recursive: true });
    writeFileSync(
      path.join(desktopDir, "local-server.json"),
      JSON.stringify({
        home,
        repo: path.join(home, "source"),
        origin: SERVER,
        version: "0.16.20",
      }),
    );
  }

  const bus = new EventBus();
  const stopOrder: string[] = [];
  const startOrder: string[] = [];

  const track = <T extends Module>(mod: T): T => {
    const origStart = mod.start.bind(mod);
    const origStop = mod.stop.bind(mod);
    mod.start = async (ctx) => {
      await origStart(ctx);
      startOrder.push(mod.name);
    };
    mod.stop = async (reason) => {
      stopOrder.push(mod.name);
      await origStop(reason);
    };
    return mod;
  };

  let gatewayRunning = false;
  const gatewayStop = vi.fn(
    options.gatewayStop ??
      (async () => {
        gatewayRunning = false;
      }),
  );
  const gatewayStart = vi.fn(
    options.gatewayStart ??
      (async () => {
        gatewayRunning = true;
        return 48220;
      }),
  );
  const mdnsStart = vi.fn(options.mdnsStart ?? (async () => true));
  const mdnsStop = vi.fn(options.mdnsStop ?? (async () => {}));

  const language = track(
    new LanguageModule({ systemLanguages: () => ["en-US"] }),
  );
  const daemon = track({
    ...stubModule("ComputerDaemon", ["Config", "WorkspaceGrants"]),
    state: () => "ready" as const,
    connection: () => "online",
    running: () => 0,
    modelInvokes: () => 0,
    computerUseApps: () => [],
    failure: () => undefined,
    stopComputerUseApp: vi.fn(),
    stopAllComputerUse: vi.fn(),
  } as unknown as Module);
  const status = track(new StatusModule());
  const power = track(
    new PowerGuardModule({
      block: () => 1,
      unblock: () => {},
      onPowerEvent: () => () => {},
    }),
  );
  const diagnostics = track(
    new DiagnosticsModule({
      userData,
      logs: path.join(userData, "logs"),
      home,
      version: "0.16.20",
      output: () => path.join(root, "downloads"),
      outbox: path.join(userData, "diagnostics-outbox"),
      openFolder: async () => "",
      showFile: vi.fn(),
    }),
  );
  const updater = track(
    new UpdaterModule({
      version: "0.16.20",
      platform: "darwin",
      arch: "arm64",
      install: undefined,
      downloadDirectory: path.join(userData, "updates"),
      logDirectory: path.join(userData, "logs"),
      announce: () => {},
      restart: async () => {},
      quit: async () => {},
      openExternal: async () => {},
    }),
  );
  const quickNote = track(
    new QuickNoteModule({
      preload: "/preload/quick-note.cjs",
      sessionCookie: async () => undefined,
    }),
  );
  const localServer = track(
    new LocalServerModule({
      home,
      version: "0.16.20",
      installerDirectory: path.join(root, "installer"),
      signIn: async () => {},
      ...(options.beforeResume ? { beforeResume: options.beforeResume } : {}),
    }),
  );
  const mobileCompanion = track(
    new MobileCompanionModule({
      preload: "/preload/mobile-companion.cjs",
      userData,
      version: "0.16.20",
      defaultHostName: "Desk",
      localServer,
      sessionCookie: async () => undefined,
      discoverAddresses: () => ({
        lan: ["192.168.1.50"],
        tailscale: [],
        allIps: ["192.168.1.50"],
      }),
      stopTimeoutMs: 40,
      gatewayFactory: () =>
        ({
          start: async () => {
            const port = await gatewayStart();
            gatewayRunning = true;
            return port;
          },
          stop: gatewayStop,
          running: () => gatewayRunning,
          port: () => (gatewayRunning ? 48220 : undefined),
          activeConnectionsForDevice: () => ({ sse: 0, total: 0 }),
          revokeDeviceConnections: () => {},
        }) as never,
      mdnsFactory: () =>
        ({
          active: vi.fn(() => false),
          start: mdnsStart,
          update: vi.fn(),
          stop: mdnsStop,
        }) as never,
    }),
  );
  const windows = track(
    new WindowManagerModule({
      preload: "/preload/index.cjs",
      shellPreload: "/preload/shell.cjs",
      background: options.background ?? false,
      localServerResumable: (url) => localServer.isStarting(url),
      openMobileCompanion: () => mobileCompanion.show(),
    }),
  );
  const setup = track(
    new SetupWindowModule({
      preload: "/preload/setup.cjs",
      version: "0.16.20",
      defaultDisplayName: "Desk",
      show: () => !options.background && !host.ctx.config.get().computerId,
      loginItem: { get: () => false, set: () => {} },
    }),
  );
  const quitSpy = vi.fn();
  const tray = track(new TrayModule({ quit: quitSpy }));
  const appMenu = track(
    new AppMenuModule({
      platform: "darwin",
      setMenu: vi.fn(),
      quit: quitSpy,
    }),
  );
  const ipc = track(
    new DesktopIpcModule({
      defaultDisplayName: "Desk",
      tray,
      mobileCompanion,
    }),
  );
  const bundleStore: Module = track({
    ...stubModule("BundleStore", ["Config"]),
    start: async () => {
      if (options.bundleStoreGate) await options.bundleStoreGate;
    },
  });
  const releaseOrchestrator = track({
    ...stubModule("ReleaseOrchestrator", [
      "Config",
      "BundleStore",
      "HealthWatchdog",
    ]),
    state: () => ({ kind: "idle" as const }),
    rollbackNotice: () => undefined,
    dismissRollbackNotice: vi.fn(),
    applyStaged: vi.fn(async () => false),
  } as unknown as Module);

  const modules: Module[] = [
    track(stubModule("Config")),
    track(stubModule("Enrollment", ["Config"])),
    track(stubModule("WorkspaceGrants", ["Config"])),
    track(stubModule("HealthWatchdog", ["Config"])),
    bundleStore,
    releaseOrchestrator,
    language,
    daemon,
    status,
    power,
    diagnostics,
    updater,
    quickNote,
    windows,
    localServer,
    mobileCompanion,
    setup,
    tray,
    appMenu,
    ipc,
  ];

  const host = testHost(
    modules,
    {
      serverUrl: SERVER,
      ...(options.enrolled !== false ? { computerId: "cmp_1" } : {}),
      ...(options.companionEnabled
        ? {
            mobileCompanion: {
              enabled: true,
              port: 48220,
              advertiseMdns: true,
              tls: false,
            },
          }
        : {}),
    },
    bus,
  );

  const invoke = (channel: string, ...args: unknown[]) => {
    const contentView = mocks.views.at(-1)?.webContents;
    const handler = mocks.ipcHandlers.get(channel);
    if (!handler) throw new Error(`Missing IPC handler for ${channel}`);
    return handler(
      {
        sender: contentView,
        senderFrame: contentView?.mainFrame ?? { origin: SERVER },
      },
      ...args,
    );
  };

  return {
    host,
    modules,
    bus,
    ipc,
    tray,
    windows,
    setup,
    localServer,
    mobileCompanion,
    language,
    startOrder,
    stopOrder,
    gatewayStart,
    gatewayStop,
    mdnsStart,
    mdnsStop,
    quitSpy,
    invoke,
  };
}

beforeEach(() => {
  mocks.reset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Desktop startup layer decoupling & mid-boot lifecycle", () => {
  it("schedules DesktopIpc and Tray ahead of WindowManager/LocalServer while preserving reverse stop order", () => {
    const h = buildDesktopStack();
    const start = startLayers(h.modules).map((layer) =>
      layer.map((m) => m.name),
    );
    const stop = stopLayers(h.modules).map((layer) => layer.map((m) => m.name));

    const layerOf = (layers: string[][], name: string): number =>
      layers.findIndex((layer) => layer.includes(name));

    // Start order: DesktopIpc & Tray precede WindowManager, which precedes
    // LocalServer and SetupWindow.
    expect(layerOf(start, "DesktopIpc")).toBeLessThan(
      layerOf(start, "WindowManager"),
    );
    expect(layerOf(start, "Tray")).toBeLessThan(
      layerOf(start, "WindowManager"),
    );
    expect(layerOf(start, "WindowManager")).toBeLessThan(
      layerOf(start, "LocalServer"),
    );
    expect(layerOf(start, "LocalServer")).toBeLessThan(
      layerOf(start, "SetupWindow"),
    );

    // Stop order: DesktopIpc stops first, before Tray, WindowManager,
    // MobileCompanion, and LocalServer; Tray stops before SetupWindow,
    // WindowManager, MobileCompanion, and LocalServer.
    expect(layerOf(stop, "DesktopIpc")).toBe(0);
    expect(layerOf(stop, "DesktopIpc")).toBeLessThan(layerOf(stop, "Tray"));
    expect(layerOf(stop, "DesktopIpc")).toBeLessThan(
      layerOf(stop, "WindowManager"),
    );
    expect(layerOf(stop, "DesktopIpc")).toBeLessThan(
      layerOf(stop, "LocalServer"),
    );
    expect(layerOf(stop, "DesktopIpc")).toBeLessThan(
      layerOf(stop, "MobileCompanion"),
    );
    expect(layerOf(stop, "Tray")).toBeLessThan(layerOf(stop, "SetupWindow"));
    expect(layerOf(stop, "Tray")).toBeLessThan(layerOf(stop, "WindowManager"));
    expect(layerOf(stop, "Tray")).toBeLessThan(layerOf(stop, "LocalServer"));
    expect(layerOf(stop, "Tray")).toBeLessThan(
      layerOf(stop, "MobileCompanion"),
    );
    expect(layerOf(stop, "MobileCompanion")).toBeLessThan(
      layerOf(stop, "LocalServer"),
    );
    expect(layerOf(stop, "LocalServer")).toBeLessThan(
      layerOf(stop, "WindowManager"),
    );
  });

  it("starts DesktopIpc, Tray, and WindowManager promptly while LocalServer and MobileCompanion I/O are pending and handles early commands safely", async () => {
    let releaseBeforeResume!: () => void;
    const beforeResumeGate = new Promise<void>((resolve) => {
      releaseBeforeResume = resolve;
    });
    let releaseGateway!: (port: number) => void;
    const gatewayGate = new Promise<number>((resolve) => {
      releaseGateway = resolve;
    });
    let releaseBundleStore!: () => void;
    const bundleStoreGate = new Promise<void>((resolve) => {
      releaseBundleStore = resolve;
    });

    const h = buildDesktopStack({
      enrolled: true,
      companionEnabled: true,
      writeLocalRecord: true,
      beforeResume: () => beforeResumeGate,
      gatewayStart: () => gatewayGate,
      bundleStoreGate,
    });

    const starting = h.host.start();

    // DesktopIpc, Tray, AppMenu, MobileCompanion, and WindowManager ALL start
    // immediately even while BundleStore, LocalServer, and MobileCompanion's
    // TCP/mDNS gateway I/O are still pending.
    await vi.waitFor(() => {
      expect(h.startOrder).toContain("DesktopIpc");
      expect(h.startOrder).toContain("Tray");
      expect(h.startOrder).toContain("WindowManager");
      expect(h.startOrder).toContain("MobileCompanion");
    });

    // IPC handlers were registered strictly BEFORE WindowManager loaded its
    // boot shell, and cold boot shows Starting rather than hitting localhost
    // before LocalServer finishes starting (#654).
    const ipcIdx = mocks.eventTimeline.indexOf("ipc.registered");
    await vi.waitFor(() => {
      expect(
        mocks.eventTimeline.some((entry) =>
          entry.startsWith("window.loadURL:app://offline/?starting=1"),
        ),
      ).toBe(true);
    });
    const startingLoadIdx = mocks.eventTimeline.findIndex((entry) =>
      entry.startsWith("window.loadURL:app://offline/?starting=1"),
    );
    expect(ipcIdx).toBeGreaterThanOrEqual(0);
    expect(startingLoadIdx).toBeGreaterThan(ipcIdx);
    expect(
      mocks.eventTimeline.some((entry) =>
        entry.startsWith(`window.loadURL:${SERVER}`),
      ),
    ).toBe(false);

    // LocalServer and SetupWindow have not finished yet (BundleStore is gated).
    expect(h.startOrder).not.toContain("LocalServer");
    expect(h.startOrder).not.toContain("SetupWindow");

    // Once the SPA origin loads (e.g. hot local server or remote server), early
    // IPC calls for theme, language, and unread badge work immediately even
    // while LocalServer and MobileCompanion I/O are still pending.
    h.windows.setServer(SERVER, SERVER, { reason: "resume_ready" });
    await vi.waitFor(() => {
      expect(
        mocks.eventTimeline.some((entry) =>
          entry.startsWith(`window.loadURL:${SERVER}`),
        ),
      ).toBe(true);
    });

    // Early IPC calls for theme, language, and unread badge work immediately
    // while LocalServer and MobileCompanion I/O are still pending.
    await h.invoke(IPC.themeSet, "dark");
    expect(mocks.theme.themeSource).toBe("dark");
    expect(await h.invoke(IPC.themeGet)).toBe("dark");

    await h.invoke(IPC.languageSet, "zh-CN");
    expect(await h.invoke(IPC.languageGet)).toBe("zh-CN");

    await h.invoke(IPC.notificationsBadge, 2);
    expect(mocks.toolTips.at(-1)).toContain("2");

    // Local-server IPC calls behave honestly before LocalServer finishes start().
    expect(await h.invoke(IPC.localServerOwned)).toBe(true);
    expect(await h.invoke(IPC.localAccountAvailable)).toBe(false);
    expect(await h.invoke(IPC.localAccountSignIn)).toEqual({
      ok: false,
      message:
        "LingerX on this computer is still starting. Try again in a moment.",
    });

    // MobileCompanion IPC reports clean pending state and opens its window
    // immediately; once gateway finishes binding it pushes running: true.
    const pendingCompanion = (await h.invoke(
      IPC.mobileCompanionState,
    )) as MobileCompanionState;
    expect(pendingCompanion.running).toBe(false);
    expect(pendingCompanion.config.enabled).toBe(true);

    await h.invoke(IPC.mobileCompanionOpenWindow);
    expect(mocks.browserWindows).toHaveLength(1);

    // Clicking Tray "Open LingerX" while SetupWindow is still waiting behind
    // LocalServer immediately focuses the main window without crashing.
    const mainWindow = mocks.baseWindows[0]!;
    mainWindow.show.mockClear();
    const openItem = mocks
      .getLastMenuTemplate()
      .find(
        (item) =>
          typeof item.click === "function" && item.label?.includes("LingerX"),
      );
    expect(openItem).toBeDefined();
    openItem?.click?.();
    expect(mainWindow.show).toHaveBeenCalledOnce();

    // Releasing MobileCompanion's pending gateway pushes live running state.
    releaseGateway(48220);
    await vi.waitFor(() => {
      const latest = h.mobileCompanion.state();
      expect(latest.running).toBe(true);
    });
    const contentView = mocks.views.at(-1)!.webContents;
    expect(
      contentView.sent.some(
        (entry) =>
          entry.channel === IPC.mobileCompanionStateEvent &&
          (entry.payload as MobileCompanionState).running === true,
      ),
    ).toBe(true);

    // Releasing BundleStore and LocalServer finishes full startup cleanly.
    releaseBundleStore();
    releaseBeforeResume();
    await starting;
    expect(h.startOrder).toContain("LocalServer");
    expect(h.startOrder).toContain("SetupWindow");

    await h.host.stop("quit");
    expect(h.stopOrder.indexOf("DesktopIpc")).toBeLessThan(
      h.stopOrder.indexOf("Tray"),
    );
    expect(h.stopOrder.indexOf("Tray")).toBeLessThan(
      h.stopOrder.indexOf("SetupWindow"),
    );
    expect(h.stopOrder.indexOf("DesktopIpc")).toBeLessThan(
      h.stopOrder.indexOf("LocalServer"),
    );
    expect(h.stopOrder.indexOf("LocalServer")).toBeLessThan(
      h.stopOrder.indexOf("WindowManager"),
    );
    expect(mocks.ipcHandlers.size).toBe(0);
    expect(mocks.ipcListeners.size).toBe(0);
    expect(mocks.theme.listenerCount("updated")).toBe(0);
    expect(mocks.screen.listenerCount("display-removed")).toBe(0);
    expect(mocks.screen.listenerCount("display-metrics-changed")).toBe(0);
  });

  it("tears down cleanly mid-startup via quitGuard while LocalServer and MobileCompanion are still booting with zero leaked handlers or listeners", async () => {
    let beforeResumeEntered!: () => void;
    const beforeResumeEnteredPromise = new Promise<void>((resolve) => {
      beforeResumeEntered = resolve;
    });
    let releaseBeforeResume!: () => void;
    const beforeResumeGate = new Promise<void>((resolve) => {
      releaseBeforeResume = resolve;
    });
    let gatewayStartEntered!: () => void;
    const gatewayStartEnteredPromise = new Promise<void>((resolve) => {
      gatewayStartEntered = resolve;
    });
    let releaseGateway!: (port: number) => void;
    const gatewayGate = new Promise<number>((resolve) => {
      releaseGateway = resolve;
    });

    const h = buildDesktopStack({
      enrolled: true,
      companionEnabled: true,
      writeLocalRecord: true,
      beforeResume: async () => {
        beforeResumeEntered();
        await beforeResumeGate;
      },
      gatewayStart: () => {
        gatewayStartEntered();
        return gatewayGate;
      },
    });

    const exited = vi.fn();
    const quitGuard = createQuitGuard({
      isBusy: () => false,
      isAutomaticQuit: () => false,
      confirmBusyQuit: async () => true,
      prepareQuit: () => {
        h.host.abortStart();
        h.windows.prepareQuit();
      },
      stopHost: async (reason) => {
        await h.host.stop(reason);
      },
      requestAppQuit: () => {
        quitGuard.handleBeforeQuit({ preventDefault: () => {} });
      },
      relaunchIfNeeded: () => {},
      exitApp: exited,
    });

    const starting = h.host.start();
    await Promise.all([beforeResumeEnteredPromise, gatewayStartEnteredPromise]);

    // Trigger quit mid-startup while LocalServer is blocked in beforeResume()
    // and MobileCompanion is blocked in gateway.start().
    const quitPromise = quitGuard.requestQuit();
    expect(h.host.ctx.signal?.aborted).toBe(true);

    // Release LocalServer's beforeResume so it observes the abort signal and
    // exits start() cleanly without launching resume or SetupWindow.
    releaseBeforeResume();
    await Promise.all([quitPromise, starting]);
    await vi.waitFor(() => expect(exited).toHaveBeenCalledOnce());

    // SetupWindow never started after abort.
    expect(h.startOrder).not.toContain("SetupWindow");

    // Started modules stopped in strict reverse stop order.
    expect(h.stopOrder.indexOf("DesktopIpc")).toBeLessThan(
      h.stopOrder.indexOf("Tray"),
    );
    expect(h.stopOrder.indexOf("Tray")).toBeLessThan(
      h.stopOrder.indexOf("MobileCompanion"),
    );
    expect(h.stopOrder.indexOf("MobileCompanion")).toBeLessThan(
      h.stopOrder.indexOf("LocalServer"),
    );
    expect(h.stopOrder.indexOf("LocalServer")).toBeLessThan(
      h.stopOrder.indexOf("WindowManager"),
    );

    // Late gateway resolution after mid-startup stop is cleaned up immediately
    // and never starts mDNS.
    releaseGateway(48220);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.gatewayStop).toHaveBeenCalled();
    expect(h.mdnsStart).not.toHaveBeenCalled();

    // Zero leaked IPC handlers, IPC listeners, theme listeners, or screen listeners.
    expect(mocks.ipcHandlers.size).toBe(0);
    expect(mocks.ipcListeners.size).toBe(0);
    expect(mocks.theme.listenerCount("updated")).toBe(0);
    expect(mocks.screen.listenerCount("display-removed")).toBe(0);
    expect(mocks.screen.listenerCount("display-metrics-changed")).toBe(0);
  });

  it("handles early tray actions safely before SetupWindow starts on an unenrolled boot and opens Setup once LocalServer finishes", async () => {
    let beforeResumeEntered!: () => void;
    const beforeResumeEnteredPromise = new Promise<void>((resolve) => {
      beforeResumeEntered = resolve;
    });
    let releaseBeforeResume!: () => void;
    const beforeResumeGate = new Promise<void>((resolve) => {
      releaseBeforeResume = resolve;
    });

    const h = buildDesktopStack({
      enrolled: false,
      background: false,
      companionEnabled: false,
      beforeResume: async () => {
        beforeResumeEntered();
        await beforeResumeGate;
      },
    });

    const starting = h.host.start();
    await vi.waitFor(() => {
      expect(h.startOrder).toContain("Tray");
      expect(h.startOrder).toContain("DesktopIpc");
    });
    await beforeResumeEnteredPromise;

    // SetupWindow has not started yet while LocalServer is still in beforeResume().
    expect(h.startOrder).not.toContain("SetupWindow");
    expect(h.setup.isStarted()).toBe(false);

    // Clicking tray menu actions ("Open LingerX", "Set Up", "Mobile Companion")
    // while SetupWindow is not started never throws.
    const menuItems = mocks.getLastMenuTemplate();
    interface MenuEntry {
      readonly label?: string;
      readonly click?: () => void;
      readonly submenu?: readonly MenuEntry[];
    }
    const flattenMenu = (entries: readonly MenuEntry[]): MenuEntry[] =>
      entries.flatMap((entry) => [
        entry,
        ...(Array.isArray(entry.submenu) ? flattenMenu(entry.submenu) : []),
      ]);
    const allItems = flattenMenu(menuItems as readonly MenuEntry[]);
    const clickBySubstring = (needle: string): void => {
      const item = allItems.find(
        (entry) =>
          typeof entry.click === "function" && entry.label?.includes(needle),
      );
      expect(item).toBeDefined();
      expect(() => item!.click!()).not.toThrow();
    };
    clickBySubstring("Open LingerX");
    clickBySubstring("Mobile Companion");
    expect(mocks.browserWindows).toHaveLength(1);

    // Once LocalServer finishes, SetupWindow starts and opens cleanly.
    releaseBeforeResume();
    await starting;
    expect(h.setup.isStarted()).toBe(true);
    expect(h.setup.visible()).toBe(true);

    await h.host.stop("quit");
    expect(mocks.ipcHandlers.size).toBe(0);
    expect(mocks.theme.listenerCount("updated")).toBe(0);
  });
});
