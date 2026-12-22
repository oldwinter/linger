import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fc from "fast-check";

const state = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */

  interface MockEvent {
    readonly sender?: unknown;
    readonly senderFrame?: { readonly url: string } | null;
  }
  type IpcHandler = (event: MockEvent, ...args: unknown[]) => unknown;

  const baseWindows: MockBaseWindow[] = [];
  const browserWindows: MockBrowserWindow[] = [];
  const views: MockWebContentsView[] = [];
  const ipcHandlers = new Map<string, IpcHandler>();
  const ipcListeners = new Map<string, IpcHandler>();
  const protocolHandlers = new Map<
    string,
    (request: Request) => Response | Promise<Response>
  >();
  const partitionHandlers = new Map<
    string,
    (request: Request) => Response | Promise<Response>
  >();
  const cookies = new EventEmitter();
  const theme = Object.assign(new EventEmitter(), {
    shouldUseDarkColors: false,
  });
  const registeredAccelerators = new Set<string>();
  let registerResult: boolean | "throw" = true;

  class MockWebContents extends EventEmitter {
    readonly id = 1;
    readonly mainFrame = {};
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
    backgroundThrottling = true;
    readonly loadURL = vi.fn(async (nextUrl: string) => {
      this.url = nextUrl;
      this.loading = false;
    });
    readonly reload = vi.fn();
    readonly focus = vi.fn();
    readonly send = vi.fn();
    readonly executeJavaScript = vi.fn(async () => undefined);
    readonly close = vi.fn(() => {
      this.destroyed = true;
    });
    readonly setWindowOpenHandler = vi.fn();
    readonly setBackgroundThrottling = vi.fn((allowed: boolean) => {
      this.backgroundThrottling = allowed;
    });
    getBackgroundThrottling(): boolean {
      return this.backgroundThrottling;
    }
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
    readonly options: Record<string, unknown>;
    readonly webContents = new MockWebContents();
    readonly setBackgroundColor = vi.fn();
    readonly setBounds = vi.fn();
    constructor(options: Record<string, unknown> = {}) {
      this.options = options;
      views.push(this);
    }
  }

  class MockContentView extends EventEmitter {
    readonly addChildView = vi.fn();
    readonly #owner: () => { width: number; height: number };
    constructor(owner: () => { width: number; height: number }) {
      super();
      this.#owner = owner;
    }
    getBounds(): { x: number; y: number; width: number; height: number } {
      const { width, height } = this.#owner();
      return { x: 0, y: 0, width, height };
    }
  }

  class MockBaseWindow extends EventEmitter {
    readonly contentView: MockContentView;
    bounds: { x: number; y: number; width: number; height: number };
    minimized = false;
    maximized = false;
    fullScreen = false;
    visible: boolean;
    destroyed = false;
    readonly options: Record<string, unknown>;
    readonly show = vi.fn(() => {
      if (this.destroyed) throw new Error("Object has been destroyed");
      this.visible = true;
    });
    readonly hide = vi.fn(() => {
      if (this.destroyed) throw new Error("Object has been destroyed");
      this.visible = false;
    });
    readonly focus = vi.fn(() => {
      if (this.destroyed) throw new Error("Object has been destroyed");
    });
    readonly restore = vi.fn(() => {
      if (this.destroyed) throw new Error("Object has been destroyed");
      this.minimized = false;
    });
    readonly minimize = vi.fn(() => {
      this.minimized = true;
    });
    readonly maximize = vi.fn(() => {
      this.maximized = true;
    });
    readonly unmaximize = vi.fn(() => {
      this.maximized = false;
    });
    readonly close = vi.fn();
    readonly destroy = vi.fn(() => {
      this.destroyed = true;
    });
    readonly setBackgroundColor = vi.fn(() => {
      if (this.destroyed) throw new Error("Object has been destroyed");
    });
    readonly setTitleBarOverlay = vi.fn();
    readonly setBounds = vi.fn(
      (
        next: Partial<{ x: number; y: number; width: number; height: number }>,
      ) => {
        if (this.destroyed) throw new Error("Object has been destroyed");
        this.bounds = { ...this.bounds, ...next };
      },
    );
    readonly getBounds = () => {
      if (this.destroyed) throw new Error("Object has been destroyed");
      return { ...this.bounds };
    };
    readonly getContentBounds = () => ({
      width: this.bounds.width,
      height: this.bounds.height,
    });
    readonly getNormalBounds = () => ({ ...this.bounds });
    readonly isMinimized = () => this.minimized;
    readonly isMaximized = () => this.maximized;
    readonly isFullScreen = () => this.fullScreen;
    readonly isFocused = () => true;
    readonly isVisible = () => this.visible;
    readonly isDestroyed = () => this.destroyed;

    constructor(options: Record<string, unknown> = {}) {
      super();
      this.options = options;
      this.bounds = {
        x: typeof options.x === "number" ? options.x : 0,
        y: typeof options.y === "number" ? options.y : 0,
        width: typeof options.width === "number" ? options.width : 1280,
        height: typeof options.height === "number" ? options.height : 820,
      };
      this.contentView = new MockContentView(() => ({
        width: this.bounds.width,
        height: this.bounds.height,
      }));
      this.visible = options.show !== false;
      baseWindows.push(this);
    }
  }

  class MockBrowserWindow extends EventEmitter {
    readonly webContents = new MockWebContents();
    destroyed = false;
    visible = false;
    readonly show = vi.fn(() => {
      this.visible = true;
      this.emit("show");
    });
    readonly showInactive = vi.fn(() => {
      this.visible = true;
      this.emit("show");
    });
    readonly hide = vi.fn(() => {
      this.visible = false;
      this.emit("hide");
    });
    readonly focus = vi.fn();
    readonly setBackgroundColor = vi.fn();
    readonly setTitle = vi.fn();
    readonly close = vi.fn(() => {
      this.destroyed = true;
      this.visible = false;
      this.emit("closed");
    });
    readonly destroy = vi.fn(() => {
      this.destroyed = true;
      this.visible = false;
    });
    readonly loadURL = vi.fn(async () => {});
    isDestroyed(): boolean {
      return this.destroyed;
    }
    isVisible(): boolean {
      return this.visible;
    }
    constructor() {
      super();
      browserWindows.push(this);
    }
  }

  const defaultDisplay = () => ({
    workArea: { x: 0, y: 0, width: 1920, height: 1080 },
  });
  const mockScreen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => [defaultDisplay()],
    getPrimaryDisplay: () => defaultDisplay(),
    getDisplayMatching: () => defaultDisplay(),
  });

  const reset = (): void => {
    baseWindows.length = 0;
    browserWindows.length = 0;
    views.length = 0;
    ipcHandlers.clear();
    ipcListeners.clear();
    protocolHandlers.clear();
    partitionHandlers.clear();
    cookies.removeAllListeners();
    theme.removeAllListeners();
    mockScreen.removeAllListeners();
    registeredAccelerators.clear();
    registerResult = true;
  };

  return {
    baseWindows,
    browserWindows,
    views,
    ipcHandlers,
    ipcListeners,
    protocolHandlers,
    partitionHandlers,
    cookies,
    theme,
    mockScreen,
    registeredAccelerators,
    setRegisterResult: (r: boolean | "throw") => {
      registerResult = r;
    },
    getRegisterResult: () => registerResult,
    MockBaseWindow,
    MockBrowserWindow,
    MockWebContentsView,
    reset,
  };
});

vi.mock("electron", () => ({
  app: {
    commandLine: {
      getSwitchValue: vi.fn(() => ""),
    },
  },
  BaseWindow: state.MockBaseWindow,
  BrowserWindow: state.MockBrowserWindow,
  WebContentsView: state.MockWebContentsView,
  Notification: class {
    static isSupported(): boolean {
      return false;
    }
  },
  clipboard: { readText: vi.fn(() => ""), writeText: vi.fn() },
  dialog: { showOpenDialog: vi.fn() },
  globalShortcut: {
    register: vi.fn((accel: string) => {
      const mode = state.getRegisterResult();
      if (mode === "throw") throw new Error("invalid accelerator");
      if (!mode) return false;
      state.registeredAccelerators.add(accel);
      return true;
    }),
    unregister: vi.fn((accel: string) => {
      state.registeredAccelerators.delete(accel);
    }),
  },
  ipcMain: {
    handle: vi.fn(
      (
        channel: string,
        handler: (event: unknown, ...args: unknown[]) => unknown,
      ) => {
        state.ipcHandlers.set(channel, handler);
      },
    ),
    removeHandler: vi.fn((channel: string) => {
      state.ipcHandlers.delete(channel);
    }),
    on: vi.fn(
      (
        channel: string,
        listener: (event: unknown, ...args: unknown[]) => unknown,
      ) => {
        state.ipcListeners.set(channel, listener);
      },
    ),
    removeListener: vi.fn((channel: string) => {
      state.ipcListeners.delete(channel);
    }),
    removeAllListeners: vi.fn(),
  },
  nativeImage: { createFromBuffer: vi.fn(() => ({})) },
  nativeTheme: state.theme,
  net: { fetch: vi.fn() },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn(
      (
        scheme: string,
        fn: (request: Request) => Response | Promise<Response>,
      ) => {
        state.protocolHandlers.set(scheme, fn);
      },
    ),
    unhandle: vi.fn((scheme: string) => {
      state.protocolHandlers.delete(scheme);
    }),
  },
  screen: state.mockScreen,
  session: {
    defaultSession: {
      cookies: state.cookies,
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn(), onHeadersReceived: vi.fn() },
    },
    fromPartition: vi.fn((partition: string) => ({
      protocol: {
        handle: (
          scheme: string,
          fn: (request: Request) => Response | Promise<Response>,
        ) => {
          state.partitionHandlers.set(`${partition}:${scheme}`, fn);
        },
        unhandle: (scheme: string) => {
          state.partitionHandlers.delete(`${partition}:${scheme}`);
        },
      },
    })),
  },
  shell: { openExternal: vi.fn(async () => {}), showItemInFolder: vi.fn() },
}));

vi.mock("../../resources/icon.png", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock("../../resources/logo-horizontal.png", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock("../../resources/brand/codex.png", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock("../../resources/harnesses/claude.svg", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock("../../resources/harnesses/codex.svg", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock("../../resources/harnesses/pi.svg", () => ({
  default: new Uint8Array([1, 2]),
}));
vi.mock(
  "../../../linger-installer/public/onboarding/welcome-scene.png",
  () => ({ default: new Uint8Array([1, 2]) }),
);
vi.mock(
  "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
  () => ({ default: new Uint8Array([1, 2]) }),
);
vi.mock("../shell/offline.html", () => ({
  default: '<html lang="en"><head></head><script>/* offline */</script></html>',
}));
vi.mock("../shell/titlebar.html", () => ({
  default: '<html lang="en"><script>/* titlebar */</script></html>',
}));
vi.mock("../shell/gateway.html", () => ({
  default: '<html lang="en"><script>/* gateway */</script></html>',
}));
vi.mock("../shell/startup-recovery-lingerx.html", () => ({
  default:
    '<html lang="en"><head><meta name="linger-recovery-token" content="__LINGER_RECOVERY_TOKEN__" /></head><script>/* recovery */</script></html>',
}));
vi.mock("../shell/messages.html", () => ({
  default: "<script>/* messages */</script>",
}));
vi.mock("../shell/setup.html", () => ({
  default: '<html lang="en"><script>/* setup */</script></html>',
}));
vi.mock("../shell/quick-note.html", () => ({
  default: '<html lang="en"><script>/* quick-note */</script></html>',
}));

import { QUICK_NOTE_IPC } from "../shared/quick-note.js";
import {
  GlobalShortcutModule,
  isValidGlobalAccelerator,
} from "./global-shortcut.js";
import { LanguageModule } from "./language.js";
import { QuickNoteModule } from "./quick-note.js";
import { SetupWindowModule } from "./setup-window.js";
import { stubModule, testHost } from "./test-support.js";
import { clampWindowBounds, WindowManagerModule } from "./window-manager.js";

describe("WindowManager bounds, destroyed BaseWindow guards, and app://offline CSRF [470eed7f0, 56858db3a, f2202d0d6]", () => {
  beforeEach(() => {
    state.reset();
  });

  it("clamps arbitrary saved bounds to reachable display coordinates idempotently", () => {
    const areaArb = fc.record({
      x: fc.integer({ min: -2000, max: 2000 }),
      y: fc.integer({ min: -2000, max: 2000 }),
      width: fc.integer({ min: 400, max: 3840 }),
      height: fc.integer({ min: 300, max: 2160 }),
    });
    const boundsArb = fc.record({
      x: fc.integer({ min: -10_000, max: 10_000 }),
      y: fc.integer({ min: -10_000, max: 10_000 }),
      width: fc.integer({ min: -500, max: 6000 }),
      height: fc.integer({ min: -500, max: 6000 }),
    });

    fc.assert(
      fc.property(
        boundsArb,
        fc.array(areaArb, { minLength: 1, maxLength: 3 }),
        (bounds, areas) => {
          const clamped = clampWindowBounds(bounds, areas, areas[0]);
          expect(Number.isInteger(clamped.x)).toBe(true);
          expect(Number.isInteger(clamped.y)).toBe(true);
          expect(clamped.width).toBeGreaterThanOrEqual(1);
          expect(clamped.height).toBeGreaterThanOrEqual(1);
          // Idempotent.
          expect(clampWindowBounds(clamped, areas, areas[0])).toEqual(clamped);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("enforces app://offline POST CSRF token, Origin/Referer/Sec-Fetch, 4 KiB body cap, and guards destroyed BaseWindow", async () => {
    const badActionArb = fc.constantFrom(
      "wrong_method",
      "bad_token",
      "bad_origin",
      "bad_referer",
      "bad_fetch_mode",
      "bad_fetch_dest",
      "oversize_body",
    );

    await fc.assert(
      fc.asyncProperty(
        badActionArb,
        fc.constantFrom("/restart", "/setup", "/reset", "/logs"),
        async (attackKind, actionPath) => {
          state.reset();
          const language = new LanguageModule({
            systemLanguages: () => ["en"],
          });
          const wm = new WindowManagerModule({
            preload: "/preload.js",
            shellPreload: "/shell-preload.js",
            background: false,
          });
          const host = testHost([
            stubModule("Config"),
            language,
            Object.assign(stubModule("Diagnostics"), {
              openLogs: async () => {},
              save: async () => {},
              sender: { state: () => ({ kind: "idle" }) },
            }),
            wm,
          ]);
          await host.start();
          try {
            const appHandler = state.protocolHandlers.get("app");
            expect(appHandler).toBeDefined();

            // GET app://offline/ issues HTML containing the per-session CSRF token meta tag.
            const contentView = state.views[state.views.length - 1]!;
            contentView.webContents.url = "app://offline/";
            const pageRes = await appHandler!(
              new Request("app://offline/", { method: "GET" }),
            );
            expect(pageRes.status).toBe(200);
            const htmlBody = await pageRes.text();
            const tokenMatch =
              /name="linger-offline-token"\s+content="([^"]+)"/u.exec(htmlBody);
            expect(tokenMatch).not.toBeNull();
            const validToken = tokenMatch![1]!;

            // Attack variant MUST return 403.
            let attackReq: Request;
            if (attackKind === "wrong_method") {
              attackReq = new Request(
                `app://offline${actionPath}?token=${validToken}`,
                { method: "GET" },
              );
            } else if (attackKind === "bad_token") {
              attackReq = new Request(`app://offline${actionPath}`, {
                method: "POST",
                body: `token=${validToken.slice(0, -2)}zz`,
              });
            } else if (attackKind === "bad_origin") {
              attackReq = new Request(`app://offline${actionPath}`, {
                method: "POST",
                headers: { origin: "https://evil.example" },
                body: `token=${validToken}`,
              });
            } else if (attackKind === "bad_referer") {
              attackReq = new Request(`app://offline${actionPath}`, {
                method: "POST",
                headers: { referer: "https://evil.example/page" },
                body: `token=${validToken}`,
              });
            } else if (attackKind === "bad_fetch_mode") {
              attackReq = new Request(`app://offline${actionPath}`, {
                method: "POST",
                headers: { "sec-fetch-mode": "cors" },
                body: `token=${validToken}`,
              });
            } else if (attackKind === "bad_fetch_dest") {
              attackReq = new Request(`app://offline${actionPath}`, {
                method: "POST",
                headers: { "sec-fetch-dest": "empty" },
                body: `token=${validToken}`,
              });
            } else {
              attackReq = new Request(`app://offline${actionPath}`, {
                method: "POST",
                body: `token=${validToken}&pad=${"a".repeat(5000)}`,
              });
            }
            const attackRes = await appHandler!(attackReq);
            expect(attackRes.status).toBe(403);

            // Genuine POST from app://offline with valid token succeeds with 204.
            const okRes = await appHandler!(
              new Request(`app://offline${actionPath}`, {
                method: "POST",
                headers: {
                  origin: "app://offline",
                  referer: "app://offline/",
                  "sec-fetch-mode": "navigate",
                  "sec-fetch-dest": "document",
                },
                body: `token=${validToken}`,
              }),
            );
            expect(okRes.status).toBe(204);

            // Destroyed BaseWindow & WebContents guard: emitting language.changed or calling hide/stop never throws!
            const win = state.baseWindows[0]!;
            win.destroyed = true;
            for (const v of state.views) v.webContents.destroyed = true;
            expect(() =>
              host.ctx.bus.emit("language.changed", "zh-CN"),
            ).not.toThrow();
            expect(() => wm.hide()).not.toThrow();
          } finally {
            await host.stop("quit");
          }
        },
      ),
      { numRuns: 14 },
    );
  });
});

describe("SetupWindow scoped cookie watch, GlobalShortcut validation, and QuickNote conflict/queue invariants [ad100a0b6, eae1b7708, b03a22904]", () => {
  beforeEach(() => {
    state.reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("scopes SetupWindow cookie watch to visible state and matching target origins only [ad100a0b6]", async () => {
    const unrelatedDomainArb = fc.constantFrom(
      "evil.example.com",
      ".other.org",
      "not-hub.example",
      "hub.example.evil.com",
    );

    await fc.assert(
      fc.asyncProperty(unrelatedDomainArb, async (unrelatedDomain) => {
        state.reset();
        vi.useFakeTimers();
        let signedInCalls = 0;
        const language = new LanguageModule({ systemLanguages: () => ["en"] });
        const setupWin = new SetupWindowModule({
          preload: "/setup-preload.js",
          version: "1.0.0",
          defaultDisplayName: "Mac",
          show: false,
          loginItem: { get: () => false, set: () => {} },
        });
        const host = testHost(
          [
            stubModule("Config"),
            language,
            Object.assign(stubModule("Diagnostics"), {
              uploadUrl: () => undefined,
              sender: { state: () => ({ kind: "idle" }) },
            }),
            Object.assign(stubModule("Enrollment"), {
              signedIn: async () => {
                signedInCalls += 1;
                return false;
              },
            }),
            Object.assign(stubModule("LocalServer"), {
              account: async () => undefined,
              inspect: () => {},
              recheck: () => {},
              cancelPrestage: () => {},
              status: () => ({
                phase: "idle",
                localModels: { state: "unchecked" },
                location: {
                  path: "/tmp/linger",
                  freeBytes: 10_000_000_000,
                  fits: true,
                  customized: false,
                },
              }),
              refreshLocationSpace: async () => {},
            }),
            Object.assign(stubModule("PowerGuard"), { alwaysOn: () => false }),
            Object.assign(stubModule("WindowManager"), {
              show: () => {},
              window: () => undefined,
            }),
            stubModule("WorkspaceGrants"),
            setupWin,
          ],
          { serverUrl: "http://hub.example:8080" },
        );
        await host.start();
        try {
          // While hidden (show: false), cookie listener must NOT even be attached!
          expect(state.cookies.listenerCount("changed")).toBe(0);

          setupWin.show();
          expect(state.cookies.listenerCount("changed")).toBe(1);

          // Unrelated domain cookie -> ignored.
          state.cookies.emit(
            "changed",
            {},
            { domain: unrelatedDomain, secure: false },
            "explicit",
          );
          // cause === "overwrite" -> ignored.
          state.cookies.emit(
            "changed",
            {},
            { domain: "hub.example", secure: false },
            "overwrite",
          );
          // secure cookie on non-loopback http:// -> ignored.
          state.cookies.emit(
            "changed",
            {},
            { domain: "hub.example", secure: true },
            "explicit",
          );
          await vi.advanceTimersByTimeAsync(250);
          expect(signedInCalls).toBe(0);

          // Matching domain cookie -> triggers debounced signedIn refresh.
          state.cookies.emit(
            "changed",
            {},
            { domain: ".hub.example", secure: false },
            "explicit",
          );
          await vi.advanceTimersByTimeAsync(250);
          expect(signedInCalls).toBe(1);

          // Closing setup window detaches cookie listener cleanly.
          state.browserWindows[0]!.close();
          expect(state.cookies.listenerCount("changed")).toBe(0);
        } finally {
          await host.stop("quit");
          vi.useRealTimers();
        }
      }),
      { numRuns: 8 },
    );
  });

  it("validates global accelerators against bare keys, Shift-only, duplicates, whitespace, and reports conflicts [eae1b7708]", async () => {
    const primaryModArb = fc.constantFrom(
      "CommandOrControl",
      "CmdOrCtrl",
      "Alt",
      "Control",
      "Command",
      "Super",
    );
    const keyArb = fc.constantFrom(
      "A",
      "K",
      "9",
      "F1",
      "F12",
      "Space",
      "Enter",
    );

    fc.assert(
      fc.property(
        primaryModArb,
        fc.boolean(),
        keyArb,
        (mod, withShift, key) => {
          const valid = withShift ? `${mod}+Shift+${key}` : `${mod}+${key}`;
          expect(isValidGlobalAccelerator(valid)).toBe(true);
          // Bare key or Shift-only key must be rejected.
          expect(isValidGlobalAccelerator(key)).toBe(false);
          expect(isValidGlobalAccelerator(`Shift+${key}`)).toBe(false);
          // Duplicate modifier must be rejected.
          expect(isValidGlobalAccelerator(`${mod}+${mod}+${key}`)).toBe(false);
          // Embedded whitespace must be rejected.
          expect(isValidGlobalAccelerator(`${mod} + ${key}`)).toBe(false);
        },
      ),
      { numRuns: 80 },
    );

    const invalidArb = fc.constantFrom(
      "",
      "   ",
      "Shift+A",
      "A",
      "Ctrl+Ctrl+A",
      "UnknownMod+A",
      "CommandOrControl+NotAKey",
      "CommandOrControl+" + "A".repeat(60),
    );
    fc.assert(
      fc.property(invalidArb, (bad) => {
        expect(isValidGlobalAccelerator(bad)).toBe(false);
      }),
      { numRuns: 30 },
    );

    // GlobalShortcutModule conflict handling & invalid patch rejection.
    state.setRegisterResult(false);
    const shortcutMod = new GlobalShortcutModule();
    const host = testHost([
      stubModule("Config"),
      Object.assign(stubModule("QuickNote"), { show: () => {} }),
      shortcutMod,
    ]);
    await host.start();
    try {
      expect(shortcutMod.state().conflict).toBe(true);
      expect(shortcutMod.state().registered).toBe(false);
      expect(() => shortcutMod.update({ accelerator: "Shift+K" })).toThrow(
        /Invalid global shortcut/iu,
      );

      state.setRegisterResult(true);
      const updated = shortcutMod.update({ accelerator: "Alt+Shift+K" });
      expect(updated.registered).toBe(true);
      expect(updated.conflict).toBe(false);
    } finally {
      await host.stop("quit");
    }
  });

  it("enforces QuickNote 409 conflict retry cap (<=3), 20k length bound, FIFO queue, and reopen auto-close cancellation [eae1b7708, b03a22904]", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 5 }),
        fc.array(fc.stringMatching(/^[a-z0-9]{3,10}$/u), {
          minLength: 2,
          maxLength: 4,
        }),
        async (conflictCount, queuedNotes) => {
          state.reset();
          let putAttempts = 0;
          let serverText = "seed";
          let serverVer = 1;
          const savedTexts: string[] = [];

          vi.stubGlobal(
            "fetch",
            vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
              const rawUrl =
                typeof input === "string"
                  ? input
                  : input instanceof URL
                    ? input.toString()
                    : input.url;
              const u = new URL(rawUrl).pathname;
              if (init?.method === "PUT" && u.endsWith("/pocket-notes/today")) {
                putAttempts += 1;
                const rawBody =
                  typeof init.body === "string" ? init.body : "{}";
                const payload = JSON.parse(rawBody) as {
                  text: string;
                };
                if (putAttempts <= conflictCount) {
                  serverVer += 1;
                  serverText = `${serverText}\nremote-${putAttempts}`;
                  return new Response("conflict", { status: 409 });
                }
                serverVer += 1;
                serverText = payload.text;
                savedTexts.push(payload.text);
                return new Response(
                  JSON.stringify({
                    date: "2026-06-01",
                    updated_at: `v${serverVer}`,
                  }),
                  { status: 200 },
                );
              }
              return new Response(
                JSON.stringify({
                  today: "2026-06-01",
                  items: [
                    {
                      date: "2026-06-01",
                      text: serverText,
                      updated_at: `v${serverVer}`,
                    },
                  ],
                }),
                { status: 200 },
              );
            }),
          );

          const language = new LanguageModule({
            systemLanguages: () => ["en"],
          });
          const quickNote = new QuickNoteModule({
            preload: "/qn-preload.js",
            sessionCookie: async () => "sid=secret",
          });
          const host = testHost([stubModule("Config"), language, quickNote], {
            serverUrl: "https://hub.example",
            tenantId: "ten-1",
          });
          await host.start();
          try {
            quickNote.show();
            const win = state.browserWindows[0]!;
            const submit = state.ipcHandlers.get(QUICK_NOTE_IPC.submit)!;
            const validEvent = {
              sender: win.webContents,
              senderFrame: { url: "app://quick-note/" },
            };

            // 1) Over-length (>20,000) note is rejected immediately without network call.
            const tooBig = (await submit(validEvent, "x".repeat(20_001))) as {
              ok: boolean;
            };
            expect(tooBig.ok).toBe(false);
            expect(putAttempts).toBe(0);

            // 2) Conflict retries bounded at <= 3 retries (4 total PUT attempts).
            const firstRes = (await submit(validEvent, queuedNotes[0]!)) as {
              ok: boolean;
            };
            if (conflictCount <= 3) {
              expect(firstRes.ok).toBe(true);
              expect(putAttempts).toBe(conflictCount + 1);
            } else {
              expect(firstRes.ok).toBe(false);
              expect(putAttempts).toBe(4);
            }

            // 3) Reopening via show() cancels the auto-close timer.
            vi.useFakeTimers();
            putAttempts = 100; // no more conflicts
            const okSave = (await submit(validEvent, "keep-open")) as {
              ok: boolean;
            };
            expect(okSave.ok).toBe(true);
            quickNote.show();
            await vi.advanceTimersByTimeAsync(1_500);
            expect(win.close).not.toHaveBeenCalled();
            vi.useRealTimers();

            // 4) Concurrent submits serialize in strict FIFO order without dropping earlier notes.
            savedTexts.length = 0;
            const fifoResults = (await Promise.all(
              queuedNotes.map((n) => submit(validEvent, n)),
            )) as { ok: boolean }[];
            expect(fifoResults.every((r) => r.ok)).toBe(true);
            expect(savedTexts).toHaveLength(queuedNotes.length);
            const finalText = savedTexts[savedTexts.length - 1]!;
            let lastPos = -1;
            for (const n of queuedNotes) {
              const idx = finalText.indexOf(n, lastPos + 1);
              expect(idx).toBeGreaterThan(lastPos);
              lastPos = idx;
            }
          } finally {
            await host.stop("quit");
            vi.unstubAllGlobals();
          }
        },
      ),
      { numRuns: 10 },
    );
  });
});
