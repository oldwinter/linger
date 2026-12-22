import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

  const forceSpawnEnoent = { enabled: false };
  const fsFaults = {
    holdReadFile: "",
    holdReadEntered: false,
    holdReadPromise: null as Promise<void> | null,
    failRmTarget: "",
  };
  const registeredSchemes: unknown[] = [];

  const reset = (): void => {
    windows.length = 0;
    views.length = 0;
    protocolHandlers.clear();
    clipboardWrites.length = 0;
    registeredSchemes.length = 0;
    theme.removeAllListeners();
    screen.removeAllListeners();
    forceSpawnEnoent.enabled = false;
    fsFaults.holdReadFile = "";
    fsFaults.holdReadEntered = false;
    fsFaults.holdReadPromise = null;
    fsFaults.failRmTarget = "";
  };

  return {
    windows,
    views,
    protocolHandlers,
    clipboardWrites,
    registeredSchemes,
    theme,
    screen,
    forceSpawnEnoent,
    fsFaults,
    MockBaseWindow,
    MockWebContentsView,
    reset,
  };
});

vi.mock("node:fs/promises", async (original) => {
  const fsPromises = await original<typeof import("node:fs/promises")>();
  return {
    ...fsPromises,
    async readFile(
      file: Parameters<typeof fsPromises.readFile>[0],
      ...args: unknown[]
    ) {
      if (
        typeof file === "string" &&
        mocks.fsFaults.holdReadFile !== "" &&
        file === mocks.fsFaults.holdReadFile
      ) {
        mocks.fsFaults.holdReadEntered = true;
        if (mocks.fsFaults.holdReadPromise) {
          await mocks.fsFaults.holdReadPromise;
        }
      }
      return (
        fsPromises.readFile as (
          ...a: unknown[]
        ) => ReturnType<typeof fsPromises.readFile>
      )(file, ...args);
    },
    async rm(target: Parameters<typeof fsPromises.rm>[0], ...args: unknown[]) {
      if (
        typeof target === "string" &&
        mocks.fsFaults.failRmTarget !== "" &&
        target === mocks.fsFaults.failRmTarget
      ) {
        throw Object.assign(new Error("test I/O busy"), { code: "EBUSY" });
      }
      return (
        fsPromises.rm as (...a: unknown[]) => ReturnType<typeof fsPromises.rm>
      )(target, ...args);
    },
  };
});

vi.mock("node:child_process", async (original) => {
  const cp = await original<typeof import("node:child_process")>();
  return {
    ...cp,
    spawn(
      file: string,
      args?: readonly string[],
      options?: import("node:child_process").SpawnOptions,
    ) {
      if (mocks.forceSpawnEnoent.enabled && args?.includes("--resume")) {
        return cp.spawn(
          `${file}.r1-missing-installer`,
          args as string[],
          options ?? {},
        );
      }
      return cp.spawn(file, args as string[], options ?? {});
    },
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
    registerSchemesAsPrivileged: vi.fn((schemes: unknown[]) => {
      mocks.registeredSchemes.push(...schemes);
    }),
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
import { applyShellTheme } from "./shell-theme.js";
import {
  fixtureNode,
  stubModule,
  tempDirectory,
  waitForInstaller,
} from "./test-support.js";
import { WindowManagerModule, registerAppScheme } from "./window-manager.js";

vi.setConfig({ testTimeout: 20_000 });

function setupColdStartStack(
  installerScript: string,
  options: {
    readonly background?: boolean;
    readonly autoRetryDelaysMs?: readonly number[];
    readonly stalePid?: boolean;
    readonly themeVariantFile?: string;
    readonly theme?: "system" | "light" | "dark";
    readonly beforeResume?: () => Promise<void>;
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
    theme: options.theme ?? "dark",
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
    ...(options.beforeResume ? { beforeResume: options.beforeResume } : {}),
    coldStartAutoRetryDelaysMs: options.autoRetryDelaysMs ?? [40, 60],
  });

  const themeVariantFile =
    options.themeVariantFile ?? path.join(root, "theme-variant.json");
  const windowManager = new WindowManagerModule({
    preload: "/preload/index.cjs",
    shellPreload: "/preload/shell.cjs",
    background: options.background ?? false,
    themeVariantFile,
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

  it("refuses POST /startup-recovery/reset while backing off and cancels stale backoff when reset is triggered (P1-2)", async () => {
    const f = setupColdStartStack(
      `
        const fs = require("node:fs");
        const path = require("node:path");
        fs.appendFileSync(path.join(__dirname, "runs"), "1");
        console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));
      `,
      { autoRetryDelaysMs: [600] },
    );
    let setupOpens = 0;
    f.bus.on("setup.open", () => {
      setupOpens += 1;
    });

    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.windowManager.coldStartRecoveryState()?.phase).toBe(
          "auto-retrying",
        ),
      );

      const appHandler = mocks.protocolHandlers.get("app")!;
      const markup = await (
        await appHandler(new Request(COLD_START_RECOVERY_URL))
      ).text();
      const token =
        /name="linger-recovery-token" content="([0-9a-f]{64})"/.exec(
          markup,
        )![1]!;

      // Server arbiter must reject POST reset during active auto-retrying backoff with 409.
      const rejected = await appHandler(
        new Request("app://shell/startup-recovery/reset", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "sec-fetch-dest": "document",
            "sec-fetch-mode": "navigate",
            origin: "app://shell",
            referer: COLD_START_RECOVERY_URL,
          },
          body: new URLSearchParams({ token }).toString(),
        }),
      );
      expect(rejected.status).toBe(409);
      expect(setupOpens).toBe(0);
      expect(f.windowManager.coldStartRecoveryState()?.phase).toBe(
        "auto-retrying",
      );

      // Direct local-server.reset during backoff must abort the sleeping backoff,
      // prevent any second installer run, and suppress any late state writeback.
      f.bus.emit("local-server.reset");
      await waitForInstaller(() => expect(setupOpens).toBe(1));
      const runs = () =>
        readFileSync(path.join(f.installerDirectory, "runs"), "utf8").length;
      expect(runs()).toBe(1);
      expect(f.localServer.status().phase).toBe("idle");
      expect(f.windowManager.coldStartRecoveryState()).toBeUndefined();

      await new Promise((resolve) => setTimeout(resolve, 900));
      expect(runs()).toBe(1);
      expect(f.localServer.status().phase).toBe("idle");
      expect(f.windowManager.coldStartRecoveryState()).toBeUndefined();
    } finally {
      await f.host.stop("quit");
    }
  });

  it("recovers cleanly from suspendRecovery during auto-retry backoff across no-takeover, nested, and ready-takeover branches (P1-3)", async () => {
    // Branch 1 & 2: Nested suspend during backoff -> no premature transition on inner release,
    // outermost release synchronously transitions preparing/auto-retrying -> failed so retry works.
    const f = setupColdStartStack(
      `
        const fs = require("node:fs");
        const path = require("node:path");
        const runsFile = path.join(__dirname, "runs");
        const n = (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, "utf8").length : 0) + 1;
        fs.appendFileSync(runsFile, "1");
        if (n === 1) {
          console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));
        } else {
          console.log(JSON.stringify({ code: 0, state: "ready", details: { origin: "http://127.0.0.1:4310" } }));
        }
      `,
      { autoRetryDelaysMs: [1_500] },
    );

    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.windowManager.coldStartRecoveryState()?.phase).toBe(
          "auto-retrying",
        ),
      );

      const releaseOuter = await f.localServer.suspendRecovery(
        "resource_manager_restart",
      );
      const releaseInner = await f.localServer.suspendRecovery("nested_hold");

      // Inner release must NOT transition or restart while outer hold is active.
      releaseInner();
      f.bus.emit("local-server.retry");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(
        readFileSync(path.join(f.installerDirectory, "runs"), "utf8").length,
      ).toBe(1);

      // Outermost release must synchronously leave auto-retrying -> failed (interrupted).
      releaseOuter();
      expect(f.localServer.status().phase).toBe("failed");
      expect(f.windowManager.coldStartRecoveryState()?.phase).toBe("failed");
      expect(f.windowManager.coldStartRecoveryState()?.reason).toBe(
        "interrupted",
      );

      // Immediate synchronous retry now succeeds and restores ready workspace.
      f.bus.emit("local-server.retry");
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("ready"),
      );
      expect(
        readFileSync(path.join(f.installerDirectory, "runs"), "utf8").length,
      ).toBe(2);
    } finally {
      await f.host.stop("quit");
    }

    // Branch 3: Successful takeover while suspended clears interrupted state cleanly.
    const fTakeover = setupColdStartStack(
      `
        console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));
      `,
      { autoRetryDelaysMs: [1_500] },
    );
    await fTakeover.host.start();
    try {
      await waitForInstaller(() =>
        expect(fTakeover.windowManager.coldStartRecoveryState()?.phase).toBe(
          "auto-retrying",
        ),
      );
      const release =
        await fTakeover.localServer.suspendRecovery("upgrade_takeover");
      // Simulate takeover resetting/clearing before release.
      fTakeover.bus.emit("local-server.reset");
      await waitForInstaller(() =>
        expect(fTakeover.localServer.status().phase).toBe("idle"),
      );
      release();
      expect(fTakeover.localServer.status().phase).toBe("idle");
      expect(fTakeover.windowManager.coldStartRecoveryState()).toBeUndefined();
    } finally {
      await fTakeover.host.stop("quit");
    }

    // Branch 4: Real ready takeover (resumeLocalServicesFromGatewayMode) while
    // suspended transitions to ready, and release() keeps ready cleanly.
    const fReadyTakeover = setupColdStartStack(
      `
        const fs = require("node:fs");
        const path = require("node:path");
        const runsFile = path.join(__dirname, "runs");
        const n = (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, "utf8").length : 0) + 1;
        fs.appendFileSync(runsFile, "1");
        if (n === 1) {
          console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));
        } else {
          console.log(JSON.stringify({ code: 0, state: "ready", details: { origin: "http://127.0.0.1:4310" } }));
        }
      `,
      { autoRetryDelaysMs: [1_500] },
    );
    await fReadyTakeover.host.start();
    try {
      await waitForInstaller(() =>
        expect(
          fReadyTakeover.windowManager.coldStartRecoveryState()?.phase,
        ).toBe("auto-retrying"),
      );
      const release =
        await fReadyTakeover.localServer.suspendRecovery("gateway_takeover");
      await fReadyTakeover.localServer.resumeLocalServicesFromGatewayMode();
      expect(fReadyTakeover.localServer.status().phase).toBe("ready");
      release();
      expect(fReadyTakeover.localServer.status().phase).toBe("ready");
      expect(
        fReadyTakeover.windowManager.coldStartRecoveryState(),
      ).toBeUndefined();
    } finally {
      await fReadyTakeover.host.stop("quit");
    }
  });

  it("caps repeated render-process-gone bursts and recovers mid-transition workspace crashes without restarting ready server (P2-2)", async () => {
    // Part 1: 12 consecutive renderer crashes in failed state -> bounded loads (< 12) and deduplicated warnings.
    const fFailed = setupColdStartStack(
      `console.log(JSON.stringify({ code: 1, state: "failed" }));`,
    );
    await fFailed.host.start();
    try {
      await waitForInstaller(() =>
        expect(fFailed.localServer.status().phase).toBe("failed"),
      );
      const w = mocks.views.at(-1)!.webContents;
      const beforeLoads = w.loadURL.mock.calls.length;
      for (let i = 0; i < 12; i += 1) {
        w.emit("render-process-gone", {}, { reason: "crashed" });
      }
      const afterLoads = w.loadURL.mock.calls.length - beforeLoads;
      const crashWarnings = fFailed.logs.filter(
        (l) => l.event === "window.render_process_gone",
      );
      expect(afterLoads).toBeGreaterThan(0);
      expect(afterLoads).toBeLessThan(12);
      expect(crashWarnings.length).toBeLessThanOrEqual(3);
    } finally {
      await fFailed.host.stop("quit");
    }

    // Part 2: Crash while transitioning from recovery page -> workspace (before did-finish-load)
    // reloads the workspace URL cleanly without restarting the already-ready local server.
    const fTransition = setupColdStartStack(
      `
        const fs = require("node:fs");
        const path = require("node:path");
        const runsFile = path.join(__dirname, "runs");
        const n = (fs.existsSync(runsFile) ? fs.readFileSync(runsFile, "utf8").length : 0) + 1;
        fs.appendFileSync(runsFile, "1");
        if (n === 1) {
          console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));
        } else {
          console.log(JSON.stringify({ code: 0, state: "ready", details: { origin: "http://127.0.0.1:4310" } }));
        }
      `,
      { autoRetryDelaysMs: [50] },
    );
    await fTransition.host.start();
    try {
      await waitForInstaller(() =>
        expect(fTransition.localServer.status().phase).toBe("ready"),
      );
      const w = mocks.views.at(-1)!.webContents;
      await vi.waitFor(() => expect(w.getURL()).toBe("http://127.0.0.1:4310"));
      const beforeCrashLoads = w.loadURL.mock.calls.length;
      w.emit("render-process-gone", {}, { reason: "crashed" });
      w.loading = false;
      fTransition.windowManager.show();
      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(w.loadURL.mock.calls.length).toBeGreaterThan(beforeCrashLoads);
      expect(w.loadURL).toHaveBeenLastCalledWith("http://127.0.0.1:4310");
      expect(
        readFileSync(path.join(fTransition.installerDirectory, "runs"), "utf8")
          .length,
      ).toBe(2);
    } finally {
      await fTransition.host.stop("quit");
    }
  });

  it("propagates pure black OLED theme variant captured from the workspace to cold-start recovery across restart (P2-4)", async () => {
    const sharedVariantFile = path.join(tempDirectory(), "shell-theme.json");
    // Session 1: workspace loads with localStorage linger.theme="black" while config.theme="dark".
    const f1 = setupColdStartStack(
      `console.log(JSON.stringify({ code: 0, state: "ready", details: { origin: "http://127.0.0.1:4310" } }));`,
      { theme: "dark", themeVariantFile: sharedVariantFile },
    );
    await f1.host.start();
    try {
      await waitForInstaller(() =>
        expect(f1.localServer.status().phase).toBe("ready"),
      );
      const w = mocks.views.at(-1)!.webContents;
      await vi.waitFor(() => expect(w.getURL()).toBe("http://127.0.0.1:4310"));
      w.executeJavaScript.mockResolvedValueOnce("black" as never);
      w.emit("did-finish-load");
      await vi.waitFor(() =>
        expect(readFileSync(sharedVariantFile, "utf8")).toContain('"black"'),
      );
    } finally {
      await f1.host.stop("quit");
    }

    // Session 2 (after reboot): cold start fails -> recovery shell renders with data-theme="black".
    const f2 = setupColdStartStack(
      `console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));`,
      {
        theme: "dark",
        themeVariantFile: sharedVariantFile,
        autoRetryDelaysMs: [],
      },
    );
    await f2.host.start();
    try {
      await waitForInstaller(() =>
        expect(f2.localServer.status().phase).toBe("failed"),
      );
      const appHandler = mocks.protocolHandlers.get("app")!;
      const htmlBlack = await (
        await appHandler(new Request(COLD_START_RECOVERY_URL))
      ).text();
      expect(htmlBlack).toContain('data-theme="black"');

      // Explicit light theme override takes precedence over persisted black.
      f2.config.update({ theme: "light" });
      const htmlLight = await (
        await appHandler(new Request(COLD_START_RECOVERY_URL))
      ).text();
      expect(htmlLight).toContain('data-theme="light"');
    } finally {
      await f2.host.stop("quit");
    }
  });

  it("wraps installer spawn ENOENT without PID in structured INSTALLER_SPAWN_FAILED without leaking paths in status, logs, or diagnostics (P2-6)", async () => {
    mocks.forceSpawnEnoent.enabled = true;
    const f = setupColdStartStack("process.exit(42)", {
      autoRetryDelaysMs: [],
    });
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("failed"),
      );
      const state = f.windowManager.coldStartRecoveryState()!;
      expect(state.diagnostics.errorCode).toBe("INSTALLER_SPAWN_FAILED");
      expect(state.diagnostics.causeCode).toBe("ENOENT");
      expect(state.diagnostics.stage).toBe("installer_resume");
      expect(state.diagnosticsText).not.toContain("r1-missing-installer");
      expect(state.diagnosticsText).not.toContain(f.root);

      const statusMessage = f.localServer.status().message;
      expect(statusMessage).toBe(
        "The installer resume failed to start (ENOENT).",
      );
      expect(statusMessage).not.toContain("r1-missing-installer");
      expect(statusMessage).not.toContain(f.root);

      const failedLog = f.logs.find(
        (entry) => entry.event === "local_server.resume_failed",
      );
      expect(failedLog?.fields?.error_code).toBe("INSTALLER_SPAWN_FAILED");
      expect(failedLog?.fields?.cause_code).toBe("ENOENT");
      const loggedError =
        typeof failedLog?.fields?.error === "string"
          ? failedLog.fields.error
          : "";
      expect(loggedError).toBe(
        "The installer resume failed to start (ENOENT).",
      );
      expect(loggedError).not.toContain("r1-missing-installer");
      expect(loggedError).not.toContain(f.root);
    } finally {
      mocks.forceSpawnEnoent.enabled = false;
      await f.host.stop("quit");
    }
  });

  it("surfaces honest manual-recovery reason when beforeResume fails or blockForManualRecovery triggers (P2-5)", async () => {
    const f = setupColdStartStack(
      `console.log(JSON.stringify({ code: 0, state: "ready", details: { origin: "http://127.0.0.1:4310" } }));`,
      {
        beforeResume: async () => {
          throw new Error(
            "V2 rollback database restore failed at /Users/secret/backup.sql",
          );
        },
      },
    );
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("failed"),
      );
      const state = f.windowManager.coldStartRecoveryState()!;
      expect(state.reason).toBe("manual-recovery");
      expect(state.diagnostics.stage).toBe("before_resume");
      expect(state.diagnostics.errorCode).toBe("BEFORE_RESUME_FAILED");
      expect(state.diagnosticsText).not.toContain("/Users/secret");
    } finally {
      await f.host.stop("quit");
    }
  });

  it("deduplicates bursts of retry, Cmd+R, show, and renderer crash across active delay and in-flight installer (Appendix D)", async () => {
    const f = setupColdStartStack(
      `
        const fs = require("node:fs");
        const path = require("node:path");
        const file = path.join(__dirname, "runs");
        fs.appendFileSync(file, "1");
        const count = fs.readFileSync(file, "utf8").length;
        setTimeout(
          () => console.log(JSON.stringify(
            count === 1
              ? { code: 1, details: { causeCode: "COMMAND_TIMEOUT" } }
              : { code: 0, details: { origin: "http://127.0.0.1:4310" } }
          )),
          180,
        );
      `,
      { autoRetryDelaysMs: [700] },
    );
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.windowManager.coldStartRecoveryState()?.phase).toBe(
          "auto-retrying",
        ),
      );
      const w = mocks.views.at(-1)!.webContents;
      const burst = () => {
        for (let i = 0; i < 6; i += 1) {
          f.bus.emit("local-server.retry");
          w.emit(
            "before-input-event",
            { preventDefault: vi.fn() },
            {
              key: "r",
              type: "keyDown",
              meta: process.platform === "darwin",
              control: process.platform !== "darwin",
              alt: false,
            },
          );
          f.windowManager.show();
        }
        w.emit("render-process-gone", {}, { reason: "crashed" });
      };
      const runs = () =>
        readFileSync(path.join(f.installerDirectory, "runs"), "utf8").length;
      burst();
      await waitForInstaller(() => expect(runs()).toBe(2));
      burst();
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("ready"),
      );
      await vi.waitFor(() => expect(w.getURL()).toBe("http://127.0.0.1:4310"));
      w.emit("did-finish-load");
      expect(f.windowManager.coldStartRecoveryState()).toBeUndefined();
      const postRecoveryReload = { preventDefault: vi.fn() };
      w.emit("before-input-event", postRecoveryReload, {
        key: "r",
        type: "keyDown",
        meta: process.platform === "darwin",
        control: process.platform !== "darwin",
        alt: false,
      });
      expect(postRecoveryReload.preventDefault).not.toHaveBeenCalled();
      expect(runs()).toBe(2);
    } finally {
      await f.host.stop("quit");
    }
  });

  it("blocks concurrent Cmd+R, direct retry, and duplicate reset during requestRecoveryReset() and ignores late exit (R2 P1-1)", async () => {
    const f = setupColdStartStack(
      `
        const fs = require("node:fs");
        const path = require("node:path");
        fs.appendFileSync(path.join(__dirname, "runs"), "1");
        console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));
      `,
      { autoRetryDelaysMs: [] },
    );
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("failed"),
      );
      const w = mocks.views.at(-1)!.webContents;
      await vi.waitFor(() => expect(w.getURL()).toBe(COLD_START_RECOVERY_URL));
      w.emit("did-finish-load");

      let phaseAtSetupOpen: string | undefined;
      let setupOpenCount = 0;
      f.bus.on("setup.open", () => {
        setupOpenCount += 1;
        phaseAtSetupOpen = f.localServer.status().phase;
      });

      // Trigger reset and synchronously race Cmd+R, direct retry, and a second reset
      // before the async unlink/unenroll finishes.
      const reset1 = f.localServer.requestRecoveryReset();
      const reset2 = f.localServer.requestRecoveryReset();
      const cmdREvent = { preventDefault: vi.fn() };
      w.emit("before-input-event", cmdREvent, {
        key: "r",
        type: "keyDown",
        meta: process.platform === "darwin",
        control: process.platform !== "darwin",
        alt: false,
      });
      f.bus.emit("local-server.retry");

      const [accepted1, accepted2] = await Promise.all([reset1, reset2]);
      expect(accepted1).toBe(true);
      expect(accepted2).toBe(true);
      expect(cmdREvent.preventDefault).toHaveBeenCalledOnce();
      expect(setupOpenCount).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, 120));
      const runs = readFileSync(
        path.join(f.installerDirectory, "runs"),
        "utf8",
      ).length;
      expect([
        phaseAtSetupOpen,
        runs,
        f.localServer.status().phase,
        f.windowManager.coldStartRecoveryState()?.phase,
      ]).toEqual(["idle", 1, "idle", undefined]);
      expect(
        existsSync(path.join(f.home, "desktop", "local-server.json")),
      ).toBe(false);
    } finally {
      await f.host.stop("quit");
    }

    // Sub-case: late installer exit output after local-server.reset aborts an active run
    // must never overwrite idle state or re-open the recovery page.
    const fLate = setupColdStartStack(
      `
        const fs = require("node:fs");
        const path = require("node:path");
        fs.appendFileSync(path.join(__dirname, "runs"), "1");
        process.on("SIGTERM", () => {
          setTimeout(() => {
            console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));
            process.exit(1);
          }, 80);
        });
        setInterval(() => {}, 1000);
      `,
      { autoRetryDelaysMs: [] },
    );
    await fLate.host.start();
    try {
      await waitForInstaller(() =>
        expect(existsSync(path.join(fLate.installerDirectory, "runs"))).toBe(
          true,
        ),
      );
      let lateSetupOpened = false;
      fLate.bus.on("setup.open", () => {
        lateSetupOpened = true;
      });
      fLate.bus.emit("local-server.reset");
      await waitForInstaller(() => expect(lateSetupOpened).toBe(true));
      await new Promise((resolve) => setTimeout(resolve, 140));
      expect(fLate.localServer.status().phase).toBe("idle");
      expect(fLate.windowManager.coldStartRecoveryState()).toBeUndefined();
    } finally {
      await fLate.host.stop("quit");
    }
  });

  it("restores interrupted failed state on outermost release() when suspendRecovery interrupts manual retry before #resumeInner (R2 P1-2)", async () => {
    const f = setupColdStartStack(
      `
        const fs = require("node:fs");
        const path = require("node:path");
        const file = path.join(__dirname, "runs");
        fs.appendFileSync(file, "1");
        const count = fs.readFileSync(file, "utf8").length;
        console.log(JSON.stringify(
          count === 1
            ? { code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }
            : { code: 0, state: "ready", details: { origin: "http://127.0.0.1:4310" } }
        ));
      `,
      { autoRetryDelaysMs: [] },
    );
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("failed"),
      );
      const w = mocks.views.at(-1)!.webContents;
      await vi.waitFor(() => expect(w.getURL()).toBe(COLD_START_RECOVERY_URL));
      w.emit("did-finish-load");

      // Emit manual retry (synchronously pushes retrying ack and enters #readRecord),
      // then immediately suspendRecovery before installer starts.
      f.bus.emit("local-server.retry");
      expect(f.windowManager.coldStartRecoveryState()?.phase).toBe("retrying");

      const releaseOuter = await f.localServer.suspendRecovery("outer");
      const releaseInner = await f.localServer.suspendRecovery("inner");

      // Releasing inner nested suspend must NOT prematurely restore failed state.
      releaseInner();
      expect(f.windowManager.coldStartRecoveryState()?.phase).toBe("retrying");

      // Outermost release (even called twice) must synchronously restore interrupted failed state.
      releaseOuter();
      releaseOuter();
      expect(f.localServer.status().phase).toBe("failed");
      expect(f.windowManager.coldStartRecoveryState()?.phase).toBe("failed");
      expect(f.windowManager.coldStartRecoveryState()?.reason).toBe(
        "interrupted",
      );
      expect(
        readFileSync(path.join(f.installerDirectory, "runs"), "utf8").length,
      ).toBe(1);

      // First Cmd+R must now work and launch strictly 1 new installer run -> ready.
      const reloadEvent = { preventDefault: vi.fn() };
      w.emit("before-input-event", reloadEvent, {
        key: "r",
        type: "keyDown",
        meta: process.platform === "darwin",
        control: process.platform !== "darwin",
        alt: false,
      });
      expect(reloadEvent.preventDefault).toHaveBeenCalledOnce();
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("ready"),
      );
      expect(
        readFileSync(path.join(f.installerDirectory, "runs"), "utf8").length,
      ).toBe(2);
    } finally {
      await f.host.stop("quit");
    }

    // Sub-case: after interrupted release(), requestRecoveryReset() is also accepted immediately.
    const fReset = setupColdStartStack(
      `console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));`,
      { autoRetryDelaysMs: [] },
    );
    await fReset.host.start();
    try {
      await waitForInstaller(() =>
        expect(fReset.localServer.status().phase).toBe("failed"),
      );
      fReset.bus.emit("local-server.retry");
      const release = await fReset.localServer.suspendRecovery("release_check");
      release();
      expect(fReset.windowManager.coldStartRecoveryState()?.phase).toBe(
        "failed",
      );
      expect(await fReset.localServer.requestRecoveryReset()).toBe(true);
      expect(fReset.localServer.status().phase).toBe("idle");
    } finally {
      await fReset.host.stop("quit");
    }
  });

  it("caps render-process-gone reloads across 8 rapid did-finish-load -> crash cycles within 10s (R2 P2-3)", async () => {
    const f = setupColdStartStack(
      `
        const fs = require("node:fs");
        const path = require("node:path");
        fs.appendFileSync(path.join(__dirname, "runs"), "1");
        console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));
      `,
      { autoRetryDelaysMs: [] },
    );
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("failed"),
      );
      const w = mocks.views.at(-1)!.webContents;
      await vi.waitFor(() => expect(w.getURL()).toBe(COLD_START_RECOVERY_URL));
      const initialLoads = w.loadURL.mock.calls.length;

      for (let i = 0; i < 8; i += 1) {
        w.emit("did-finish-load");
        w.emit("render-process-gone", {}, { reason: "crashed" });
      }

      const extraLoads = w.loadURL.mock.calls.length - initialLoads;
      expect(extraLoads).toBeLessThanOrEqual(3);
      expect(w.loadURL.mock.calls.at(-1)?.[0]).toMatch(
        /^app:\/\/offline\/\?failed=/,
      );
      const crashWarns = f.logs.filter(
        (entry) => entry.event === "window.render_process_gone",
      );
      expect(crashWarns.length).toBeLessThanOrEqual(3);
      expect(
        crashWarns.filter((entry) => entry.fields?.limit_reached === true),
      ).toHaveLength(1);
      expect(
        readFileSync(path.join(f.installerDirectory, "runs"), "utf8").length,
      ).toBe(1);
    } finally {
      await f.host.stop("quit");
    }
  });

  it("uses registerAppScheme() without supportFetchAPI, removes GET /startup-recovery/state, and gates POST /startup-recovery/sync with CSRF checks (R2 P2-4)", async () => {
    registerAppScheme();
    expect(mocks.registeredSchemes).toEqual([
      { scheme: "app", privileges: { standard: true, secure: true } },
    ]);

    const f = setupColdStartStack(
      `console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));`,
      { autoRetryDelaysMs: [] },
    );
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("failed"),
      );
      const w = mocks.views.at(-1)!.webContents;
      await vi.waitFor(() => expect(w.getURL()).toBe(COLD_START_RECOVERY_URL));
      const appHandler = mocks.protocolHandlers.get("app")!;

      // Unprotected GET /startup-recovery/state must no longer exist.
      const legacyGet = await appHandler(
        new Request("app://shell/startup-recovery/state"),
      );
      expect(legacyGet.status).toBe(404);

      const pageHtml = await (
        await appHandler(new Request(COLD_START_RECOVERY_URL))
      ).text();
      const token =
        /name="linger-recovery-token"\s+content="([0-9a-f]{64})"/u.exec(
          pageHtml,
        )?.[1];
      expect(token).toMatch(/^[0-9a-f]{64}$/);
      w.emit("did-finish-load");

      // Untrusted / missing-token / GET sync requests must be rejected with 403.
      const badGet = await appHandler(
        new Request("app://shell/startup-recovery/sync"),
      );
      expect(badGet.status).toBe(403);
      const badToken = await appHandler(
        new Request("app://shell/startup-recovery/sync", {
          method: "POST",
          headers: {
            origin: "app://shell",
            referer: COLD_START_RECOVERY_URL,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "token=deadbeef",
        }),
      );
      expect(badToken.status).toBe(403);

      // Trusted POST /startup-recovery/sync pushes authoritative state with revision.
      w.executeJavaScript.mockClear();
      const validSync = await appHandler(
        new Request("app://shell/startup-recovery/sync", {
          method: "POST",
          headers: {
            origin: "app://shell",
            referer: COLD_START_RECOVERY_URL,
            "sec-fetch-dest": "document",
            "sec-fetch-mode": "navigate",
            "content-type": "application/x-www-form-urlencoded",
          },
          body: `token=${token}&syncSeq=7`,
        }),
      );
      expect(validSync.status).toBe(204);
      expect(w.executeJavaScript).toHaveBeenCalledWith(
        expect.stringContaining("window.__lingerUpdateColdStartRecovery?.("),
      );
      expect(w.executeJavaScript).toHaveBeenCalledWith(
        expect.stringContaining('"revision":'),
      );
      expect(w.executeJavaScript).toHaveBeenCalledWith(
        expect.stringContaining('"syncAck":true'),
      );
      expect(w.executeJavaScript).toHaveBeenCalledWith(
        expect.stringContaining('"syncSeq":7'),
      );
    } finally {
      await f.host.stop("quit");
    }
  });

  it("syncs dark <-> black theme via applyShellTheme without nativeTheme updated, refuses symlinks, and fences non-local or cross-navigation writes (R2 P2-5)", async () => {
    const sharedVariantFile = path.join(tempDirectory(), "shell-theme.json");
    const f1 = setupColdStartStack(
      `console.log(JSON.stringify({ code: 0, state: "ready", details: { origin: "http://127.0.0.1:4310" } }));`,
      { theme: "dark", themeVariantFile: sharedVariantFile },
    );
    await f1.host.start();
    try {
      await waitForInstaller(() =>
        expect(f1.localServer.status().phase).toBe("ready"),
      );
      const w = mocks.views.at(-1)!.webContents;
      await vi.waitFor(() => expect(w.getURL()).toBe("http://127.0.0.1:4310"));
      // Initial load: dark.
      w.executeJavaScript.mockResolvedValueOnce("dark" as never);
      w.emit("did-finish-load");
      await vi.waitFor(() =>
        expect(readFileSync(sharedVariantFile, "utf8")).toContain('"dark"'),
      );

      // Switch dark -> black -> dark inside same dark native appearance (no nativeTheme "updated"),
      // verifying effective 0600 file mode and zero leftover temp files.
      for (const target of ["black", "dark", "black"] as const) {
        w.executeJavaScript.mockResolvedValueOnce(target as never);
        applyShellTheme("dark");
        await vi.waitFor(() =>
          expect(JSON.parse(readFileSync(sharedVariantFile, "utf8"))).toEqual({
            theme: target,
          }),
        );
        if (process.platform !== "win32") {
          expect(statSync(sharedVariantFile).mode & 0o777).toBe(0o600);
        }
        expect(readdirSync(path.dirname(sharedVariantFile))).toEqual([
          path.basename(sharedVariantFile),
        ]);
      }

      // Cross-navigation fence: if navigation starts before executeJavaScript resolves,
      // stale result ("light") must NOT overwrite persisted "black".
      let resolveStale!: (value: unknown) => void;
      w.executeJavaScript.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStale = resolve;
          }) as never,
      );
      applyShellTheme("dark");
      w.emit(
        "did-start-navigation",
        {},
        "http://127.0.0.1:4310/other",
        false,
        true,
      );
      resolveStale("light");
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(readFileSync(sharedVariantFile, "utf8")).toContain('"black"');

      // Non-local server must NEVER read or overwrite the local sidecar.
      f1.config.update({ localServer: false });
      w.executeJavaScript.mockClear();
      applyShellTheme("dark");
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(w.executeJavaScript).not.toHaveBeenCalled();
      expect(readFileSync(sharedVariantFile, "utf8")).toContain('"black"');
    } finally {
      await f1.host.stop("quit");
    }

    // Symlink refusal test on both write and read.
    const symlinkDir = tempDirectory();
    const targetFile = path.join(symlinkDir, "outside-secret.json");
    writeFileSync(targetFile, '{"theme":"black","secret":"untouched"}\n');
    const symlinkPath = path.join(symlinkDir, "theme-symlink.json");
    symlinkSync(targetFile, symlinkPath);

    const fSym = setupColdStartStack(
      `console.log(JSON.stringify({ code: 0, state: "ready", details: { origin: "http://127.0.0.1:4310" } }));`,
      { theme: "dark", themeVariantFile: symlinkPath },
    );
    await fSym.host.start();
    try {
      await waitForInstaller(() =>
        expect(fSym.localServer.status().phase).toBe("ready"),
      );
      const w = mocks.views.at(-1)!.webContents;
      await vi.waitFor(() => expect(w.getURL()).toBe("http://127.0.0.1:4310"));
      w.executeJavaScript.mockResolvedValueOnce("light" as never);
      w.emit("did-finish-load");
      await vi.waitFor(() =>
        expect(
          fSym.logs.some(
            (entry) => entry.event === "window.theme_variant_write_rejected",
          ),
        ).toBe(true),
      );
      expect(readFileSync(targetFile, "utf8")).toBe(
        '{"theme":"black","secret":"untouched"}\n',
      );
    } finally {
      await fSym.host.stop("quit");
    }

    // Cold-start recovery read must also refuse the symlink and fall back to "dark".
    const fSymRead = setupColdStartStack(
      `console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));`,
      {
        theme: "dark",
        themeVariantFile: symlinkPath,
        autoRetryDelaysMs: [],
      },
    );
    await fSymRead.host.start();
    try {
      await waitForInstaller(() =>
        expect(fSymRead.localServer.status().phase).toBe("failed"),
      );
      const appHandler = mocks.protocolHandlers.get("app")!;
      const html = await (
        await appHandler(new Request(COLD_START_RECOVERY_URL))
      ).text();
      expect(html).toContain('data-theme="dark"');
      expect(html).not.toContain('data-theme="black"');
      expect(
        fSymRead.logs.some(
          (entry) => entry.event === "window.theme_variant_read_rejected",
        ),
      ).toBe(true);
    } finally {
      await fSymRead.host.stop("quit");
    }
  });

  it("does not self-deadlock for 30s when manual retry beforeResume re-entrantly calls suspendRecovery (R2 P2-7)", async () => {
    let calls = 0;
    let suspendDurationMs = -1;
    const ref: { localServer?: LocalServerModule } = {};
    const f = setupColdStartStack(
      `console.log(JSON.stringify({ code: 0, state: "ready", details: { origin: "http://127.0.0.1:4310" } }));`,
      {
        autoRetryDelaysMs: [],
        beforeResume: async () => {
          calls += 1;
          if (calls === 1) {
            throw new Error("initial beforeResume failure");
          }
          const t0 = performance.now();
          const release =
            await ref.localServer!.suspendRecovery("rollback:fixture");
          suspendDurationMs = performance.now() - t0;
          await new Promise((resolve) => setTimeout(resolve, 10));
          release();
        },
      },
    );
    ref.localServer = f.localServer;
    await f.host.start();
    try {
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("failed"),
      );
      expect(f.windowManager.coldStartRecoveryState()?.reason).toBe(
        "manual-recovery",
      );

      // Manual retry invokes beforeResume, which re-entrantly calls suspendRecovery().
      // Must return immediately without hitting the 30s SUSPEND_RESUME_WAIT_MS timeout.
      f.bus.emit("local-server.retry");
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("ready"),
      );
      expect(calls).toBe(2);
      expect(suspendDurationMs).toBeGreaterThanOrEqual(0);
      expect(suspendDurationMs).toBeLessThan(1_000);
    } finally {
      await f.host.stop("quit");
    }
  });

  it("interrupts hung manual-retry readRecord synchronously on suspendRecovery, restores interrupted state on release, and blocks late reads from launching a second installer (R3 P1 Appendix H)", async () => {
    const script = `
      const fs = require("node:fs");
      const path = require("node:path");
      const file = path.join(__dirname, "runs");
      fs.appendFileSync(file, "x");
      const count = fs.readFileSync(file, "utf8").length;
      setTimeout(
        () => console.log(JSON.stringify(
          count === 1
            ? { code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }
            : { code: 0, state: "ready", details: { origin: "http://127.0.0.1:4310" } }
        )),
        count === 1 ? 10 : 120,
      );
    `;
    const runsOf = (dir: string) =>
      readFileSync(path.join(dir, "runs"), "utf8").length;

    // Branch 1 (Appendix H verbatim): hung readFile + nested suspend -> outer release
    // restores failed/interrupted fast (<2s, never 30s) -> Cmd+R + requestRecoveryReset()
    // succeeds cleanly and late readFile never launches installer #2.
    const f1 = setupColdStartStack(script, { autoRetryDelaysMs: [] });
    let releaseRead1!: () => void;
    mocks.fsFaults.holdReadPromise = new Promise<void>((resolve) => {
      releaseRead1 = resolve;
    });
    const startedAt = performance.now();
    await f1.host.start();
    try {
      await waitForInstaller(() =>
        expect(f1.localServer.status().phase).toBe("failed"),
      );
      mocks.fsFaults.holdReadFile = path.join(
        f1.home,
        "desktop",
        "local-server.json",
      );
      f1.bus.emit("local-server.retry");
      await vi.waitFor(() => expect(mocks.fsFaults.holdReadEntered).toBe(true));

      const [outer, inner] = await Promise.all([
        f1.localServer.suspendRecovery("outer"),
        f1.localServer.suspendRecovery("inner"),
      ]);
      inner();
      inner();
      expect(f1.windowManager.coldStartRecoveryState()?.phase).toBe("retrying");
      outer();
      outer();
      const elapsedMs = Math.floor(performance.now() - startedAt);
      const stateAtRelease = f1.windowManager.coldStartRecoveryState();
      expect(elapsedMs).toBeLessThan(3_000);
      expect(stateAtRelease?.phase).toBe("failed");
      expect(stateAtRelease?.reason).toBe("interrupted");

      const w = mocks.views.at(-1)!.webContents;
      const reloadEvent = { preventDefault: vi.fn() };
      w.emit("before-input-event", reloadEvent, {
        key: "r",
        type: "keyDown",
        meta: process.platform === "darwin",
        control: process.platform !== "darwin",
        alt: false,
      });
      expect(reloadEvent.preventDefault).toHaveBeenCalledOnce();

      const accepted = await f1.localServer.requestRecoveryReset();
      mocks.fsFaults.holdReadFile = "";
      releaseRead1();
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect([
        stateAtRelease?.phase,
        stateAtRelease?.reason,
        accepted,
        runsOf(f1.installerDirectory),
        f1.localServer.status().phase,
      ]).toEqual(["failed", "interrupted", true, 1, "idle"]);
    } finally {
      mocks.fsFaults.holdReadFile = "";
      releaseRead1();
      await f1.host.stop("quit");
    }

    // Branch 2: hung readFile #1 cancelled by suspend -> release -> Cmd+R starts
    // retry #2 (unblocked) -> late readFile #1 returns without clobbering retry #2
    // or launching a 3rd installer; retry #2 recovers to ready.
    const f2 = setupColdStartStack(script, { autoRetryDelaysMs: [] });
    let releaseRead2!: () => void;
    mocks.fsFaults.holdReadEntered = false;
    mocks.fsFaults.holdReadPromise = new Promise<void>((resolve) => {
      releaseRead2 = resolve;
    });
    await f2.host.start();
    try {
      await waitForInstaller(() =>
        expect(f2.localServer.status().phase).toBe("failed"),
      );
      mocks.fsFaults.holdReadFile = path.join(
        f2.home,
        "desktop",
        "local-server.json",
      );
      f2.bus.emit("local-server.retry");
      await vi.waitFor(() => expect(mocks.fsFaults.holdReadEntered).toBe(true));

      const release = await f2.localServer.suspendRecovery("pause_read");
      release();
      expect(f2.windowManager.coldStartRecoveryState()?.phase).toBe("failed");
      expect(f2.windowManager.coldStartRecoveryState()?.reason).toBe(
        "interrupted",
      );

      // Unblock new reads for retry #2 while retry #1's stale read resolves mid-flight.
      mocks.fsFaults.holdReadFile = "";
      const w = mocks.views.at(-1)!.webContents;
      w.emit(
        "before-input-event",
        { preventDefault: vi.fn() },
        {
          key: "r",
          type: "keyDown",
          meta: process.platform === "darwin",
          control: process.platform !== "darwin",
          alt: false,
        },
      );
      releaseRead2();
      await waitForInstaller(() =>
        expect(f2.localServer.status().phase).toBe("ready"),
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(runsOf(f2.installerDirectory)).toBe(2);
    } finally {
      mocks.fsFaults.holdReadFile = "";
      releaseRead2();
      await f2.host.stop("quit");
    }

    // Branch 3: hung readFile cancelled by suspend -> takeover reaches ready ->
    // release keeps ready and late readFile is ignored.
    const f3 = setupColdStartStack(script, { autoRetryDelaysMs: [] });
    let releaseRead3!: () => void;
    mocks.fsFaults.holdReadEntered = false;
    mocks.fsFaults.holdReadPromise = new Promise<void>((resolve) => {
      releaseRead3 = resolve;
    });
    await f3.host.start();
    try {
      await waitForInstaller(() =>
        expect(f3.localServer.status().phase).toBe("failed"),
      );
      mocks.fsFaults.holdReadFile = path.join(
        f3.home,
        "desktop",
        "local-server.json",
      );
      f3.bus.emit("local-server.retry");
      await vi.waitFor(() => expect(mocks.fsFaults.holdReadEntered).toBe(true));

      const release = await f3.localServer.suspendRecovery("gateway_takeover");
      mocks.fsFaults.holdReadFile = "";
      await f3.localServer.resumeLocalServicesFromGatewayMode();
      release();
      releaseRead3();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(f3.localServer.status().phase).toBe("ready");
      expect(f3.windowManager.coldStartRecoveryState()).toBeUndefined();
      expect(runsOf(f3.installerDirectory)).toBe(2);
    } finally {
      mocks.fsFaults.holdReadFile = "";
      releaseRead3();
      await f3.host.stop("quit");
    }

    // Branch 4 (Appendix G): external suspendRecovery still drains an active beforeResume
    // preflight (does not short-circuit beforeResume), while internal re-entrant suspend passes.
    let preflightCount = 0;
    let externalDone = false;
    let preflightWaiting = false;
    let releasePreflight!: () => void;
    const preflightHold = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    const ref4: { localServer?: LocalServerModule } = {};
    const f4 = setupColdStartStack(script, {
      autoRetryDelaysMs: [],
      beforeResume: async () => {
        preflightCount += 1;
        if (preflightCount === 1) throw new Error("preflight");
        const own = await ref4.localServer!.suspendRecovery("internal");
        own();
        preflightWaiting = true;
        await preflightHold;
      },
    });
    ref4.localServer = f4.localServer;
    await f4.host.start();
    try {
      await waitForInstaller(() =>
        expect(f4.localServer.status().phase).toBe("failed"),
      );
      f4.bus.emit("local-server.retry");
      await vi.waitFor(() => expect(preflightWaiting).toBe(true));

      const external = f4.localServer
        .suspendRecovery("resource_manager_restart")
        .then((release) => {
          externalDone = true;
          return release;
        });
      for (let i = 0; i < 6; i += 1) f4.bus.emit("local-server.retry");
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(externalDone).toBe(false);

      releasePreflight();
      const end = await external;
      end();
      end();
      expect(preflightCount).toBe(2);
      expect(f4.windowManager.coldStartRecoveryState()?.reason).toBe(
        "interrupted",
      );
      expect(await f4.localServer.requestRecoveryReset()).toBe(true);
    } finally {
      releasePreflight();
      await f4.host.stop("quit");
    }
  });

  it("refuses to declare reset success or open setup when removing local-server.json fails with EBUSY, while staying idle on normal reset bursts (R3 P2-A Appendix I)", async () => {
    const script = `
      const fs = require("node:fs");
      const path = require("node:path");
      const file = path.join(__dirname, "runs");
      fs.appendFileSync(file, "x");
      console.log(JSON.stringify({ code: 1, state: "failed" }));
    `;
    const runsOf = (dir: string) =>
      readFileSync(path.join(dir, "runs"), "utf8").length;

    // 1. EBUSY failure during rm(local-server.json): must return false for all
    //    coalesced callers, emit 0 setup.open, retain actionable failed recovery
    //    state and record file, and succeed cleanly once the fault clears.
    const fErr = setupColdStartStack(script, { autoRetryDelaysMs: [] });
    let openedErr = 0;
    fErr.bus.on("setup.open", () => {
      openedErr += 1;
    });
    await fErr.host.start();
    try {
      await waitForInstaller(() =>
        expect(fErr.localServer.status().phase).toBe("failed"),
      );
      const recordPath = path.join(fErr.home, "desktop", "local-server.json");
      mocks.fsFaults.failRmTarget = recordPath;
      const [accepted1, accepted2] = await Promise.all([
        fErr.localServer.requestRecoveryReset(),
        fErr.localServer.requestRecoveryReset(),
      ]);
      expect([
        accepted1,
        accepted2,
        openedErr,
        fErr.localServer.status().phase,
        fErr.windowManager.coldStartRecoveryState()?.phase,
        existsSync(recordPath),
      ]).toEqual([false, false, 0, "failed", "failed", true]);

      // Clearing fault lets a subsequent reset complete normally.
      mocks.fsFaults.failRmTarget = "";
      expect(await fErr.localServer.requestRecoveryReset()).toBe(true);
      expect(openedErr).toBe(1);
      expect(fErr.localServer.status().phase).toBe("idle");
      expect(existsSync(recordPath)).toBe(false);
    } finally {
      mocks.fsFaults.failRmTarget = "";
      await fErr.host.stop("quit");
    }

    // 2. Normal reset control: retry + Cmd+R burst before, during, and after
    //    setup.open keeps exactly 1 setup.open, 1 installer run, and idle state.
    const fOk = setupColdStartStack(script, { autoRetryDelaysMs: [] });
    let openedOk = 0;
    const burst = () => {
      for (let i = 0; i < 6; i += 1) {
        fOk.bus.emit("local-server.retry");
        mocks.views.at(-1)!.webContents.emit(
          "before-input-event",
          { preventDefault: vi.fn() },
          {
            key: "r",
            type: "keyDown",
            meta: process.platform === "darwin",
            control: process.platform !== "darwin",
            alt: false,
          },
        );
      }
    };
    fOk.bus.on("setup.open", () => {
      openedOk += 1;
      burst();
    });
    await fOk.host.start();
    try {
      await waitForInstaller(() =>
        expect(fOk.localServer.status().phase).toBe("failed"),
      );
      const resetting = fOk.localServer.requestRecoveryReset();
      fOk.bus.emit("local-server.reset");
      burst();
      expect(await resetting).toBe(true);
      burst();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect([
        openedOk,
        runsOf(fOk.installerDirectory),
        fOk.localServer.status().phase,
        fOk.windowManager.coldStartRecoveryState()?.phase,
      ]).toEqual([1, 1, "idle", undefined]);
    } finally {
      await fOk.host.stop("quit");
    }
  });

  it("enforces a true sliding 10-second cap of at most 3 crash-triggered loads across first-crash boundary (R3 P2-C Appendix G)", async () => {
    const f = setupColdStartStack(
      `console.log(JSON.stringify({ code: 1, state: "failed", details: { causeCode: "COMMAND_TIMEOUT" } }));`,
      { autoRetryDelaysMs: [] },
    );
    await f.host.start();
    let now = 0;
    const dateSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      await waitForInstaller(() =>
        expect(f.localServer.status().phase).toBe("failed"),
      );
      const w = mocks.views.at(-1)!.webContents;
      await vi.waitFor(() => expect(w.getURL()).toBe(COLD_START_RECOVERY_URL));

      const loadTimestamps: number[] = [];
      for (const t of [100_000, 109_700, 109_800, 110_100, 110_200, 110_300]) {
        now = t;
        const before = w.loadURL.mock.calls.length;
        w.emit("did-finish-load");
        w.emit("render-process-gone", {}, { reason: "crashed" });
        if (w.loadURL.mock.calls.length > before) {
          loadTimestamps.push(t);
        }
        const trailingTenSeconds = loadTimestamps.filter(
          (ts) => ts > t - 10_000,
        );
        expect(trailingTenSeconds.length).toBeLessThanOrEqual(3);
      }
      expect(loadTimestamps).toEqual([100_000, 109_700, 109_800, 110_100]);
    } finally {
      dateSpy.mockRestore();
      await f.host.stop("quit");
    }
  });
});
