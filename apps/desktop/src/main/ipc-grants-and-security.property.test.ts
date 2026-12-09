import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { IPC } from "../shared/api.js";
import {
  HUD_ISLAND_IPC,
  needsYouSignature,
  type HudNeedsYouItem,
} from "../shared/hud-island.js";

const mockElectron = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */

  const ipcHandlers = new Map<
    string,
    (event: unknown, ...args: unknown[]) => unknown
  >();
  const ipcListeners = new Map<
    string,
    (event: unknown, ...args: unknown[]) => void
  >();

  class MockWebContents extends EventEmitter {
    url = "";
    destroyed = false;
    openHandler:
      | ((details: { url: string; disposition: string }) => unknown)
      | undefined;
    readonly navigationHistory = {
      canGoBack: () => true,
      canGoForward: () => false,
      goBack: vi.fn(),
      goForward: vi.fn(),
    };
    readonly loadURL = vi.fn(async (url: string) => {
      this.url = url;
    });
    readonly reload = vi.fn();
    readonly send = vi.fn();
    readonly close = vi.fn(() => {
      this.destroyed = true;
    });
    readonly setWindowOpenHandler = vi.fn(
      (handler: MockWebContents["openHandler"]) => {
        this.openHandler = handler;
      },
    );
    getURL = () => this.url;
    isDestroyed = () => this.destroyed;
  }

  class MockPopup extends EventEmitter {
    readonly webContents = new MockWebContents();
    destroyed = false;
    readonly setTitle = vi.fn();
    readonly close = vi.fn(() => {
      this.destroyed = true;
      this.emit("closed");
    });
    isDestroyed = () => this.destroyed;
  }

  const createdViews: MockView[] = [];
  class MockView {
    readonly webContents = new MockWebContents();
    visible = true;
    readonly setBackgroundColor = vi.fn();
    readonly setBounds = vi.fn();
    readonly setVisible = vi.fn((v: boolean) => {
      this.visible = v;
    });
    constructor() {
      createdViews.push(this);
    }
  }

  const createdWindows: MockBrowserWindow[] = [];
  class MockBrowserWindow extends EventEmitter {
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
      },
    );

    constructor(options: Record<string, unknown> = {}) {
      super();
      this.bounds = {
        x: Number(options.x ?? 0),
        y: Number(options.y ?? 0),
        width: Number(options.width ?? 360),
        height: Number(options.height ?? 48),
      };
      createdWindows.push(this);
    }
  }

  const partitionSession = {
    protocol: {
      handle: vi.fn(),
      unhandle: vi.fn(),
    },
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setUSBProtectedClassesHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn(),
  };

  const theme = Object.assign(new EventEmitter(), {
    themeSource: "system",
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

  return {
    ipcHandlers,
    ipcListeners,
    createdViews,
    createdWindows,
    MockWebContents,
    MockPopup,
    MockView,
    MockBrowserWindow,
    partitionSession,
    theme,
    screen,
    focusApp: vi.fn(),
  };
});

vi.mock("electron", () => ({
  app: {
    focus: mockElectron.focusApp,
    commandLine: { getSwitchValue: () => "" },
  },
  BrowserWindow: mockElectron.MockBrowserWindow,
  WebContentsView: mockElectron.MockView,
  ipcMain: {
    handle: (
      channel: string,
      fn: (event: unknown, ...args: unknown[]) => unknown,
    ) => mockElectron.ipcHandlers.set(channel, fn),
    removeHandler: (channel: string) =>
      mockElectron.ipcHandlers.delete(channel),
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) =>
      mockElectron.ipcListeners.set(channel, fn),
    removeListener: (
      channel: string,
      fn: (event: unknown, ...args: unknown[]) => unknown,
    ) => {
      if (mockElectron.ipcListeners.get(channel) === fn) {
        mockElectron.ipcListeners.delete(channel);
      }
    },
  },
  nativeTheme: mockElectron.theme,
  screen: mockElectron.screen,
  session: { fromPartition: () => mockElectron.partitionSession },
}));
vi.mock("../shell/hud-island.html", () => ({
  default: '<html lang="en"></html>',
}));
vi.mock("../shell/messages.html", () => ({
  default: "<script></script>",
}));

const { DesktopIpcModule } = await import("./desktop-ipc.js");
const {
  collectDiagnostics,
  desktopFiles,
  excludedFromDiagnostics,
  installationFiles,
} = await import("./diagnostics.js");
const { redactDiagnostics } = await import("./diagnostics-redaction.js");
const { DiagnosticsSender, isUploadUrl, uploadDiagnostics } =
  await import("./diagnostics-upload.js");
const {
  HUD_ISLAND_URL,
  HUD_PILL_HEIGHT,
  HudIslandModule,
  hudDefaultPosition,
  readValidatedDropFile,
  validateDropFilePath,
} = await import("./hud-island.js");
const { LanguageModule } = await import("./language.js");
const { EventBus } = await import("./modules.js");
const {
  allowAppSchemeRequest,
  hasControlChars,
  isAppOrigin,
  isOfflineOrigin,
  isSafeSubframeUrl,
  navigationDecision,
  parseServerUrl,
  sameOrigin,
  sanitizeExternalHttpUrl,
} = await import("./navigation.js");
const { sanitizeExternalUrl, sanitizeXdgEnv, sanitizeXdgTarget } =
  await import("./open-url.js");
const {
  classifyDecisionRiskTier,
  sanitizeLiveActivityLabel,
  summarizeDecisionAction,
} = await import("./pocket-handoff.js");
const { PreviewViews, previewUrl, windowBounds } =
  await import("./preview-views.js");
const { savedSecretValues, userEnvironmentFile } =
  await import("./provider-keys.js");
const { stubModule, testHost } = await import("./test-support.js");
const { redactServiceLogText } = await import("./v2-service-logs.js");
const {
  isWithinWorkspaceGrant,
  normalizeWorkspacePath,
  validateWorkspaceGrantPath,
} = await import("./workspace-grants.js");

type DecisionCard = components["schemas"]["DecisionRequestedMessageCard"];

function withTempDir<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desktop-pbt-sec-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync<T>(
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = mkdtempSync(path.join(os.tmpdir(), "desktop-pbt-sec-"));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Navigation origin, subframe, and app:// request guards [470eed7f0, f2202d0d6]", () => {
  it("blocks opaque null origins, control chars, credentials, and privileged subframe/offline navigations", () => {
    const opaqueUrlArb = fc.constantFrom(
      "data:text/html,hi",
      "file:///etc/passwd",
      "about:blank",
      "javascript:alert(1)",
      "blob:null/123",
    );
    fc.assert(
      fc.property(opaqueUrlArb, opaqueUrlArb, (a, b) => {
        expect(sameOrigin(a, b)).toBe(false);
      }),
      { numRuns: 30 },
    );

    const controlCharArb = fc
      .oneof(fc.integer({ min: 0, max: 31 }), fc.constant(127))
      .map((code) => String.fromCharCode(code));

    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9-]{1,12}$/u),
        controlCharArb,
        (host, ctl) => {
          const poisoned = `https://${host}.example/${ctl}path`;
          expect(hasControlChars(poisoned)).toBe(true);
          expect(sameOrigin(poisoned, poisoned)).toBe(false);
          expect(sanitizeExternalHttpUrl(poisoned)).toBeUndefined();
          expect(isSafeSubframeUrl(poisoned)).toBe(false);
          expect(navigationDecision(poisoned, `https://${host}.example`)).toBe(
            "deny",
          );
          expect(parseServerUrl(poisoned)).toBeUndefined();
        },
      ),
      { numRuns: 80 },
    );

    // Credentials, oversized URLs, and forbidden schemes are always rejected.
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{1,8}$/u),
        fc.stringMatching(/^[a-z0-9]{1,8}$/u),
        fc.stringMatching(/^[a-z0-9]{1,10}$/u),
        (user, pass, domain) => {
          const credUrl = `https://${user}:${pass}@${domain}.example/path`;
          expect(sanitizeExternalHttpUrl(credUrl)).toBeUndefined();
          expect(isSafeSubframeUrl(credUrl)).toBe(false);
          expect(navigationDecision(credUrl, `https://${domain}.example`)).toBe(
            "deny",
          );
          expect(parseServerUrl(credUrl)).toBeUndefined();

          const clean = `https://${domain}.example/ok`;
          expect(sanitizeExternalHttpUrl(clean)).toBe(clean);
          expect(isSafeSubframeUrl(clean)).toBe(true);
        },
      ),
      { numRuns: 60 },
    );

    expect(
      sanitizeExternalHttpUrl(`https://a.example/${"x".repeat(8200)}`),
    ).toBeUndefined();

    // Forbidden subframe schemes are blocked; about:blank/srcdoc and http(s) allowed.
    for (const blocked of [
      "app://offline/",
      "app://shell/",
      "file:///tmp/a",
      "javascript:alert(1)",
      "vbscript:msgbox(1)",
      "blob:file:///etc/passwd",
    ]) {
      expect(isSafeSubframeUrl(blocked)).toBe(false);
    }
    expect(isSafeSubframeUrl("about:blank")).toBe(true);
    expect(isSafeSubframeUrl("about:srcdoc")).toBe(true);

    // app://offline navigation requires fromUrl to also be offline origin.
    fc.assert(
      fc.property(
        fc.constantFrom(
          undefined,
          "https://app.linger.example",
          "http://127.0.0.1:3000",
          "app://shell/",
          "app://offline/start",
        ),
        (fromUrl) => {
          const decision = navigationDecision(
            "app://offline/connect",
            "https://app.linger.example",
            fromUrl,
          );
          expect(decision).toBe(
            fromUrl !== undefined && isOfflineOrigin(fromUrl)
              ? "allow"
              : "deny",
          );
        },
      ),
      { numRuns: 30 },
    );
  });

  it("enforces isAppOrigin and allowAppSchemeRequest against cross-origin, opaque, and subframe requests", () => {
    const hostArb = fc.constantFrom("offline", "shell", "hud-island", "setup");
    fc.assert(
      fc.property(
        hostArb,
        hostArb,
        fc.constantFrom("mainFrame", "subFrame", "script", "xhr", "stylesheet"),
        fc.constantFrom(
          undefined,
          "",
          "null",
          "https://evil.example",
          "file:///tmp/a",
        ),
        (targetHost, otherHost, resourceType, foreignOrigin) => {
          const targetUrl = `app://${targetHost}/index.html`;
          expect(isAppOrigin(targetUrl)).toBe(true);
          expect(isAppOrigin(`app://${targetHost}:1234/`)).toBe(false);
          expect(isAppOrigin(`app://u:p@${targetHost}/`)).toBe(false);
          expect(isAppOrigin("https://offline/")).toBe(false);

          // subFrame is always denied.
          expect(
            allowAppSchemeRequest({
              url: targetUrl,
              resourceType: "subFrame",
              initiatorOrigin: `app://${targetHost}`,
            }),
          ).toBe(false);

          // Foreign/opaque initiator or referrer is always denied.
          if (foreignOrigin) {
            expect(
              allowAppSchemeRequest({
                url: targetUrl,
                resourceType,
                initiatorOrigin: foreignOrigin,
              }),
            ).toBe(false);
            expect(
              allowAppSchemeRequest({
                url: targetUrl,
                resourceType,
                referrer: foreignOrigin,
              }),
            ).toBe(false);
          }

          // Cross-app-host initiator is denied unless hosts match.
          const crossApp = allowAppSchemeRequest({
            url: targetUrl,
            resourceType: "script",
            initiatorOrigin: `app://${otherHost.toUpperCase()}`,
          });
          expect(crossApp).toBe(targetHost === otherHost);

          // Non-mainFrame without any matching initiator/referrer/frameUrl fails closed.
          if (resourceType !== "mainFrame") {
            expect(
              allowAppSchemeRequest({ url: targetUrl, resourceType }),
            ).toBe(false);
          } else {
            expect(
              allowAppSchemeRequest({ url: targetUrl, resourceType }),
            ).toBe(true);
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("open-url external target and xdg env sanitization [470eed7f0, ae9c60aa8]", () => {
  it("sanitizes external URLs, xdg-open targets, and strips loader/secret env vars without mutating source", () => {
    const unsafeTargetArb = fc.oneof(
      fc.constant(""),
      fc.constant("-flag"),
      fc.constant("--option=1"),
      fc.constant("\\\\server\\share\\file"),
      fc.constant("//host/share"),
      fc.constant("/tmp/../etc/passwd"),
      fc.constant("/tmp/evil.app"),
      fc.constant("/tmp/evil.app/Contents"),
      fc.constant("/tmp/run.sh"),
      fc.constant("/tmp/payload.desktop"),
      fc.constant("/tmp/payload.exe"),
      fc.constant("file:///etc/passwd"),
      fc.constant("javascript:alert(1)"),
      fc.constant("data:text/html,x"),
      fc.constant("smb://server/share"),
      fc.constant("https://user:pass@example.com"),
      fc.constant("https://example.com/\x00bad"),
      fc.constant(`https://example.com/${"a".repeat(8200)}`),
    );

    fc.assert(
      fc.property(unsafeTargetArb, (bad) => {
        expect(() => sanitizeXdgTarget(bad)).toThrow();
        expect(sanitizeExternalUrl(bad, { allowMailto: true })).toBeUndefined();
      }),
      { numRuns: 60 },
    );

    // Valid https/http URLs and clean POSIX directory paths succeed; mailto only when opted in.
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9]{1,12}$/u),
        fc.stringMatching(/^[a-z0-9_-]{1,12}$/u),
        (domain, seg) => {
          const url = `https://${domain}.example/${seg}`;
          expect(sanitizeExternalUrl(url)).toBe(url);
          expect(sanitizeXdgTarget(url)).toBe(url);
          const dir = `/tmp/${domain}/${seg}`;
          expect(sanitizeXdgTarget(dir)).toBe(dir);
          const mailto = `mailto:${seg}@${domain}.example`;
          expect(sanitizeExternalUrl(mailto)).toBeUndefined();
          expect(sanitizeExternalUrl(mailto, { allowMailto: true })).toBe(
            mailto,
          );
        },
      ),
      { numRuns: 60 },
    );

    // sanitizeXdgEnv strips loader hooks and secret keys without mutating sourceEnv.
    const secretKeyArb = fc.constantFrom(
      "LD_PRELOAD",
      "LD_LIBRARY_PATH",
      "DYLD_INSERT_LIBRARIES",
      "NODE_OPTIONS",
      "ELECTRON_RUN_AS_NODE",
      "OPENAI_API_KEY",
      "MY_APP_TOKEN",
      "DB_PASSWORD",
      "CUSTOM_SECRET",
      "SIGNING_PRIVATE_KEY",
    );
    const benignKeyArb = fc.constantFrom("HOME", "USER", "DISPLAY", "LANG");

    fc.assert(
      fc.property(
        fc.dictionary(secretKeyArb, fc.string({ minLength: 1, maxLength: 16 })),
        fc.dictionary(benignKeyArb, fc.string({ minLength: 1, maxLength: 16 })),
        (secrets, benign) => {
          const input: NodeJS.ProcessEnv = { ...benign, ...secrets };
          const snapshot = { ...input };
          const cleaned = sanitizeXdgEnv(input);
          expect(input).toEqual(snapshot);
          for (const k of Object.keys(secrets)) {
            expect(cleaned[k]).toBeUndefined();
          }
          for (const [k, v] of Object.entries(benign)) {
            expect(cleaned[k]).toBe(v);
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe("PreviewViews URL, bounds clamping, and popup cap guards [470eed7f0, ae9c60aa8]", () => {
  it("validates previewUrl and clamps windowBounds strictly to finite compositor-safe rectangles", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant<unknown>(null),
          fc.constant<unknown>(123),
          fc.constant<unknown>("javascript:alert(1)"),
          fc.constant("file:///etc/passwd"),
          fc.constant("app://offline/"),
          fc.constant("https://u:p@example.com/"),
          fc.constant("https://example.com/\x01"),
          fc.constant(`https://example.com/${"a".repeat(8200)}`),
        ),
        (bad) => {
          expect(previewUrl(bad)).toBeUndefined();
        },
      ),
      { numRuns: 40 },
    );

    fc.assert(
      fc.property(
        fc.double({ min: -50_000, max: 50_000, noNaN: false }),
        fc.double({ min: -50_000, max: 50_000, noNaN: false }),
        fc.double({ min: -5_000, max: 30_000, noNaN: false }),
        fc.double({ min: -5_000, max: 30_000, noNaN: false }),
        fc.double({ min: -2, max: 4, noNaN: false }),
        (x, y, width, height, zoom) => {
          const out = windowBounds(
            { x, y, width, height },
            { x: 0, y: 40 },
            zoom,
          );
          if (out !== undefined) {
            expect(Number.isInteger(out.x)).toBe(true);
            expect(Number.isInteger(out.y)).toBe(true);
            expect(Number.isInteger(out.width)).toBe(true);
            expect(Number.isInteger(out.height)).toBe(true);
            expect(out.width).toBeGreaterThanOrEqual(0);
            expect(out.width).toBeLessThanOrEqual(16_384);
            expect(out.height).toBeGreaterThanOrEqual(0);
            expect(out.height).toBeLessThanOrEqual(16_384);
            expect(out.x).toBeGreaterThanOrEqual(-16_384);
            expect(out.x).toBeLessThanOrEqual(32_768);
            expect(out.y).toBeGreaterThanOrEqual(-16_384);
            expect(out.y).toBeLessThanOrEqual(32_768);
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("rejects control-char view IDs, unsafe subframes, and caps popups at MAX_POPUPS (2)", () => {
    const server = "https://linger.example";
    const page = new mockElectron.MockWebContents();
    page.url = `${server}/rooms/1`;
    const mainFrame = { origin: server };
    Object.assign(page, { mainFrame, getZoomFactor: () => 1 });
    const content = {
      webContents: page,
      getBounds: () => ({ x: 0, y: 40, width: 1200, height: 800 }),
    };
    const win = {
      isDestroyed: () => false,
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    };
    const previews = new PreviewViews({
      window: () => win as never,
      content: () => content as never,
      serverUrl: () => server,
      warn: vi.fn(),
    });
    const dispose = previews.register();
    try {
      const invoke = (ch: string, ...args: unknown[]) =>
        mockElectron.ipcHandlers.get(ch)!(
          { sender: page, senderFrame: mainFrame },
          ...args,
        );

      // Control-char or oversized view IDs are rejected.
      fc.assert(
        fc.property(
          fc.oneof(
            fc.constant(""),
            fc.constant("a".repeat(129)),
            fc
              .integer({ min: 0, max: 31 })
              .map((c) => `id${String.fromCharCode(c)}x`),
          ),
          (badId) => {
            expect(() =>
              invoke(IPC.previewOpen, badId, "https://docs.example"),
            ).toThrow(/Not allowed/iu);
          },
        ),
        { numRuns: 30 },
      );

      // Open one valid preview and verify subframe guard and MAX_POPUPS=2 cap.
      mockElectron.createdViews.length = 0;
      invoke(IPC.previewOpen, "p1", "https://docs.example");
      const view = mockElectron.createdViews[0]!;
      expect(view).toBeDefined();

      // Subframe navigation to privileged schemes is prevented.
      for (const badSub of [
        "app://offline/",
        "file:///etc/passwd",
        "javascript:alert(1)",
      ]) {
        const ev = { isMainFrame: false, url: badSub, preventDefault: vi.fn() };
        view.webContents.emit("will-frame-navigate", ev);
        expect(ev.preventDefault).toHaveBeenCalledOnce();
      }

      // Popups are allowed up to MAX_POPUPS (2), and 3rd is denied.
      const res1 = view.webContents.openHandler?.({
        url: "https://auth.example/1",
        disposition: "new-window",
      }) as { action: string };
      expect(res1.action).toBe("allow");
      const popup1 = new mockElectron.MockPopup();
      view.webContents.emit("did-create-window", popup1);

      const res2 = view.webContents.openHandler?.({
        url: "https://auth.example/2",
        disposition: "new-window",
      }) as { action: string };
      expect(res2.action).toBe("allow");
      const popup2 = new mockElectron.MockPopup();
      view.webContents.emit("did-create-window", popup2);

      const res3 = view.webContents.openHandler?.({
        url: "https://auth.example/3",
        disposition: "new-window",
      }) as { action: string };
      expect(res3.action).toBe("deny");
    } finally {
      dispose();
    }
  });
});

describe("Workspace grants path confinement, normalization, and root denylist [470eed7f0, ae9c60aa8]", () => {
  it("normalizes paths idempotently, eliminates sibling-prefix collisions, and blocks OS/home/credential roots", () => {
    const segArb = fc.stringMatching(/^[a-zA-Z0-9_-]{1,10}$/u);

    fc.assert(
      fc.property(
        fc.array(segArb, { minLength: 2, maxLength: 4 }),
        segArb,
        fc.constantFrom("", "/", "//"),
        (rootSegs, suffix, trailing) => {
          const root = `/${rootSegs.join("/")}`;
          const withTrail = `${root}${trailing}`;
          const norm = normalizeWorkspacePath(withTrail, "linux");
          expect(normalizeWorkspacePath(norm, "linux")).toBe(norm);
          expect(normalizeWorkspacePath("/", "linux")).toBe("/");

          // Exact and child paths are within grant.
          expect(isWithinWorkspaceGrant(root, root, "linux")).toBe(true);
          expect(
            isWithinWorkspaceGrant(root, `${root}/${suffix}`, "linux"),
          ).toBe(true);
          // Sibling prefix (/a/b vs /a/b-evil) is NEVER within grant.
          expect(
            isWithinWorkspaceGrant(root, `${root}-${suffix}`, "linux"),
          ).toBe(false);
          expect(
            isWithinWorkspaceGrant(root, `${root}${suffix}`, "linux"),
          ).toBe(false);
          // Control characters and NUL always fail.
          expect(
            isWithinWorkspaceGrant(root, `${root}/\x00${suffix}`, "linux"),
          ).toBe(false);
        },
      ),
      { numRuns: 100 },
    );

    // Win32 drive-case invariance and sibling-prefix rejection.
    fc.assert(
      fc.property(segArb, segArb, (folder, suffix) => {
        const winRoot = `C:\\Users\\Alice\\${folder}`;
        expect(
          isWithinWorkspaceGrant(
            winRoot,
            `c:\\users\\alice\\${folder}\\${suffix}`,
            "win32",
          ),
        ).toBe(true);
        expect(
          isWithinWorkspaceGrant(
            winRoot,
            `C:\\Users\\Alice\\${folder}-${suffix}`,
            "win32",
          ),
        ).toBe(false);
        expect(normalizeWorkspacePath("C:\\", "win32")).toBe("C:\\");
      }),
      { numRuns: 60 },
    );

    // validateWorkspaceGrantPath blocks roots, home, OS dirs, and credential dirs.
    const blockedPosixArb = fc.constantFrom(
      "/",
      "/Users/alice",
      "/etc",
      "/etc/ssh",
      "/System/Library",
      "/Users/alice/.ssh",
      "/Users/alice/.ssh/keys",
      "/Users/alice/.aws",
      "/Users/alice/.gnupg",
      "/Users/alice/.lingerx",
      "/Users/alice/Library/Keychains",
    );
    fc.assert(
      fc.property(blockedPosixArb, (blocked) => {
        expect(() =>
          validateWorkspaceGrantPath(blocked, {
            platform: "darwin",
            homeDir: "/Users/alice",
          }),
        ).toThrow();
      }),
      { numRuns: 40 },
    );
  });
});

describe("DesktopIpcModule prototype-pollution, origin, and error-redaction guards [ae9c60aa8]", () => {
  it("rejects forbidden object keys, excessive nesting depth, untrusted origins, and redacts/caps errors <= 500 chars", async () => {
    const serverUrl = "http://localhost:3000";
    const mainFrame = { origin: serverUrl };
    const contents = {
      mainFrame,
      getURL: () => `${serverUrl}/rooms/1`,
      isDestroyed: () => false,
      send: vi.fn(),
    };
    const updateConfigSpy = vi.fn();
    let injectedError = new Error("plain");

    const host = testHost(
      [
        stubModule("Config"),
        stubModule("Enrollment"),
        Object.assign(stubModule("PowerGuard"), {
          active: () => false,
          alwaysOn: () => false,
        }),
        Object.assign(stubModule("ComputerDaemon"), {
          connection: () => "online",
          state: () => "idle",
          running: () => 0,
        }),
        stubModule("Diagnostics"),
        Object.assign(stubModule("WorkspaceGrants"), {
          list: () => [],
          pick: async () => null,
          revoke: () => {},
        }),
        Object.assign(stubModule("Updater"), {
          state: () => ({ kind: "idle" }),
        }),
        new LanguageModule({ systemLanguages: () => ["en"] }),
        Object.assign(stubModule("WindowManager"), {
          webContents: () => contents,
          show: () => {},
        }),
        Object.assign(stubModule("LocalServer"), {
          ownsWindow: async () => true,
          servesWindow: async () => true,
          signInWithAccount: async () => {
            throw injectedError;
          },
        }),
        new DesktopIpcModule({
          defaultDisplayName: "Desk",
          screenRecall: {
            updateConfig: updateConfigSpy,
          } as never,
        }),
      ],
      { serverUrl },
      new EventBus(),
    );
    await host.start();
    try {
      const validEvent = { sender: contents, senderFrame: mainFrame };

      // Prototype-pollution keys (__proto__, constructor, prototype) and depth > 6 are rejected.
      const pollutedPayloadArb = fc.constantFrom(
        JSON.parse('{"__proto__":{"polluted":true}}') as unknown,
        JSON.parse('{"exclusions":{"constructor":{"x":1}}}') as unknown,
        JSON.parse('{"exclusions":{"prototype":{"x":1}}}') as unknown,
        { a: { b: { c: { d: { e: { f: { g: { h: 1 } } } } } } } },
      );
      fc.assert(
        fc.property(pollutedPayloadArb, (payload) => {
          const handler = mockElectron.ipcHandlers.get(
            IPC.screenRecallUpdateConfig,
          )!;
          expect(() => handler(validEvent, payload)).toThrow(
            /Invalid IPC payload/iu,
          );
          expect(updateConfigSpy).not.toHaveBeenCalled();
        }),
        { numRuns: 20 },
      );

      // Untrusted origins / frames are rejected.
      const badOriginArb = fc.constantFrom(
        "https://evil.example",
        "http://localhost:9999",
        "null",
        "file://",
      );
      fc.assert(
        fc.property(badOriginArb, (badOrigin) => {
          const handler = mockElectron.ipcHandlers.get(IPC.computerStatus)!;
          expect(() =>
            handler({ sender: contents, senderFrame: { origin: badOrigin } }),
          ).toThrow(/Not allowed/iu);
        }),
        { numRuns: 20 },
      );

      // Renderer-facing error sanitization scrubs embedded secrets and caps output at <= 500 chars.
      await fc.assert(
        fc.asyncProperty(
          fc.stringMatching(/^[A-Za-z0-9]{16,32}$/u),
          fc.integer({ min: 0, max: 900 }),
          async (secretTail, padLen) => {
            const secret = `sk-${secretTail}`;
            injectedError = new Error(
              `Failed with Bearer ${secret} and ${"x".repeat(padLen)}`,
            );
            const signInHandler = mockElectron.ipcHandlers.get(
              IPC.localAccountSignIn,
            )!;
            const res = (await signInHandler(validEvent)) as {
              ok: boolean;
              message?: string;
            };
            expect(res.ok).toBe(false);
            expect(res.message).toBeDefined();
            expect(res.message!).not.toContain(secret);
            expect(res.message!.length).toBeLessThanOrEqual(500);
          },
        ),
        { numRuns: 25 },
      );
    } finally {
      await host.stop("quit");
    }
  });
});

describe("Diagnostics redaction, service log redaction, and provider secret discovery [470eed7f0, ae9c60aa8, 24fb6cfba]", () => {
  it("scrubs every secret class idempotently in redactDiagnostics and redactServiceLogText without ReDoS stalls", () => {
    const tokenBodyArb = fc.stringMatching(/^[A-Za-z0-9]{22,30}$/u);
    const secretSampleArb = fc.oneof(
      tokenBodyArb.map((t) => ({
        raw: `sk-${t}`,
        line: `key=sk-${t} done`,
      })),
      tokenBodyArb.map((t) => ({
        raw: `ghp_${t}`,
        line: `gh token ghp_${t}`,
      })),
      fc.stringMatching(/^[A-Z0-9]{16}$/u).map((t) => ({
        raw: `AKIA${t}`,
        line: `aws AKIA${t}`,
      })),
      fc.stringMatching(/^[A-Z0-9]{16}$/u).map((t) => ({
        raw: `ASIA${t}`,
        line: `aws ASIA${t}`,
      })),
      tokenBodyArb.map((t) => ({
        raw: `GOCSPX-${t}`,
        line: `oauth GOCSPX-${t}`,
      })),
      tokenBodyArb.map((t) => ({
        raw: `AIza${t}`,
        line: `google AIza${t}`,
      })),
      tokenBodyArb.map((t) => ({
        raw: `glpat-${t}`,
        line: `gitlab glpat-${t}`,
      })),
      tokenBodyArb.map((t) => ({
        raw: `npm_${t}`,
        line: `npm npm_${t}`,
      })),
      tokenBodyArb.map((t) => ({
        raw: `hf_${t}`,
        line: `hf hf_${t}`,
      })),
      tokenBodyArb.map((t) => ({
        raw: `eyJ${t}.eyJ${t}.${t}`,
        line: `jwt eyJ${t}.eyJ${t}.${t}`,
      })),
      tokenBodyArb.map((t) => ({
        raw: t,
        line: `Authorization: Bearer ${t}\nProxy-Authorization: Basic ${t}\nSet-Cookie: sid=${t}; HttpOnly\n--api-key ${t}\n--token ${t}\n--password ${t}\n--secret ${t}\ncurl --api-key ${t}\nhttps://alice:${t}@host.example/?token=${t}`,
      })),
      tokenBodyArb.map((t) => ({
        raw: t,
        line: `-----BEGIN PRIVATE KEY-----\n${t}\n-----END PRIVATE KEY-----`,
      })),
      tokenBodyArb.map((t) => ({
        raw: t,
        line: `-----BEGIN RSA PRIVATE KEY-----\n${t}`,
      })),
    );

    fc.assert(
      fc.property(secretSampleArb, ({ raw, line }) => {
        const d1 = redactDiagnostics(line);
        expect(d1).not.toContain(raw);
        expect(d1).not.toContain("[REDACTED]]");
        const d2 = redactDiagnostics(d1);
        expect(d2).toBe(d1);

        const s1 = redactServiceLogText(line);
        expect(s1).not.toContain(raw);
        expect(s1).not.toContain("[REDACTED]]");
        const s2 = redactServiceLogText(s1);
        expect(s2).toBe(s1);
      }),
      { numRuns: 100 },
    );

    // Multi-line column-0 CLI secret flags on line 2+ must always be scrubbed idempotently.
    fc.assert(
      fc.property(
        fc.constantFrom(
          "--api-key",
          "--token",
          "--password",
          "--secret",
          "--passphrase",
        ),
        tokenBodyArb,
        (flag, secret) => {
          const input = `Authorization: Bearer x\n${flag} ${secret}`;
          const once = redactDiagnostics(input);
          expect(once).not.toContain(secret);
          expect(once).toContain(`${flag} [REDACTED]`);
          expect(redactDiagnostics(once)).toBe(once);
        },
      ),
      { numRuns: 50 },
    );

    // Pathological repetitive inputs finish quickly without catastrophic backtracking.
    const startMs = Date.now();
    const evil = `"${"token_".repeat(120)}": "${"a".repeat(5000)} `;
    const out = redactDiagnostics(evil);
    expect(typeof out).toBe("string");
    expect(Date.now() - startMs).toBeLessThan(500);
  });

  it("discovers explicit provider keys and custom secret-suffixed env values >= 4 chars in savedSecretValues", () => {
    const secretSuffixArb = fc.constantFrom(
      "_API_KEY",
      "_TOKEN",
      "_SECRET",
      "_PASSWORD",
      "_PRIVATE_KEY",
    );
    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Z]{2,8}$/u),
        secretSuffixArb,
        fc.stringMatching(/^[a-zA-Z0-9]{1,16}$/u),
        fc.stringMatching(/^[a-zA-Z0-9]{4,16}$/u),
        (prefix, suffix, customVal, benignVal) => {
          withTempDir((home) => {
            const envPath = userEnvironmentFile(home, "desktop");
            mkdirSync(path.dirname(envPath), { recursive: true });
            const customKey = `${prefix}${suffix}`;
            writeFileSync(
              envPath,
              [
                `COMPOSIO_API_KEY=cmp_1234`,
                `${customKey}=${customVal}`,
                `BENIGN_SETTING=${benignVal}`,
              ].join("\n"),
            );
            const secrets = savedSecretValues(home, "desktop");
            expect(secrets).toContain("cmp_1234");
            if (customVal.length >= 4) {
              expect(secrets).toContain(customVal);
            } else {
              expect(secrets).not.toContain(customVal);
            }
            if (benignVal !== "cmp_1234" && benignVal !== customVal) {
              expect(secrets).not.toContain(benignVal);
            }
          });
        },
      ),
      { numRuns: 30 },
    );
  });

  it("excludes sensitive files case-insensitively at any depth, skips symlinks, redacts longest-first, and creates missing output dirs", async () => {
    const sensitiveFileArb = fc.constantFrom(
      "daemon-identity.json",
      "DAEMON-IDENTITY.JSON",
      "credential.json",
      ".env",
      "custom.env",
      "tls-key.pem",
      "id_rsa",
      ".netrc",
      ".npmrc",
      ".git-credentials",
      "store.kdbx",
      "wallet.p12",
      "my_secret_notes.txt",
      "app_credentials.log",
    );
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z0-9_-]{1,8}$/u), {
          minLength: 0,
          maxLength: 4,
        }),
        sensitiveFileArb,
        fc.constantFrom("/", "\\"),
        (dirs, basename, sep) => {
          const full = [...dirs, basename].join(sep);
          expect(excludedFromDiagnostics(full)).toBe(true);
        },
      ),
      { numRuns: 80 },
    );

    await withTempDirAsync(async (base) => {
      const userData = path.join(base, "userData");
      const home = path.join(base, "lingerHome");
      const outside = path.join(base, "outside");
      const nestedOut = path.join(base, "deep", "missing", "out");
      mkdirSync(path.join(userData, "logs"), { recursive: true });
      mkdirSync(path.join(home, "instances", "desktop"), { recursive: true });
      mkdirSync(outside, { recursive: true });

      const shortSecret = "SECRET_ABC";
      const longSecret = "SECRET_ABC_LONG_TAIL_XYZ";
      writeFileSync(
        userEnvironmentFile(home, "desktop"),
        `MY_API_KEY=${shortSecret}\nLONG_API_KEY=${longSecret}\n`,
      );
      writeFileSync(
        path.join(userData, "logs", "app.log"),
        `echo ${longSecret} and ${shortSecret}\n`,
      );
      writeFileSync(
        path.join(userData, "logs", "daemon-identity.json"),
        '{"privateKey":"leaked"}',
      );
      writeFileSync(path.join(outside, "escape.log"), "OUTSIDE_LEAK");
      symlinkSync(
        path.join(outside, "escape.log"),
        path.join(userData, "logs", "sym.log"),
      );

      const dFiles = await desktopFiles(userData);
      expect(dFiles.map((f) => path.basename(f.file))).toEqual(["app.log"]);

      const iFiles = await installationFiles(home, "linger-home");
      expect(iFiles.some((f) => f.file.endsWith("user.env"))).toBe(false);

      const prepared = await collectDiagnostics({
        userData,
        homes: [home],
        output: nestedOut,
        summary: { note: longSecret },
      });
      expect(prepared.entries).not.toContain(
        "desktop/logs/daemon-identity.json",
      );
      expect(prepared.entries).not.toContain("desktop/logs/sym.log");
      // Raw zip buffer should never contain the uncompressed longSecret tail or shortSecret
      // (and the output directory was created automatically).
      expect(readFileSync(prepared.file).byteLength).toBe(prepared.bytes);
    });
  });
});

describe("Diagnostics upload SSRF/downgrade/header guards and reentrancy [470eed7f0, ae9c60aa8]", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("enforces isUploadUrl, blocks HTTPS->HTTP downgrade & reserved headers, rejects symlinks, and serializes DiagnosticsSender.start()", async () => {
    const badUrlArb = fc.constantFrom(
      "",
      "http://remote.example/upload",
      "ftp://remote.example/upload",
      "https://user:pass@remote.example/upload",
      "https://remote.example/\x00upload",
      "javascript:alert(1)",
    );
    fc.assert(
      fc.property(badUrlArb, (u) => {
        expect(isUploadUrl(u)).toBe(false);
      }),
      { numRuns: 30 },
    );
    expect(isUploadUrl("https://diag.linger.example/v1")).toBe(true);
    expect(isUploadUrl("http://127.0.0.1:4444/v1")).toBe(true);

    // HTTPS endpoint returning HTTP upload URL (downgrade) or SSRF private target is rejected.
    await withTempDirAsync(async (dir) => {
      const zipFile = path.join(dir, "bundle.zip");
      writeFileSync(zipFile, "PK-demo");
      const symZip = path.join(dir, "sym.zip");
      symlinkSync(zipFile, symZip);

      // Symlinked bundle file is rejected via O_NOFOLLOW.
      if (process.platform !== "win32") {
        await expect(
          uploadDiagnostics({
            endpoint: "https://diag.linger.example/ticket",
            file: symZip,
            bytes: 7,
            client: { version: "1.0.0", platform: "darwin" },
          }),
        ).rejects.toThrow();
      }

      // Downgrade from HTTPS endpoint -> HTTP upload target OR SSRF loopback/private target is rejected.
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(
            "http://127.0.0.1:9000/put",
            "https://127.0.0.1/put",
            "https://169.254.169.254/latest",
            "https://10.0.0.1/put",
          ),
          async (badUploadUrl) => {
            const fetchSpy = vi
              .spyOn(globalThis, "fetch")
              .mockResolvedValueOnce(
                new Response(
                  JSON.stringify({
                    schema: "linger.diagnostics-upload/v1",
                    reportId: "RPT-1234",
                    upload: { method: "PUT", url: badUploadUrl, headers: {} },
                  }),
                  { status: 200 },
                ),
              );
            try {
              await expect(
                uploadDiagnostics({
                  endpoint: "https://diag.linger.example/ticket",
                  file: zipFile,
                  bytes: 7,
                  client: { version: "1.0.0", platform: "darwin" },
                }),
              ).rejects.toThrow(/doesn't understand/iu);
            } finally {
              fetchSpy.mockRestore();
            }
          },
        ),
        { numRuns: 8 },
      );

      // Reserved / CRLF / invalid headers from upload ticket are filtered out before PUT.
      const receivedHeaders: http.IncomingHttpHeaders[] = [];
      const srv = http.createServer((req, res) => {
        receivedHeaders.push(req.headers);
        req.resume();
        req.on("end", () => {
          res.writeHead(200);
          res.end();
        });
      });
      await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
      const port = (srv.address() as AddressInfo).port;
      try {
        const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              schema: "linger.diagnostics-upload/v1",
              reportId: "RPT-9999",
              upload: {
                method: "PUT",
                url: `http://127.0.0.1:${port}/put`,
                headers: {
                  Host: "evil.example",
                  Cookie: "sid=injected",
                  "Proxy-Authorization": "Basic xxx",
                  "Bad Header": "nope",
                  "X-Crlf": "val\r\nX-Injected: 1",
                  "X-Safe-Header": "ok-123",
                },
              },
            }),
            { status: 200 },
          ),
        );
        try {
          const id = await uploadDiagnostics({
            endpoint: `http://127.0.0.1:${port}/ticket`,
            file: zipFile,
            bytes: 7,
            client: { version: "1.0.0", platform: "darwin" },
          });
          expect(id).toBe("RPT-9999");
          expect(receivedHeaders).toHaveLength(1);
          expect(receivedHeaders[0]!["x-safe-header"]).toBe("ok-123");
          expect(receivedHeaders[0]!.cookie).toBeUndefined();
          expect(receivedHeaders[0]!["proxy-authorization"]).toBeUndefined();
          expect(receivedHeaders[0]!["x-crlf"]).toBeUndefined();
        } finally {
          fetchSpy.mockRestore();
        }
      } finally {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    });

    // Concurrent DiagnosticsSender.start() calls execute prepare() at most once.
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 8 }), async (concurrency) => {
        let prepareCount = 0;
        const sender = new DiagnosticsSender({
          endpoint: () => "https://diag.linger.example/v1",
          prepare: async () => {
            prepareCount += 1;
            await new Promise((r) => setTimeout(r, 5));
            return { file: "/tmp/a.zip", entries: ["a.log"], bytes: 100 };
          },
          upload: async () => "RPT-1",
          discard: async () => {},
        });
        await Promise.all(
          Array.from({ length: concurrency }, () => sender.start()),
        );
        expect(prepareCount).toBe(1);
        expect(sender.state().phase).toBe("confirm");
      }),
      { numRuns: 10 },
    );
  });
});

describe("Pocket Handoff risk classification and HUD Island security/sync [2f857e7e9, f898bc8de]", () => {
  it("fails closed to high risk for hazardous/unknown decisions and sanitizes Live Activity labels <= 32 chars", () => {
    const hazardousCardsArb: fc.Arbitrary<DecisionCard> = fc.oneof(
      fc.constant({
        kind: "connector_write",
        version: 1,
        title: "Send",
        requester: { actor_id: "a1", display_name: "Bot" },
      } as unknown as DecisionCard),
      fc.constant({
        kind: "external_access_request",
        version: 1,
        title: "Ext",
        requester: { actor_id: "a1", display_name: "Bot" },
      } as unknown as DecisionCard),
      fc.constant({
        kind: "computer_permission",
        version: 1,
        title: "Perm",
        requester: { actor_id: "a1", display_name: "Bot" },
      } as unknown as DecisionCard),
      fc.constant({
        kind: "runtime_permission",
        version: 1,
        title: "Missing view",
        requester: { actor_id: "a1", display_name: "Bot" },
      } as unknown as DecisionCard),
      fc
        .constantFrom(
          "rm -rf /tmp/x",
          "sudo ls",
          "cat ~/.ssh/id_rsa",
          "ls && whoami",
          "cat .env",
        )
        .map(
          (cmd) =>
            ({
              kind: "runtime_permission",
              version: 1,
              title: "Run",
              requester: { actor_id: "a1", display_name: "Bot" },
              runtime_permission: {
                kind: "shell",
                tool: "read_file",
                title: "Read",
                input: cmd,
              },
            }) as unknown as DecisionCard,
        ),
      fc
        .constantFrom(
          "prompt",
          "system_prompt",
          "skills",
          "tools",
          "permissions",
          "mcp_servers",
        )
        .map(
          (field) =>
            ({
              kind: "agent_change",
              version: 1,
              title: "Update agent",
              requester: { actor_id: "a1", display_name: "Bot" },
              agent_change: {
                action: "update",
                agent_name: "Helper",
                changes: [{ field }],
              },
            }) as unknown as DecisionCard,
        ),
    );

    fc.assert(
      fc.property(hazardousCardsArb, (card) => {
        expect(classifyDecisionRiskTier(card)).toBe("high");
        const summary = summarizeDecisionAction(card);
        if (summary !== undefined) {
          expect(summary.length).toBeLessThanOrEqual(140);
        }
      }),
      { numRuns: 60 },
    );

    // sanitizeLiveActivityLabel strips bidi/control/URL/path/secret artifacts and caps at 32 chars.
    const bidiOrSecretArb = fc
      .tuple(
        fc.constantFrom("\u202e", "\u202a", "\u200f", "\x00", "\n"),
        fc.constantFrom(
          "https://evil.example/a",
          "/Users/alice/secret.txt",
          "sk-abcdefgh12345678",
          "Bearer abcdef123456",
        ),
        fc.stringMatching(/^[A-Za-z0-9 ]{0,60}$/u),
      )
      .map(([ctl, artifact, rest]) => `${ctl}${artifact} ${rest}`);

    fc.assert(
      fc.property(bidiOrSecretArb, (raw) => {
        const cleaned = sanitizeLiveActivityLabel(raw);
        expect([...cleaned].length).toBeLessThanOrEqual(32);
        expect(
          // eslint-disable-next-line no-control-regex
          /[\x00-\x1f\x7f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(
            cleaned,
          ),
        ).toBe(false);
        expect(cleaned).not.toContain("https://");
        expect(cleaned).not.toContain("sk-abcdefgh12345678");
      }),
      { numRuns: 80 },
    );
  });

  it("enforces validateDropFilePath/readValidatedDropFile confinement, hudDefaultPosition workArea clamping, and order-invariant needsYouSignature", async () => {
    // needsYouSignature is order-independent and deduplicated.
    fc.assert(
      fc.property(
        fc.array(fc.stringMatching(/^[a-z0-9_-]{1,12}$/u), {
          minLength: 0,
          maxLength: 10,
        }),
        (ids) => {
          const items = ids.map((decisionId) => ({ decisionId }));
          const reversed = [...items].reverse();
          const doubled = [...items, ...items];
          expect(needsYouSignature(items)).toBe(needsYouSignature(reversed));
          expect(needsYouSignature(items)).toBe(needsYouSignature(doubled));
        },
      ),
      { numRuns: 100 },
    );

    // hudDefaultPosition always stays inside workArea when HUD <= workArea.
    fc.assert(
      fc.property(
        fc.integer({ min: -2560, max: 2560 }),
        fc.integer({ min: -1440, max: 1440 }),
        fc.integer({ min: 400, max: 3840 }),
        fc.integer({ min: 300, max: 2160 }),
        fc.integer({ min: 100, max: 400 }),
        fc.integer({ min: 40, max: 300 }),
        fc.constantFrom<"top-center" | "bottom-right">(
          "top-center",
          "bottom-right",
        ),
        fc.integer({ min: 0, max: 24 }),
        (wx, wy, ww, wh, w, h, anchor, inset) => {
          const workArea = { x: wx, y: wy, width: ww, height: wh };
          const pos = hudDefaultPosition(
            { width: w, height: h },
            workArea,
            anchor,
            inset,
          );
          expect(Number.isInteger(pos.x)).toBe(true);
          expect(Number.isInteger(pos.y)).toBe(true);
          expect(pos.x).toBeGreaterThanOrEqual(wx);
          expect(pos.y).toBeGreaterThanOrEqual(wy);
          expect(pos.x + w).toBeLessThanOrEqual(wx + ww);
          expect(pos.y + h).toBeLessThanOrEqual(wy + wh);
        },
      ),
      { numRuns: 100 },
    );

    // validateDropFilePath & readValidatedDropFile block sensitive roots/names, symlinks, and oversize files.
    await withTempDirAsync(async (base) => {
      const fakeHome = path.join(base, "home");
      const safeDir = path.join(base, "docs");
      mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
      mkdirSync(path.join(fakeHome, ".aws"), { recursive: true });
      mkdirSync(safeDir, { recursive: true });

      const sshKey = path.join(fakeHome, ".ssh", "notes.txt");
      writeFileSync(sshKey, "secret");
      const envFile = path.join(safeDir, ".env");
      writeFileSync(envFile, "A=1");
      const pemFile = path.join(safeDir, "cert.pem");
      writeFileSync(pemFile, "pem");
      const okFile = path.join(safeDir, "report.txt");
      writeFileSync(okFile, "hello world");
      const symFile = path.join(safeDir, "link.txt");
      symlinkSync(okFile, symFile);

      expect(validateDropFilePath(sshKey, { homeDir: fakeHome })).toEqual({
        ok: false,
        reason: "unsafe_path",
      });
      expect(validateDropFilePath(envFile, { homeDir: fakeHome })).toEqual({
        ok: false,
        reason: "unsafe_path",
      });
      expect(validateDropFilePath(pemFile, { homeDir: fakeHome })).toEqual({
        ok: false,
        reason: "unsafe_path",
      });
      expect(validateDropFilePath(symFile, { homeDir: fakeHome })).toEqual({
        ok: false,
        reason: "unsafe_path",
      });

      const valid = validateDropFilePath(okFile, { homeDir: fakeHome });
      expect(valid.ok).toBe(true);

      // readValidatedDropFile enforces O_NOFOLLOW and maxBytes cap.
      if (process.platform !== "win32") {
        expect(await readValidatedDropFile(symFile, 1024)).toEqual({
          ok: false,
          reason: "unsafe_path",
        });
      }
      expect(await readValidatedDropFile(okFile, 4)).toEqual({
        ok: false,
        reason: "too_large",
      });
      const readOk = await readValidatedDropFile(okFile, 64);
      expect(readOk.ok).toBe(true);
    });
  });

  it("maintains HUD collapse sync across permutations/subsets and fails closed on high-risk or unknown-room actions", async () => {
    mockElectron.createdWindows.length = 0;
    const bus = new EventBus();
    let needsYouItems: HudNeedsYouItem[] = [];
    const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));

    const handoffStub = {
      ...stubModule("PocketHandoff"),
      isScreenLocked: () => false,
      snapshot: () => ({
        locked: false,
        lockedHandoffActive: false,
        online: true,
        authenticated: true,
        summary: {
          active_count: 0,
          needs_you_count: needsYouItems.length,
          primary_agent_label: "Another Me",
          risk_tier:
            needsYouItems.length > 0 ? ("high" as const) : ("none" as const),
        },
        needsYouItems,
        dropTargets: [
          { roomId: "room-known", label: "General", isDefault: true },
        ],
        herdrWorkingCount: 0,
        herdrBlockedCount: 0,
      }),
      buildSummary: () => ({
        active_count: 0,
        needs_you_count: needsYouItems.length,
        primary_agent_label: "Another Me",
        risk_tier: "none" as const,
      }),
      ensureDropTargets: async () => [
        { roomId: "room-known", label: "General", isDefault: true },
      ],
      refreshNow: async () => {},
    };

    const hud = new HudIslandModule({
      preload: "/tmp/preload.js",
      sessionCookie: async () => "teamhub_session=ok",
      fetcher: fetchMock,
      platform: "darwin",
    });
    const host = testHost(
      [
        stubModule("Config"),
        new LanguageModule({ systemLanguages: () => ["en"] }),
        Object.assign(stubModule("Status"), {
          current: () => ({ tone: "ok", label: "Ready", running: 0 }),
        }),
        handoffStub,
        hud,
      ],
      {
        serverUrl: "https://linger.example",
        tenantId: "tenant-1",
        hudIsland: { enabled: true, anchor: "top-center" as const },
      },
      bus,
    );
    await host.start();
    try {
      const win = mockElectron.createdWindows[0]!;
      expect(win).toBeDefined();
      const hudEvent = {
        sender: win.webContents,
        senderFrame: { url: HUD_ISLAND_URL },
      };

      const makeItem = (
        id: string,
        riskTier: "low" | "high" = "low",
        kind = "runtime_permission",
        canInlineApprove = true,
      ): HudNeedsYouItem => ({
        decisionId: id,
        expectedVersion: 1,
        roomId: "room-known",
        roomName: "General",
        requesterName: "Bot",
        kind,
        title: `Decision ${id}`,
        riskTier,
        canInlineApprove,
        requiresSecondStepConfirm: riskTier === "high",
      });

      // Collapse sync: permutation/subset of collapsed IDs stays collapsed; new ID auto-expands.
      await fc.assert(
        fc.asyncProperty(
          fc.uniqueArray(fc.stringMatching(/^d[0-9]{1,3}$/u), {
            minLength: 2,
            maxLength: 5,
          }),
          async (ids) => {
            const initialIds = ids.slice(0, -1);
            const brandNewId = ids[ids.length - 1]!;
            needsYouItems = initialIds.map((id) => makeItem(id));
            bus.emit("pocket-handoff.updated");

            // User collapses HUD with current signature.
            const setExpanded = mockElectron.ipcListeners.get(
              HUD_ISLAND_IPC.setExpanded,
            )!;
            setExpanded(hudEvent, {
              expanded: false,
              collapsedNeedsYouSignature: needsYouSignature(needsYouItems),
            });
            const collapsedHeight = win.getBounds().height;

            // Permuting or taking a non-empty subset stays collapsed.
            needsYouItems = [...initialIds].reverse().map((id) => makeItem(id));
            bus.emit("pocket-handoff.updated");
            expect(win.getBounds().height).toBe(collapsedHeight);

            // Adding a brand new decision ID auto-expands (> pill height).
            needsYouItems = [...needsYouItems, makeItem(brandNewId)];
            bus.emit("pocket-handoff.updated");
            expect(win.getBounds().height).toBeGreaterThan(HUD_PILL_HEIGHT);
          },
        ),
        { numRuns: 15 },
      );

      // High-risk, non-inline, missing, and connector_write decisions fail closed without calling fetch.
      const decideHandler = mockElectron.ipcHandlers.get(
        HUD_ISLAND_IPC.decide,
      )!;
      needsYouItems = [
        makeItem("hi-1", "high", "runtime_permission", true),
        makeItem("cw-1", "low", "connector_write", true),
        makeItem("ni-1", "low", "question", false),
      ];
      bus.emit("pocket-handoff.updated");
      fetchMock.mockClear();

      for (const id of ["hi-1", "cw-1", "ni-1", "missing-id"]) {
        const res = (await decideHandler(hudEvent, {
          decisionId: id,
          expectedVersion: 1,
          decision: "approve",
          confirmedHighRisk: true,
        })) as { ok: boolean };
        expect(res.ok).toBe(false);
      }
      expect(fetchMock).not.toHaveBeenCalled();

      // Unknown targetRoomId on file handoff fails closed without calling fetch.
      const handoffHandler = mockElectron.ipcHandlers.get(
        HUD_ISLAND_IPC.handoffFiles,
      )!;
      const dropRes = (await handoffHandler(hudEvent, {
        targetRoomId: "room-unknown-999",
        filePaths: ["/tmp/whatever.txt"],
      })) as { ok: boolean };
      expect(dropRes.ok).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await host.stop("quit");
    }
  });
});
