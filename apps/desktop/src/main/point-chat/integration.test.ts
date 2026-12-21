import { EventEmitter } from "node:events";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  POINT_CHAT_CONTEXT_PREFIX,
  POINT_CHAT_IPC,
  type PointChatCardState,
  type PointChatHoverPayload,
  type PointChatLocalePayload,
} from "../../shared/point-chat.js";
import zhCN from "../../i18n/locales/zh-CN.json" with { type: "json" };
import { ConfigStore } from "../config.js";
import { LanguageModule } from "../language.js";
import type { Logger } from "../log.js";
import { EventBus, ModuleHost } from "../modules.js";
import { tempDirectory } from "../test-support.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHELL_DIR = path.resolve(HERE, "../../shell");
const REAL_MESSAGES_HTML = readFileSync(
  path.join(SHELL_DIR, "messages.html"),
  "utf8",
);
const REAL_OVERLAY_HTML = readFileSync(
  path.join(SHELL_DIR, "point-chat-overlay.html"),
  "utf8",
);
const REAL_CARD_HTML = readFileSync(
  path.join(SHELL_DIR, "point-chat-card.html"),
  "utf8",
);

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
  const protocolHandlers = new Map<
    string,
    (req: Request) => Response | Promise<Response>
  >();
  const createdWindows: FakeWindow[] = [];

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
    webRequest: { onBeforeRequest: vi.fn() },
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
  };

  return {
    FakeWindow,
    ipcHandlers,
    ipcListeners,
    protocolHandlers,
    createdWindows,
    fakeSession,
  };
});

vi.mock("electron", () => ({
  app: {
    isPackaged: false,
    commandLine: { getSwitchValue: () => "" },
    getFileIcon: vi.fn(),
    getLocale: () => "en-US",
  },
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
    getAllDisplays: () => [
      {
        id: 1,
        bounds: { x: 0, y: 0, width: 1440, height: 900 },
        workArea: { x: 0, y: 25, width: 1440, height: 875 },
        scaleFactor: 2,
      },
    ],
    getPrimaryDisplay: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      scaleFactor: 2,
    }),
    getCursorScreenPoint: () => ({ x: 400, y: 300 }),
    getDisplayNearestPoint: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      scaleFactor: 2,
    }),
    getDisplayMatching: () => ({
      id: 1,
      bounds: { x: 0, y: 0, width: 1440, height: 900 },
      workArea: { x: 0, y: 25, width: 1440, height: 875 },
      scaleFactor: 2,
    }),
  },
  session: {
    fromPartition: vi.fn(() => mockState.fakeSession),
  },
}));

vi.mock(
  "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
  () => ({ default: new Uint8Array([0x77, 0x4f, 0x46, 0x32]) }),
);
vi.mock("../../shell/messages.html", () => ({
  default: REAL_MESSAGES_HTML,
}));
vi.mock("../../shell/point-chat-overlay.html", () => ({
  default: REAL_OVERLAY_HTML,
}));
vi.mock("../../shell/point-chat-card.html", () => ({
  default: REAL_CARD_HTML,
}));

const { PointChatController } = await import("./controller.js");
const { parsePointChatEnvelope } = await import("./context-envelope.js");
const { adaptNativeAxBridge, resolveMacPointHelperBinary } =
  await import("./native-bridge-types.js");
const { getCardHtml, getOverlayHtml, resolvePointChatLocalePayload } =
  await import("./shell-assets.js");
const { PointChatService } = await import("./service.js");

function silentLog(): Logger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: () => silentLog(),
  } as unknown as Logger;
}

function fakeImage() {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const img = {
    getSize: () => ({ width: 800, height: 500 }),
    crop: () => img,
    resize: () => img,
    toPNG: () => png,
    toJPEG: () => Buffer.from([0xff, 0xd8, 0xff]),
    isEmpty: () => false,
  };
  return img;
}

function sseResponse(events: readonly string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of events) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

beforeEach(() => {
  mockState.ipcHandlers.clear();
  mockState.ipcListeners.clear();
  mockState.protocolHandlers.clear();
  mockState.createdWindows.length = 0;
  vi.clearAllMocks();
});

describe("Point & Chat full wired integration round-trip", () => {
  it("resolves macOS helper binaries in packaged -> dev -> cached priority order", ({
    onTestFinished,
  }) => {
    const dir = tempDirectory();
    // A real Desktop check may have built a helper under process.cwd().
    // Keep this fixture rooted in its private temporary tree.
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(dir);
    onTestFinished(() => cwd.mockRestore());
    const cacheDir = path.join(dir, "cache");
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    chmodSync(cacheDir, 0o700);
    const cachedBin = path.join(cacheDir, "mac-cg-query-abcdef123456");
    writeFileSync(cachedBin, "#!/bin/sh\nexit 0\n");
    chmodSync(cachedBin, 0o700);

    expect(
      resolveMacPointHelperBinary({
        resourcesPath: path.join(dir, "missing-resources"),
        here: path.join(dir, "missing-here", "dist", "main"),
        cacheDir,
      }),
    ).toBe(cachedBin);

    // P1-4: Packaged builds MUST NOT pick dev build outputs under `here`/CWD.
    const devHere = path.join(dir, "dev-app", "dist", "main");
    const devBin = path.join(
      dir,
      "dev-app",
      "dist",
      "computer",
      `darwin-${process.arch}`,
      "linger-window-share",
    );
    mkdirSync(path.dirname(devBin), { recursive: true });
    writeFileSync(devBin, "#!/bin/sh\nexit 0\n");
    chmodSync(devBin, 0o755);
    expect(
      resolveMacPointHelperBinary({
        isPackaged: false,
        resourcesPath: path.join(dir, "missing-resources"),
        here: devHere,
        cacheDir: path.join(dir, "missing-cache"),
      }),
    ).toBe(devBin);
    expect(
      resolveMacPointHelperBinary({
        isPackaged: true,
        resourcesPath: path.join(dir, "missing-resources"),
        here: devHere,
        cacheDir: path.join(dir, "missing-cache"),
      }),
    ).toBeNull();

    // P1-4: Cached helper validation rejects symlinks, group/world-writable files,
    // hard links (nlink > 1), stale Mach-O binaries without point_element_at, and writable cache dirs.
    const badCache = path.join(dir, "bad-cache");
    mkdirSync(badCache, { recursive: true, mode: 0o700 });
    chmodSync(badCache, 0o700);
    const targetScript = path.join(dir, "target.sh");
    writeFileSync(targetScript, "#!/bin/sh\nexit 0\n");
    chmodSync(targetScript, 0o700);
    symlinkSync(targetScript, path.join(badCache, "mac-cg-query-symlink"));
    const writableBin = path.join(badCache, "mac-cg-query-writable");
    writeFileSync(writableBin, "#!/bin/sh\nexit 0\n");
    chmodSync(writableBin, 0o777);
    const hardLinked = path.join(badCache, "mac-cg-query-hardlink");
    writeFileSync(hardLinked, "#!/bin/sh\nexit 0\n");
    chmodSync(hardLinked, 0o700);
    linkSync(hardLinked, path.join(dir, "other-link"));
    const staleMachO = path.join(badCache, "mac-cg-query-stale-macho");
    writeFileSync(
      staleMachO,
      Buffer.concat([
        Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
        Buffer.from("linger-cg-query-v1-without-point-ops"),
      ]),
    );
    chmodSync(staleMachO, 0o700);
    expect(
      resolveMacPointHelperBinary({
        isPackaged: true,
        resourcesPath: path.join(dir, "missing-resources"),
        cacheDir: badCache,
      }),
    ).toBeNull();

    const writableCacheDir = path.join(dir, "writable-cache");
    mkdirSync(writableCacheDir, { recursive: true });
    chmodSync(writableCacheDir, 0o777);
    const insideWritableDir = path.join(
      writableCacheDir,
      "mac-cg-query-inside-writable",
    );
    writeFileSync(insideWritableDir, "#!/bin/sh\nexit 0\n");
    chmodSync(insideWritableDir, 0o700);
    expect(
      resolveMacPointHelperBinary({
        isPackaged: true,
        resourcesPath: path.join(dir, "missing-resources"),
        cacheDir: writableCacheDir,
      }),
    ).toBeNull();

    const resourcesPath = path.join(dir, "Resources");
    const bundledBin = path.join(
      resourcesPath,
      "computer",
      "LingerWindowShare.app",
      "Contents",
      "MacOS",
      "linger-window-share",
    );
    mkdirSync(path.dirname(bundledBin), { recursive: true });
    writeFileSync(bundledBin, "#!/bin/sh\nexit 0\n");
    chmodSync(bundledBin, 0o755);

    expect(
      resolveMacPointHelperBinary({
        resourcesPath,
        here: path.join(dir, "missing-here", "dist", "main"),
        cacheDir,
      }),
    ).toBe(bundledBin);
  });

  it("serves real localized shell HTML via shell-assets.ts and pushes live language payloads", () => {
    const enOverlay = getOverlayHtml("en");
    const zhCard = getCardHtml("zh-CN");
    const zhPayload = resolvePointChatLocalePayload("zh-CN");

    expect(enOverlay).toContain('id="overlay-stage"');
    expect(enOverlay).toContain("LingerX Point & Chat");
    expect(enOverlay).toContain('id="linger-messages"');
    expect(zhCard).toContain('id="prompt-input"');
    expect(zhCard).toContain(zhCN.pointChat.cardPageTitle);
    expect(zhPayload.language).toBe("zh-CN");
    expect(zhPayload.messages.quickActionExplain).toBeDefined();
    expect(zhPayload.messages.screenshotCaptureFailed).toBeDefined();
  });

  it("wires Track 2A native-ax adapter -> overlay hover/depth/lock -> envelope -> TeamHub Side Chat + multipart PNG + SSE activity -> promote", async () => {
    const dir = tempDirectory();
    const config = new ConfigStore(path.join(dir, "config.json"), {
      serverUrl: "http://127.0.0.1:8080",
      tenantId: "tenant_1",
    });
    const bus = new EventBus();
    const log = silentLog();

    const warmup = vi.fn(async () => undefined);
    const hoverAt = vi.fn(async () => ({
      found: true,
      kind: "ax_element" as const,
      token: "tok_ax_1",
      pid: 4242,
      appName: "VS Code",
      bundleId: "com.microsoft.VSCode",
      windowTitle: "auth.ts — linger",
      role: "AXTextArea",
      title: "refreshToken()",
      valuePreview: "const token = sk-proj-secret12345678901234567890;",
      isSecure: false,
      bounds: { x: 240, y: 180, width: 320, height: 120 },
      depthIndex: 0,
      maxDepthIndex: 3,
      browserUrl: "https://example.com/auth?api_key=supersecret&tab=diff",
    }));
    const adjustDepth = vi.fn(
      async ({ delta }: { token: string; delta: -1 | 1 }) => ({
        found: true,
        kind: "ax_element" as const,
        token: "tok_ax_1",
        pid: 4242,
        appName: "VS Code",
        bundleId: "com.microsoft.VSCode",
        windowTitle: "auth.ts — linger",
        role: "AXScrollArea",
        title: "Editor Pane",
        isSecure: false,
        bounds: { x: 200, y: 140, width: 640, height: 360 },
        depthIndex: delta > 0 ? 1 : 0,
        maxDepthIndex: 3,
      }),
    );
    const extractContext = vi.fn(async ({ token }: { token?: string }) => {
      if (token === "tok_secure") {
        return {
          found: true,
          kind: "ax_element" as const,
          appName: "1Password",
          role: "AXSecureTextField",
          title: "Master Password",
          value: "correct-horse-battery-staple",
          selectedText: "correct-horse",
          isSecure: true,
          bounds: { x: 300, y: 300, width: 240, height: 36 },
          surrounding: [{ role: "AXStaticText", text: "Unlock Vault" }],
          truncated: false,
        };
      }
      return {
        found: true,
        kind: "ax_element" as const,
        windowId: 4242,
        pid: 4242,
        appName: "VS Code",
        bundleId: "com.microsoft.VSCode",
        windowTitle: "auth.ts — linger",
        browserUrl: "https://example.com/auth?api_key=supersecret&tab=diff",
        role: "AXScrollArea",
        title: "Editor Pane",
        value: "Arrow --> sk-proj-abcdefghijklmnopqrstuvwxyz123456",
        selectedText: undefined,
        isSecure: false,
        bounds: { x: 200, y: 140, width: 640, height: 360 },
        surrounding: [
          {
            role: "AXStaticText",
            text: "Line 1: import { refresh } from './jwt'",
          },
          {
            role: "AXStaticText",
            text: "Line 2: export async function refreshToken() {}",
          },
        ],
        truncated: false,
      };
    });
    const listVisibleWindows = vi.fn(async () => ({
      complete: true,
      windows: [
        {
          windowId: 4242,
          pid: 4242,
          appName: "VS Code",
          bundleId: "com.microsoft.VSCode",
          bounds: { x: 0, y: 0, width: 1440, height: 900 },
          isSecure: false,
        },
      ],
    }));
    const captureWindow = vi.fn(async () => {
      const bytes = fakeImage().toPNG();
      return {
        bytes,
        byteLength: bytes.byteLength,
        mediaType: "image/png" as const,
        filename: "point-chat-capture.png",
        dataUrl: `data:image/png;base64,${bytes.toString("base64")}`,
        width: 640,
        height: 360,
      };
    });
    const dispose = vi.fn();

    const nativeBridge = adaptNativeAxBridge({
      warmup,
      hoverAt,
      adjustDepth,
      extractContext,
      listVisibleWindows,
      captureWindow,
      dispose,
    });

    let uploadedMultipartPng = false;
    let postedRawMessage = "";
    let postedAttachmentIds: string[] = [];
    let promotedSideChat = false;
    let messagePollCount = 0;

    const fetcher: typeof fetch = vi.fn(async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.pathname.endsWith("/another-me")) {
        return Response.json({
          agent_actor_id: "actor_am",
          room_id: "room_am",
        });
      }
      if (url.pathname.endsWith("/agents")) {
        return Response.json({
          items: [
            {
              actor: { id: "actor_am", display_name: "Another Me" },
              runtime: { model: "claude-sonnet-4-6" },
            },
          ],
        });
      }
      if (url.pathname.endsWith("/local-computers")) {
        return Response.json({ items: [] });
      }
      if (
        method === "POST" &&
        url.pathname === "/v0/rooms/room_am/side-chats"
      ) {
        return Response.json({
          id: "sc_point_1",
          title: "VS Code: Editor Pane",
        });
      }
      if (
        method === "POST" &&
        url.pathname === "/v0/rooms/sc_point_1/message-attachment-uploads"
      ) {
        const form = init?.body as FormData | undefined;
        uploadedMultipartPng =
          form instanceof FormData &&
          form.get("media_type") === "image/png" &&
          form.get("filename") === "point-chat-capture.png";
        return Response.json({ id: "upload_png_1" });
      }
      if (
        method === "POST" &&
        url.pathname === "/v0/rooms/sc_point_1/messages"
      ) {
        const payload = JSON.parse(String(init?.body ?? "{}")) as {
          raw_message?: string;
          attachment_upload_ids?: string[];
        };
        postedRawMessage = payload.raw_message ?? "";
        postedAttachmentIds = payload.attachment_upload_ids ?? [];
        return Response.json({ id: "msg_human_1" });
      }
      if (url.pathname === "/v0/rooms/sc_point_1/events") {
        return Response.json({ latest_room_seq: 1 });
      }
      if (url.pathname === "/v0/events") {
        return sseResponse([
          'event: room_event\ndata: {"room_id":"sc_point_1","room_seq":2,"event_type":"agent_run.status_changed"}\n\n',
          'event: room_event\ndata: {"room_id":"sc_point_1","room_seq":3,"event_type":"message.created"}\n\n',
        ]);
      }
      if (
        method === "GET" &&
        url.pathname === "/v0/rooms/sc_point_1/messages"
      ) {
        messagePollCount += 1;
        return Response.json({
          items: [
            {
              id: "msg_human_1",
              message_kind: "conversation",
              author: { kind: "human" },
              raw_message: postedRawMessage,
              created_at: "2026-12-14T00:00:00Z",
            },
            ...(messagePollCount >= 2
              ? [
                  {
                    id: "msg_agent_1",
                    message_kind: "conversation",
                    author: { kind: "agent" },
                    raw_message: "This token refresh leaks an unredacted key.",
                    created_at: "2026-12-14T00:00:02Z",
                  },
                ]
              : []),
          ],
        });
      }
      if (url.pathname === "/v0/rooms/sc_point_1/run-statuses") {
        return Response.json({
          items:
            messagePollCount >= 2
              ? [{ run_id: "run_1", status: "completed", replied: true }]
              : [
                  {
                    run_id: "run_1",
                    status: "active",
                    replied: false,
                    queued: false,
                  },
                ],
        });
      }
      if (
        url.pathname ===
        "/v0/rooms/sc_point_1/runs/run_1/runtime-presentation-events"
      ) {
        return Response.json({
          published_through_ordinal: 1,
          items: [
            {
              event_ordinal: 1,
              event: {
                type: "activity.started",
                kind: "read",
                title: "Reading auth.ts",
              },
            },
          ],
        });
      }
      if (
        method === "PATCH" &&
        url.pathname === "/v0/rooms/room_am/side-chats/sc_point_1"
      ) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          promote?: boolean;
        };
        promotedSideChat = body.promote === true;
        return Response.json({ id: "sc_point_1", promoted: true });
      }
      return new Response("not found", { status: 404 });
    });

    const service = new PointChatService({
      resolveConfig: () => ({
        serverUrl: "http://127.0.0.1:8080",
        tenantId: "tenant_1",
      }),
      sessionCookie: async () => "linger_session=test",
      fetcher,
      pollIntervalMs: 50,
    });

    const openedRooms: string[] = [];
    const controller = new PointChatController({
      overlayPreload: "/preload/point-chat-overlay.cjs",
      cardPreload: "/preload/point-chat-card.cjs",
      sessionCookie: async () => "linger_session=test",
      platform: "darwin",
      permissions: {
        permissions: {
          status: () => [
            {
              id: "accessibility",
              state: "granted",
              prompt: "settings_only",
              relaunch_required: false,
            },
            {
              id: "screen_recording",
              state: "granted",
              prompt: "settings_only",
              relaunch_required: false,
            },
          ],
          prompt: async () => [],
          openSettings: async () => undefined,
        },
        relaunch: () => undefined,
      } as never,
      nativeBridge,
      service,
      screenCropDeps: {
        getSources: async () => [
          { id: "screen:1:0", display_id: "1", thumbnail: fakeImage() },
        ],
      },
      captureHideDelayMs: 0,
      openInMainWindow: (roomId) => openedRooms.push(roomId),
    });

    const languageModule = new LanguageModule({
      systemLanguages: () => ["en-US"],
    });
    const host = new ModuleHost(
      [
        {
          name: "Config",
          dependsOn: [],
          start: async () => undefined,
          stop: async () => undefined,
        },
        languageModule,
        controller,
      ],
      { config, bus, log },
    );
    await host.start();

    // Serve real localized HTML through the registered app:// protocol handler
    const serve = mockState.protocolHandlers.get("app")!;
    const overlayResp = await serve(new Request("app://point-chat/overlay"));
    expect(overlayResp.status).toBe(200);
    expect(await overlayResp.text()).toContain('id="overlay-stage"');
    const cardResp = await serve(new Request("app://point-chat/chat"));
    expect(cardResp.status).toBe(200);
    expect(await cardResp.text()).toContain('id="prompt-input"');

    // Start Point Mode -> warms up native bridge
    expect(await controller.startSession()).toEqual({ ok: true });
    expect(warmup).toHaveBeenCalledOnce();
    const overlayWin = mockState.createdWindows[0]!;
    const overlayEvent = {
      sender: overlayWin.webContents,
      senderFrame: overlayWin.webContents.mainFrame,
    };

    // Hover -> Depth Adjust -> Verify scopeDepth/maxScopeDepth
    const hover = (await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayHover,
    )!(overlayEvent, { x: 300, y: 210 })) as PointChatHoverPayload;
    expect(hover.found).toBe(true);
    expect(hover.scopeDepth).toBe(0);
    expect(hover.maxScopeDepth).toBe(3);

    const expanded = (await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.overlayScopeDelta,
    )!(overlayEvent, {
      token: hover.token,
      delta: 1,
    })) as PointChatHoverPayload;
    expect(expanded.scopeDepth).toBe(1);
    expect(expanded.bounds.width).toBe(640);

    // Commit secure element first -> verifies fail-closed stripping + no screenshot
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      overlayEvent,
      {
        token: "tok_secure",
        x: 320,
        y: 310,
        bounds: { x: 300, y: 300, width: 240, height: 36 },
        mode: "element",
      },
    );
    const secureCard = controller.getCardState();
    expect(secureCard.capture?.isSecure).toBe(true);
    expect(secureCard.capture?.text).toBe("");
    expect(secureCard.capture?.screenshotDataUrl).toBeUndefined();
    expect(secureCard.capture?.screenshotUnavailableReason).toBe(
      "secure_field",
    );

    // Re-point and commit normal element -> verifies screenshot, secret redaction & depth preservation
    const cardWin = mockState.createdWindows[1]!;
    const cardEvent = {
      sender: cardWin.webContents,
      senderFrame: cardWin.webContents.mainFrame,
    };
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.cardRepoint)!(cardEvent);
    const repointOverlay = mockState.createdWindows[2]!;
    const repointEvent = {
      sender: repointOverlay.webContents,
      senderFrame: repointOverlay.webContents.mainFrame,
    };
    await mockState.ipcHandlers.get(POINT_CHAT_IPC.overlayCommitElement)!(
      repointEvent,
      {
        token: "tok_ax_1",
        x: 300,
        y: 210,
        bounds: expanded.bounds,
        mode: "element",
      },
    );

    const normalCard = controller.getCardState();
    expect(normalCard.capture?.isSecure).toBe(false);
    expect(normalCard.capture?.scopeDepth).toBe(1);
    expect(normalCard.capture?.maxScopeDepth).toBe(3);
    expect(normalCard.capture?.screenshotDataUrl).toMatch(
      /^data:image\/png;base64,/,
    );
    expect(normalCard.capture?.browserUrl).not.toContain("supersecret");
    expect(normalCard.capture?.text).not.toContain("sk-proj-");

    // Live language switch pushes real PointChatLocalePayload to card & overlay
    languageModule.choose("zh-CN");
    const cardLangMsg = cardWin.webContents.sent.find(
      (item) => item.channel === POINT_CHAT_IPC.cardLanguageChanged,
    );
    expect(cardLangMsg).toBeDefined();
    expect((cardLangMsg!.payload as PointChatLocalePayload).language).toBe(
      "zh-CN",
    );
    expect(
      (cardLangMsg!.payload as PointChatLocalePayload).messages.cardPageTitle,
    ).toBeDefined();

    // Submit Turn 1 -> uploads PNG, posts envelope + prompt, streams activity & reply
    const submitRes = (await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardSubmit,
    )!(cardEvent, { prompt: "Explain this auth function." })) as {
      ok: boolean;
    };
    expect(submitRes.ok).toBe(true);
    expect(uploadedMultipartPng).toBe(true);
    expect(postedAttachmentIds).toEqual(["upload_png_1"]);
    expect(postedRawMessage.startsWith(POINT_CHAT_CONTEXT_PREFIX)).toBe(true);
    expect(postedRawMessage).toContain("--\\u003E");
    expect(postedRawMessage).not.toContain("sk-proj-");

    // Verify envelope round-trip parity (exact JSON structure consumed by Web parsePointChatContext)
    const parsed = parsePointChatEnvelope(postedRawMessage);
    expect(parsed.prompt).toBe("Explain this auth function.");
    expect(parsed.envelope).toMatchObject({
      v: 1,
      untrustedScreenContext: true,
      mode: "element",
      app: "VS Code",
      bounds: { x: 200, y: 140, w: 640, h: 360 },
      screenshotAttached: true,
    });
    expect(parsed.envelope?.text).toContain("Arrow -->");

    // Wait for SSE + presentation events + agent reply to settle
    await vi.waitFor(() => {
      const state = controller.getCardState();
      expect(state.messages.some((m) => m.role === "agent")).toBe(true);
    });
    const pushedStates = cardWin.webContents.sent
      .filter((item) => item.channel === POINT_CHAT_IPC.cardState)
      .map((item) => item.payload as PointChatCardState);
    expect(
      pushedStates.some(
        (s) =>
          s.activeRun?.activityKind === "read" &&
          s.activeRun?.activityLabel === "Reading auth.ts",
      ),
    ).toBe(true);

    // Promote to Main Window -> calls PATCH promote:true, opens room, closes floating windows
    const promoteRes = (await mockState.ipcHandlers.get(
      POINT_CHAT_IPC.cardOpenInMain,
    )!(cardEvent)) as { ok: boolean };
    expect(promoteRes.ok).toBe(true);
    expect(promotedSideChat).toBe(true);
    expect(openedRooms).toEqual(["sc_point_1"]);
    expect(cardWin.destroyed).toBe(true);
    expect(controller.isWindowAlive()).toBe(false);

    await host.stop("quit");
    expect(dispose).toHaveBeenCalledOnce();
  });

  it("forwards dedicated windowAt, session lifecycle, captureWindow, excludePids, and window_changed through adaptNativeAxBridge", async () => {
    const beginSession = vi.fn(async () => undefined);
    const endSession = vi.fn(async () => undefined);
    const hoverAt = vi.fn(async () => null);
    const windowAt = vi.fn(async () => ({
      found: true,
      kind: "window_fallback" as const,
      pid: 5150,
      windowId: 7777,
      appName: "Orca",
      bundleId: "com.stablyai.orca",
      windowTitle: "Main",
      isSecure: false,
      bounds: { x: 10, y: 20, width: 1200, height: 800 },
      windowBounds: { x: 10, y: 20, width: 1200, height: 800 },
      matchQuality: "exact" as const,
      depthIndex: 0,
      maxDepthIndex: 0,
    }));
    const extractContext = vi.fn(async () => ({
      found: false,
      kind: "window_fallback" as const,
      reason: "window_changed",
      appName: "",
      isSecure: false,
      bounds: { x: 0, y: 0, width: 0, height: 0 },
      surrounding: [],
      truncated: false,
    }));
    const captureWindow = vi.fn(async () => ({
      bytes: Buffer.from([1, 2, 3]),
      byteLength: 3,
      mediaType: "image/png" as const,
      filename: "point-chat-capture.png",
      dataUrl: "data:image/png;base64,AQID",
      width: 200,
      height: 100,
    }));

    const adapted = adaptNativeAxBridge(
      {
        warmup: async () => undefined,
        beginSession,
        endSession,
        hoverAt,
        windowAt,
        adjustDepth: async () => null,
        extractContext,
        captureWindow,
        dispose: () => undefined,
      },
      { defaultExcludePid: 100, defaultExcludePids: [100, 101] },
    );

    await adapted.beginSession?.();
    const win = await adapted.windowAt?.(50, 60, {
      excludePid: 102,
      excludePids: [101, 103],
    });
    expect(beginSession).toHaveBeenCalledOnce();
    expect(windowAt).toHaveBeenCalledWith({
      x: 50,
      y: 60,
      excludePids: [101, 103, 102, 100],
    });
    expect(hoverAt).not.toHaveBeenCalled();
    expect(win).toMatchObject({
      found: true,
      mode: "window",
      windowId: 7777,
      matchQuality: "exact",
      windowBounds: { x: 10, y: 20, width: 1200, height: 800 },
    });

    const inspected = await adapted.inspect({ token: "pt_1", x: 50, y: 60 });
    expect(inspected).toMatchObject({
      found: false,
      reason: "window_changed",
    });

    const shot = await adapted.captureWindow?.({ windowId: 7777, pid: 5150 });
    expect(shot?.width).toBe(200);
    await adapted.endSession?.();
    expect(endSession).toHaveBeenCalledOnce();
  });
});
