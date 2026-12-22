import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import {
  composeProject,
  instanceRoot,
} from "@linger/local-installation/instance";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const { EventEmitter } =
    require("node:events") as typeof import("node:events");
  /* eslint-enable @typescript-eslint/no-require-imports */

  const windows: MockBaseWindow[] = [];
  const views: MockWebContentsView[] = [];
  const protocolHandlers = new Map<
    string,
    (request: Request) => Promise<Response> | Response
  >();
  const clipboardWrites: string[] = [];
  const theme = Object.assign(new EventEmitter(), {
    shouldUseDarkColors: false,
    themeSource: "system",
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

  class MockWebContents extends EventEmitter {
    readonly id = 1;
    readonly mainFrame = {};
    url = "";
    loading = false;
    destroyed = false;
    readonly loadURL = vi.fn(async (nextUrl: string) => {
      this.url = nextUrl;
      this.loading = true;
    });
    readonly reload = vi.fn();
    readonly focus = vi.fn();
    readonly send = vi.fn();
    readonly executeJavaScript = vi.fn(async (_script: string) => undefined);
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
    isDestroyed(): boolean {
      return this.destroyed;
    }
    isFocused(): boolean {
      return true;
    }
  }

  class MockWebContentsView {
    readonly webContents = new MockWebContents();
    readonly setBackgroundColor = vi.fn();
    readonly setBounds = vi.fn();
    readonly setVisible = vi.fn();
    constructor() {
      views.push(this);
    }
  }

  class MockBaseWindow extends EventEmitter {
    readonly contentView = Object.assign(new EventEmitter(), {
      addChildView: vi.fn(),
      removeChildView: vi.fn(),
      getBounds: () => ({ x: 0, y: 0, width: 1280, height: 820 }),
    });
    visible = false;
    destroyed = false;
    readonly show = vi.fn(() => {
      this.visible = true;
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
      windows.push(this);
    }
  }

  const reset = (): void => {
    windows.length = 0;
    views.length = 0;
    protocolHandlers.clear();
    clipboardWrites.length = 0;
    theme.removeAllListeners();
    screen.removeAllListeners();
  };

  return {
    windows,
    views,
    protocolHandlers,
    clipboardWrites,
    theme,
    screen,
    MockBaseWindow,
    MockWebContentsView,
    reset,
  };
});

vi.mock("electron", () => ({
  BaseWindow: mocks.MockBaseWindow,
  WebContentsView: mocks.MockWebContentsView,
  Menu: { buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })) },
  app: { getPath: () => "/tmp" },
  clipboard: {
    writeText: vi.fn((text: string) => {
      mocks.clipboardWrites.push(text);
    }),
  },
  ipcMain: {
    handle: vi.fn(),
    on: vi.fn(),
    removeHandler: vi.fn(),
    removeListener: vi.fn(),
    removeAllListeners: vi.fn(),
  },
  nativeImage: { createFromBuffer: () => ({}) },
  nativeTheme: mocks.theme,
  net: { fetch: vi.fn() },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: (
      scheme: string,
      handler: (request: Request) => Promise<Response> | Response,
    ) => {
      mocks.protocolHandlers.set(scheme, handler);
    },
    unhandle: (scheme: string) => {
      mocks.protocolHandlers.delete(scheme);
    },
  },
  screen: mocks.screen,
  session: {
    defaultSession: {
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn(), onHeadersReceived: vi.fn() },
    },
  },
  shell: { openExternal: vi.fn(async () => undefined) },
}));

vi.mock("../../resources/icon.png", () => ({ default: new Uint8Array([1]) }));
vi.mock(
  "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2",
  () => ({ default: new Uint8Array([1]) }),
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

import { NODE_RUNTIME_VERSION } from "../../../../scripts/local-computer-node-distributions.mjs";
import {
  COLD_START_AUTO_RETRY_DELAYS_MS,
  COLD_START_RECOVERY_URL,
  buildColdStartRecoveryState,
  embedColdStartRecoveryPayload,
  extractColdStartFailureMetadata,
  isBlankOrErrorDocumentUrl,
  isColdStartRecoveryUrl,
  isRecoverableColdStartTimeout,
  nextColdStartAutoRetryDelayMs,
  sanitizeDiagnosticToken,
} from "./cold-start-recovery-lingerx.js";
import { ConfigStore } from "./config.js";
import { LanguageModule } from "./language.js";
import { LocalServerModule } from "./local-server.js";
import { EventBus, ModuleHost } from "./modules.js";
import { navigationDecision, permissionAllowed } from "./navigation.js";
import {
  fixtureNode,
  stubModule,
  tempDirectory,
  waitForInstaller,
} from "./test-support.js";
import { WindowManagerModule } from "./window-manager.js";

vi.setConfig({ testTimeout: 20_000 });

function setupColdStartStack(
  installerScript: string,
  options: {
    readonly background?: boolean;
    readonly autoRetryDelaysMs?: readonly number[];
    readonly stalePid?: boolean;
  } = {},
) {
  const root = tempDirectory();
  const home = path.join(root, "home");
  const installerDirectory = path.join(root, "installer");
  mkdirSync(installerDirectory, { recursive: true });
  writeFileSync(path.join(installerDirectory, "installer.js"), installerScript);
  writeFileSync(
    path.join(installerDirectory, "package.json"),
    '{"type":"commonjs"}',
  );
  const node = path.join(home, "desktop", "node", `v${NODE_RUNTIME_VERSION}`);
  mkdirSync(path.join(node, "bin"), { recursive: true });
  fixtureNode(path.join(node, "bin", "node"));

  const instRoot = instanceRoot({ name: "desktop", home });
  mkdirSync(path.join(instRoot, "native", "postgres-data"), {
    recursive: true,
    mode: 0o700,
  });
  writeFileSync(
    path.join(instRoot, "instance.json"),
    JSON.stringify({
      schemaVersion: 1,
      name: "desktop",
      mode: "source-native",
      root: instRoot,
      project: composeProject(instRoot, "desktop"),
      origin: "http://127.0.0.1:4310",
      port: 4310,
      releaseDir: "/source",
      computerConfig: path.join(instRoot, "computer", "config.json"),
      computerExecutable: "linger-computer",
    }),
    { mode: 0o600 },
  );
  writeFileSync(path.join(instRoot, "native.env"), "", { mode: 0o600 });
  if (options.stalePid) {
    // Simulate leftover files from an abnormal prior crash / abrupt reboot.
    writeFileSync(
      path.join(instRoot, "native", "postgres-data", "postmaster.pid"),
      "99999\n",
    );
  }
  mkdirSync(path.join(home, "desktop"), { recursive: true });
  writeFileSync(
    path.join(home, "desktop", "local-server.json"),
    JSON.stringify({
      home,
      repo: "/source",
      origin: "http://127.0.0.1:4310",
    }),
  );

  const logs: Array<{
    level: string;
    event: string;
    fields?: Record<string, unknown>;
  }> = [];
  const bus = new EventBus();
  const config = new ConfigStore(path.join(root, "config.json"), {
    serverUrl: "http://127.0.0.1:4310",
    computerId: "cmp_1",
    localServer: true,
    language: "zh-CN",
    theme: "dark",
  });

  const localServer = new LocalServerModule({
    home,
    version: "0.16.20",
    installerDirectory,
    platform: "darwin",
    arch: "arm64",
    pollMs: 10,
    signIn: async () => {},
    fetch: async () => {
      throw new Error("connection refused");
    },
    coldStartAutoRetryDelaysMs: options.autoRetryDelaysMs ?? [40, 60],
  });

  const windowManager = new WindowManagerModule({
    preload: "/preload/index.cjs",
    shellPreload: "/preload/shell.cjs",
    background: options.background ?? false,
    localServerManaged: (url) => localServer.ownsWindow(url),
    localServerResumable: (url) => localServer.isStarting(url),
  });

  const language = new LanguageModule({ systemLanguages: () => ["zh-CN"] });
  const diagnostics = {
    ...stubModule("Diagnostics"),
    uploadUrl: () => undefined,
    openLogs: vi.fn(async () => undefined),
    save: vi.fn(async () => "/tmp/diag.zip"),
  };

  const enrollment = {
    ...stubModule("Enrollment"),
    unenroll: vi.fn(async () => {}),
  };

  const host = new ModuleHost(
    [
      stubModule("Config"),
      language,
      diagnostics,
      enrollment,
      windowManager,
      localServer,
    ],
    {
      config,
      bus,
      log: {
        info: (event, fields) => logs.push({ level: "info", event, fields }),
        warn: (event, fields) => logs.push({ level: "warn", event, fields }),
        error: (event, fields) => logs.push({ level: "error", event, fields }),
      },
    },
  );

  return {
    root,
    home,
    installerDirectory,
    host,
    bus,
    config,
    logs,
    localServer,
    windowManager,
    diagnostics,
  };
}

beforeEach(() => {
  mocks.reset();
});

describe("cold-start-recovery-lingerx pure helpers", () => {
  it("sanitizes diagnostic tokens strictly and drops URLs, paths, secrets, and raw prose", () => {
    expect(sanitizeDiagnosticToken("postgres_isready")).toBe(
      "postgres_isready",
    );
    expect(sanitizeDiagnosticToken("COMMAND_TIMEOUT")).toBe("COMMAND_TIMEOUT");
    expect(sanitizeDiagnosticToken("Bearer sk-secret-123")).toBeUndefined();
    expect(
      sanitizeDiagnosticToken("https://linger.example.com/?token=abc"),
    ).toBeUndefined();
    expect(sanitizeDiagnosticToken("/Users/alice/secret/path")).toBeUndefined();
    expect(sanitizeDiagnosticToken("line1\nline2")).toBeUndefined();
  });

  it("classifies recoverable timeout strictly from structured fields, never prose", () => {
    expect(
      isRecoverableColdStartTimeout({
        stage: "services",
        causeCode: "COMMAND_TIMEOUT",
      }),
    ).toBe(true);
    expect(
      isRecoverableColdStartTimeout({
        stage: "services",
        errorCode: "COMMAND_TIMEOUT",
      }),
    ).toBe(true);
    expect(isRecoverableColdStartTimeout({ retryable: true })).toBe(true);
    expect(
      isRecoverableColdStartTimeout({
        stage: "services",
        errorCode: "NATIVE_SOURCE_INSTALLATION_FAILED",
      }),
    ).toBe(false);
    expect(isRecoverableColdStartTimeout(undefined)).toBe(false);
  });

  it("enforces bounded automatic retry schedule and stops once exhausted", () => {
    expect(COLD_START_AUTO_RETRY_DELAYS_MS).toEqual([2_000, 5_000]);
    expect(nextColdStartAutoRetryDelayMs(1)).toBe(2_000);
    expect(nextColdStartAutoRetryDelayMs(2)).toBe(5_000);
    expect(nextColdStartAutoRetryDelayMs(3)).toBeUndefined();
    expect(nextColdStartAutoRetryDelayMs(0)).toBeUndefined();
  });

  it("extracts sanitized metadata and builds redacted diagnostics text without leaking secrets", () => {
    const meta = extractColdStartFailureMetadata(
      {
        stage: "services",
        substep: "postgres_isready",
        code: "NATIVE_SOURCE_INSTALLATION_FAILED",
        causeCode: "COMMAND_TIMEOUT",
        elapsedMs: 15_004,
        timeoutMs: 15_000,
        retryable: true,
        secret: "sk-live-secret-should-not-appear",
      },
      "installer_resume",
    );
    const state = buildColdStartRecoveryState({
      phase: "exhausted",
      metadata: { ...meta, totalMs: 22_300 },
      attempt: 3,
      maxAutoAttempts: 3,
      now: new Date("2026-12-22T06:51:49.000Z"),
    });
    expect(state.reason).toBe("timeout");
    expect(state.diagnosticsText).toContain("stage=services");
    expect(state.diagnosticsText).toContain("substep=postgres_isready");
    expect(state.diagnosticsText).toContain("elapsed_ms=15004");
    expect(state.diagnosticsText).toContain("cause_code=COMMAND_TIMEOUT");
    expect(state.diagnosticsText).not.toContain("sk-live-secret");
  });

  it("escapes < in embedded JSON payload and guards URL/action helpers", () => {
    const state = buildColdStartRecoveryState({
      phase: "failed",
      attempt: 1,
      maxAutoAttempts: 3,
    });
    const embedded = embedColdStartRecoveryPayload(
      '<!doctype html><html lang="zh-CN"><head><meta name="linger-recovery-token" content="__LINGER_RECOVERY_TOKEN__" /></head><body></body></html>',
      {
        token: "a".repeat(64),
        state,
        theme: "black",
        platform: "darwin",
      },
    );
    expect(embedded).toContain('data-theme="black"');
    expect(embedded).toContain('data-desktop-chrome="inset"');
    expect(embedded).toContain('id="linger-recovery-state"');
    expect(isColdStartRecoveryUrl(COLD_START_RECOVERY_URL)).toBe(true);
    expect(isColdStartRecoveryUrl("https://evil.example/")).toBe(false);
    expect(isBlankOrErrorDocumentUrl("")).toBe(true);
    expect(isBlankOrErrorDocumentUrl("about:blank")).toBe(true);
    expect(isBlankOrErrorDocumentUrl("chrome-error://chromewebdata/")).toBe(
      true,
    );
    expect(isBlankOrErrorDocumentUrl("http://127.0.0.1:4310/")).toBe(false);
    expect(
      navigationDecision(
        "app://shell/startup-recovery/retry",
        "http://127.0.0.1:4310",
        COLD_START_RECOVERY_URL,
      ),
    ).toBe("allow");
    expect(
      navigationDecision(
        "app://shell/startup-recovery/retry",
        "http://127.0.0.1:4310",
        "https://evil.example.com/",
      ),
    ).toBe("deny");
    expect(
      permissionAllowed(
        "clipboard-sanitized-write",
        { requestingUrl: COLD_START_RECOVERY_URL },
        "http://127.0.0.1:4310",
      ),
    ).toBe(true);
  });
});

describe("Cold-start recovery end-to-end integration (LocalServer + WindowManager)", () => {
  it("Scenario 1 (Slow start): succeeds after extended cold start and transitions straight to live workspace", async () => {
    const f = setupColdStartStack(`
      setTimeout(() => {
        process.stdout.write(JSON.stringify({
          code: 0,
          state: "ready",
          message: "ready",
          details: { origin: "http://127.0.0.1:4310" },
          resumeTimings: { path: "cold", probeMs: 12, coldStartMs: 8200, totalMs: 8240 },
        }) + "\\n");
      }, 120);
    `);

    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("ready"),
      );
      const content = mocks.views.at(-1)!.webContents;
      await vi.waitFor(() =>
        expect(content.loadURL).toHaveBeenLastCalledWith(
          "http://127.0.0.1:4310",
        ),
      );
      expect(f.windowManager.coldStartRecoveryState()).toBeUndefined();
    } finally {
      await f.host.stop("quit");
    }
  });

  it("Scenario 2 (Single timeout + abnormal prior crash): auto-recovers single-flight with zero concurrent processes", async () => {
    const f = setupColdStartStack(
      `
      const fs = require("node:fs");
      const path = require("node:path");
      const countFile = path.join(__dirname, "attempts.txt");
      const activeFile = path.join(__dirname, "active.txt");
      const maxActiveFile = path.join(__dirname, "max-active.txt");
      const active = (fs.existsSync(activeFile) ? Number(fs.readFileSync(activeFile, "utf8")) : 0) + 1;
      fs.writeFileSync(activeFile, String(active));
      const prevMax = fs.existsSync(maxActiveFile) ? Number(fs.readFileSync(maxActiveFile, "utf8")) : 0;
      fs.writeFileSync(maxActiveFile, String(Math.max(prevMax, active)));
      const attempt = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
      fs.writeFileSync(countFile, String(attempt));
      setTimeout(() => {
        const cur = (fs.existsSync(activeFile) ? Number(fs.readFileSync(activeFile, "utf8")) : 1) - 1;
        fs.writeFileSync(activeFile, String(Math.max(0, cur)));
        if (attempt === 1) {
          process.stdout.write(JSON.stringify({
            code: 1,
            state: "failed",
            message: "Command timed out during postgres_isready after 15002ms (limit 15000ms)\\nData is retained. Retry the installation.",
            details: {
              code: "NATIVE_SOURCE_INSTALLATION_FAILED",
              causeCode: "COMMAND_TIMEOUT",
              stage: "services",
              substep: "postgres_isready",
              elapsedMs: 15002,
              timeoutMs: 15000,
              retryable: true,
            },
          }) + "\\n");
        } else {
          process.stdout.write(JSON.stringify({
            code: 0,
            state: "ready",
            message: "ready",
            details: { origin: "http://127.0.0.1:4310" },
            resumeTimings: { path: "cold", probeMs: 8, coldStartMs: 1400, totalMs: 1420 },
          }) + "\\n");
        }
      }, 45);
    `,
      { stalePid: true, autoRetryDelaysMs: [40, 80] },
    );

    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("ready"),
      );
      expect(
        Number(
          readFileSync(path.join(f.installerDirectory, "attempts.txt"), "utf8"),
        ),
      ).toBe(2);
      expect(
        Number(
          readFileSync(
            path.join(f.installerDirectory, "max-active.txt"),
            "utf8",
          ),
        ),
      ).toBe(1);
      expect(
        f.logs.some(
          (entry) => entry.event === "local_server.resume_auto_retry_scheduled",
        ),
      ).toBe(true);
      const content = mocks.views.at(-1)!.webContents;
      await vi.waitFor(() =>
        expect(content.loadURL).toHaveBeenLastCalledWith(
          "http://127.0.0.1:4310",
        ),
      );
      expect(f.windowManager.coldStartRecoveryState()).toBeUndefined();
    } finally {
      await f.host.stop("quit");
    }
  });

  it("Scenario 3 (Persistent timeout + --background boot + Cmd+R + rapid manual retries + recovery): never white-screens, deduplicates retries, stops auto-loop, and recovers", async () => {
    const f = setupColdStartStack(
      `
      const fs = require("node:fs");
      const path = require("node:path");
      const countFile = path.join(__dirname, "attempts.txt");
      const activeFile = path.join(__dirname, "active.txt");
      const maxActiveFile = path.join(__dirname, "max-active.txt");
      const recoverFlag = path.join(__dirname, "allow-recover");
      const active = (fs.existsSync(activeFile) ? Number(fs.readFileSync(activeFile, "utf8")) : 0) + 1;
      fs.writeFileSync(activeFile, String(active));
      const prevMax = fs.existsSync(maxActiveFile) ? Number(fs.readFileSync(maxActiveFile, "utf8")) : 0;
      fs.writeFileSync(maxActiveFile, String(Math.max(prevMax, active)));
      const attempt = (fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) : 0) + 1;
      fs.writeFileSync(countFile, String(attempt));
      setTimeout(() => {
        const cur = (fs.existsSync(activeFile) ? Number(fs.readFileSync(activeFile, "utf8")) : 1) - 1;
        fs.writeFileSync(activeFile, String(Math.max(0, cur)));
        if (!fs.existsSync(recoverFlag)) {
          process.stdout.write(JSON.stringify({
            code: 1,
            state: "failed",
            message: "Command timed out during postgres_isready after 15001ms (limit 15000ms)",
            details: {
              code: "NATIVE_SOURCE_INSTALLATION_FAILED",
              causeCode: "COMMAND_TIMEOUT",
              stage: "services",
              substep: "postgres_isready",
              elapsedMs: 15001,
              timeoutMs: 15000,
              retryable: true,
            },
          }) + "\\n");
        } else {
          process.stdout.write(JSON.stringify({
            code: 0,
            state: "ready",
            message: "ready",
            details: { origin: "http://127.0.0.1:4310" },
            resumeTimings: { path: "cold", probeMs: 5, coldStartMs: 600, totalMs: 620 },
          }) + "\\n");
        }
      }, 45);
    `,
      { background: true, autoRetryDelaysMs: [20, 20] },
    );

    await f.host.start();
    try {
      // Wait for bounded auto-retries (1 initial + 2 auto = 3 total) to exhaust while --background (no window yet!).
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("failed"),
      );
      expect(mocks.windows).toHaveLength(0);
      expect(
        Number(
          readFileSync(path.join(f.installerDirectory, "attempts.txt"), "utf8"),
        ),
      ).toBe(3);

      // Confirm background auto-loop stopped (no endless retries after exhaustion).
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(
        Number(
          readFileSync(path.join(f.installerDirectory, "attempts.txt"), "utf8"),
        ),
      ).toBe(3);
      expect(f.windowManager.coldStartRecoveryState()).toMatchObject({
        phase: "exhausted",
        reason: "timeout",
        attempt: 3,
        maxAutoAttempts: 3,
        diagnostics: {
          stage: "services",
          substep: "postgres_isready",
          causeCode: "COMMAND_TIMEOUT",
        },
      });

      // User opens LingerX after background failure -> MUST show standalone recovery page immediately (NOT white screen, NOT 127.0.0.1!).
      f.windowManager.show();
      expect(mocks.windows).toHaveLength(1);
      const content = mocks.views.at(-1)!.webContents;
      expect(content.loadURL).toHaveBeenCalledWith(COLD_START_RECOVERY_URL);
      content.url = COLD_START_RECOVERY_URL;
      content.loading = false;
      content.emit("did-finish-load");

      // Verify CSRF-protected protocol handler serves localized recovery HTML and rejects forged requests.
      const appHandler = mocks.protocolHandlers.get("app")!;
      const pageRes = await appHandler(new Request(COLD_START_RECOVERY_URL));
      expect(pageRes.status).toBe(200);
      const pageHtml = await pageRes.text();
      const token =
        /name="linger-recovery-token" content="([0-9a-f]{64})"/.exec(
          pageHtml,
        )?.[1];
      expect(token).toBeTruthy();

      const forged = await appHandler(
        new Request("app://shell/startup-recovery/retry", {
          method: "POST",
          headers: { origin: "https://evil.example.com" },
          body: new URLSearchParams({ token: token! }).toString(),
        }),
      );
      expect(forged.status).toBe(403);

      // Copy redacted diagnostics via trusted POST works via Electron clipboard.
      const copyRes = await appHandler(
        new Request("app://shell/startup-recovery/copy-diagnostics", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "sec-fetch-dest": "document",
            "sec-fetch-mode": "navigate",
            origin: "app://shell",
            referer: COLD_START_RECOVERY_URL,
          },
          body: new URLSearchParams({ token: token! }).toString(),
        }),
      );
      expect(copyRes.status).toBe(204);
      expect(mocks.clipboardWrites.at(-1)).toContain(
        "substep=postgres_isready",
      );

      // Renderer crash (render-process-gone) while failed recovers straight back to recovery page (NEVER blank white!).
      const loadsBeforeCrash = content.loadURL.mock.calls.length;
      content.emit("render-process-gone", {}, { reason: "crashed" });
      expect(content.loadURL).toHaveBeenCalledTimes(loadsBeforeCrash + 1);
      expect(content.loadURL).toHaveBeenLastCalledWith(COLD_START_RECOVERY_URL);
      content.url = COLD_START_RECOVERY_URL;
      content.emit("did-finish-load");

      // Allow backend to recover, then spam 5 simultaneous manual retries + Cmd+R -> strictly single-flight!
      writeFileSync(path.join(f.installerDirectory, "allow-recover"), "1");
      const cmdREvent = { preventDefault: vi.fn() };
      content.emit("before-input-event", cmdREvent, {
        type: "keyDown",
        key: "r",
        meta: process.platform === "darwin",
        control: process.platform !== "darwin",
        alt: false,
      });
      expect(cmdREvent.preventDefault).toHaveBeenCalledOnce();
      for (let i = 0; i < 4; i += 1) {
        const res = await appHandler(
          new Request("app://shell/startup-recovery/retry", {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "sec-fetch-dest": "document",
              "sec-fetch-mode": "navigate",
              origin: "app://shell",
              referer: COLD_START_RECOVERY_URL,
            },
            body: new URLSearchParams({ token: token! }).toString(),
          }),
        );
        expect(res.status).toBe(204);
      }

      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("ready"),
      );
      // Only 1 additional attempt ran (3 exhausted + 1 deduplicated recovery = 4), max concurrency strictly 1!
      expect(
        Number(
          readFileSync(path.join(f.installerDirectory, "attempts.txt"), "utf8"),
        ),
      ).toBe(4);
      expect(
        Number(
          readFileSync(
            path.join(f.installerDirectory, "max-active.txt"),
            "utf8",
          ),
        ),
      ).toBe(1);
      await vi.waitFor(() =>
        expect(content.loadURL).toHaveBeenLastCalledWith(
          "http://127.0.0.1:4310",
        ),
      );
      expect(f.windowManager.coldStartRecoveryState()).toBeUndefined();
    } finally {
      await f.host.stop("quit");
    }
  });
});
