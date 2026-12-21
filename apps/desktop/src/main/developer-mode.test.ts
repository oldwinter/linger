import { EventEmitter } from "node:events";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEVELOPER_MODE_IPC } from "../shared/developer-mode-api.js";
import { ConfigStore, desktopConfig, strictDesktopConfig } from "./config.js";
import { registerDeveloperModeIpc } from "./desktop-ipc-developer-mode.js";
import {
  DEFAULT_DEVELOPER_MODE_CONFIG,
  SANITIZED_CDP_SWITCHES,
  applyStartupCdpSwitches,
  buildDeveloperModeState,
  computeDeveloperModeRestartRequired,
  initialCdpRuntimeStatus,
  isValidCdpPort,
  parseCdpPortValue,
  parseCliCdpArgs,
  probeLoopbackCdpEndpoint,
  readPersistedDeveloperModeSync,
  resolveStartupCdpDecision,
} from "./developer-mode.js";
import { EventBus, type ModuleContext } from "./modules.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-devmode-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("developer-mode CDP port validation and CLI parsing (P0-1)", () => {
  it("accepts only integer ports in 1024..65534 and rejects 65535 and malformed values", () => {
    expect(isValidCdpPort(1024)).toBe(true);
    expect(isValidCdpPort(9222)).toBe(true);
    expect(isValidCdpPort(65534)).toBe(true);

    expect(isValidCdpPort(0)).toBe(false);
    expect(isValidCdpPort(-1)).toBe(false);
    expect(isValidCdpPort(80)).toBe(false);
    expect(isValidCdpPort(1023)).toBe(false);
    expect(isValidCdpPort(65535)).toBe(false);
    expect(isValidCdpPort(65536)).toBe(false);
    expect(isValidCdpPort(70000)).toBe(false);
    expect(isValidCdpPort(9222.5)).toBe(false);
    expect(isValidCdpPort(Number.NaN)).toBe(false);
    expect(isValidCdpPort("9222")).toBe(false);

    expect(parseCdpPortValue("9222")).toBe(9222);
    expect(parseCdpPortValue("65534")).toBe(65534);
    expect(parseCdpPortValue("65535")).toBeUndefined();
    expect(parseCdpPortValue("0")).toBeUndefined();
    expect(parseCdpPortValue("-1")).toBeUndefined();
    expect(parseCdpPortValue("80")).toBeUndefined();
    expect(parseCdpPortValue("70000")).toBeUndefined();
    expect(parseCdpPortValue("9222foo")).toBeUndefined();
    expect(parseCdpPortValue("9222 ")).toBeUndefined();
    expect(parseCdpPortValue("9222\n")).toBeUndefined();
    expect(parseCdpPortValue("+9222")).toBeUndefined();
  });

  it("handles = and space forms, -- terminator, missing values, and conflicting repeats", () => {
    expect(parseCliCdpArgs(["--remote-debugging-port=9333"])).toEqual({
      hasPortFlag: true,
      port: 9333,
      invalidPortFlag: false,
      hasAddressFlag: false,
      hasAllowOriginsFlag: false,
    });

    expect(
      parseCliCdpArgs([
        "--remote-debugging-address",
        "0.0.0.0",
        "--remote-allow-origins=*",
        "--remote-debugging-port",
        "9444",
      ]),
    ).toEqual({
      hasPortFlag: true,
      port: 9444,
      invalidPortFlag: false,
      hasAddressFlag: true,
      hasAllowOriginsFlag: true,
    });

    // Respects `--` end-of-options sentinel.
    expect(parseCliCdpArgs(["--", "--remote-debugging-port=9229"])).toEqual({
      hasPortFlag: false,
      invalidPortFlag: false,
      hasAddressFlag: false,
      hasAllowOriginsFlag: false,
    });

    // Missing trailing value or next flag fails closed.
    expect(parseCliCdpArgs(["--remote-debugging-port"]).invalidPortFlag).toBe(
      true,
    );
    expect(
      parseCliCdpArgs(["--remote-debugging-port", "--other-flag"])
        .invalidPortFlag,
    ).toBe(true);

    // Conflicting duplicate ports fail closed.
    expect(
      parseCliCdpArgs([
        "--remote-debugging-port=9222",
        "--remote-debugging-port=9223",
      ]),
    ).toMatchObject({ hasPortFlag: true, invalidPortFlag: true });
    expect(
      parseCliCdpArgs([
        "--remote-debugging-port=9222",
        "--remote-debugging-port=9222foo",
      ]).invalidPortFlag,
    ).toBe(true);
  });

  it("always strips pre-existing CDP switches before writing canonical 127.0.0.1 switches", () => {
    const dir = makeTempDir();
    const ops: Array<{
      op: "remove" | "append";
      name: string;
      value?: string;
    }> = [];
    const cmdLine = {
      removeSwitch: (name: string) => ops.push({ op: "remove", name }),
      appendSwitch: (name: string, value?: string) =>
        ops.push({ op: "append", name, value }),
    };

    // Hostile CLI args: 0.0.0.0 + allow-origins=* + space-separated port 9229.
    const validDecision = resolveStartupCdpDecision({
      argv: [
        "--remote-debugging-address=0.0.0.0",
        "--remote-allow-origins=*",
        "--remote-debugging-port",
        "9229",
      ],
      userDataDir: dir,
    });
    applyStartupCdpSwitches(cmdLine, validDecision);
    expect(ops).toEqual([
      { op: "remove", name: "remote-debugging-port" },
      { op: "remove", name: "remote-debugging-address" },
      { op: "remove", name: "remote-allow-origins" },
      { op: "append", name: "remote-debugging-address", value: "127.0.0.1" },
      { op: "append", name: "remote-debugging-port", value: "9229" },
    ]);

    // Hostile invalid port (65535 / 0 / 9222foo) strips all switches and appends nothing.
    for (const badArgv of [
      ["--remote-debugging-port=0"],
      ["--remote-debugging-port=-1"],
      ["--remote-debugging-port=80"],
      ["--remote-debugging-port=65535"],
      ["--remote-debugging-port=70000"],
      ["--remote-debugging-port=9222foo"],
      ["--remote-debugging-port"],
      [
        "--remote-debugging-port=9222",
        "--remote-debugging-port=9229",
        "--remote-debugging-address=0.0.0.0",
        "--remote-allow-origins=*",
      ],
    ]) {
      const badOps: Array<{ op: string; name: string; value?: string }> = [];
      const badDecision = resolveStartupCdpDecision({
        argv: badArgv,
        userDataDir: dir,
      });
      expect(badDecision.active).toBe(false);
      applyStartupCdpSwitches(
        {
          removeSwitch: (name) => badOps.push({ op: "remove", name }),
          appendSwitch: (name, value) =>
            badOps.push({ op: "append", name, value }),
        },
        badDecision,
      );
      expect(badOps).toEqual(
        SANITIZED_CDP_SWITCHES.map((name) => ({ op: "remove", name })),
      );
    }
  });
});

describe("resolveStartupCdpDecision schema parity (P0-2)", () => {
  it("defaults to CDP disabled with zero switches when config is absent", () => {
    const dir = makeTempDir();
    const decision = resolveStartupCdpDecision({ argv: [], userDataDir: dir });
    expect(decision).toEqual({
      active: false,
      source: "disabled",
      host: "127.0.0.1",
      removeSwitches: SANITIZED_CDP_SWITCHES,
      switches: [],
    });
  });

  it("fails closed when config.json is corrupt, has invalid developerMode field types, or invalid top-level fields", () => {
    const corruptDir = makeTempDir();
    writeFileSync(path.join(corruptDir, "config.json"), "{not-json", "utf8");
    expect(readPersistedDeveloperModeSync(corruptDir)).toEqual(
      DEFAULT_DEVELOPER_MODE_CONFIG,
    );
    expect(
      resolveStartupCdpDecision({ argv: [], userDataDir: corruptDir }).active,
    ).toBe(false);

    // Invalid developerMode.enabled (string) paired with cdpEnabled: true -> fail closed!
    const badDevFieldDir = makeTempDir();
    writeFileSync(
      path.join(badDevFieldDir, "config.json"),
      JSON.stringify({
        developerMode: { enabled: "yes", cdpEnabled: true, cdpPort: 9222 },
      }),
      "utf8",
    );
    expect(readPersistedDeveloperModeSync(badDevFieldDir)).toEqual(
      DEFAULT_DEVELOPER_MODE_CONFIG,
    );
    expect(
      resolveStartupCdpDecision({ argv: [], userDataDir: badDevFieldDir })
        .active,
    ).toBe(false);

    // Invalid top-level field (numeric serverUrl) -> ConfigStore marks unreadable -> fail closed!
    const badTopLevelDir = makeTempDir();
    writeFileSync(
      path.join(badTopLevelDir, "config.json"),
      JSON.stringify({
        serverUrl: 12345,
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 9222 },
      }),
      "utf8",
    );
    expect(
      new ConfigStore(path.join(badTopLevelDir, "config.json")).unreadable(),
    ).toBeDefined();
    expect(readPersistedDeveloperModeSync(badTopLevelDir)).toEqual(
      DEFAULT_DEVELOPER_MODE_CONFIG,
    );
    expect(
      resolveStartupCdpDecision({ argv: [], userDataDir: badTopLevelDir })
        .active,
    ).toBe(false);

    // Invalid port 65535 -> fail closed!
    const badPortDir = makeTempDir();
    writeFileSync(
      path.join(badPortDir, "config.json"),
      JSON.stringify({
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 65535 },
      }),
      "utf8",
    );
    expect(
      resolveStartupCdpDecision({ argv: [], userDataDir: badPortDir }).active,
    ).toBe(false);

    // P0-3: Known fields that desktopConfig wraps with `.catch(...)` MUST fail
    // closed during pre-ready CDP startup validation (installId, airgap.enabled, theme).
    for (const invalidKnownConfig of [
      {
        installId: 12345,
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 9222 },
      },
      {
        airgap: { enabled: "true" },
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 9222 },
      },
      {
        theme: 42,
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 9222 },
      },
      {
        shortcuts: { worldRadioNextEnabled: "yes" },
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 9222 },
      },
      {
        pointChat: { opacity: "opaque" },
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 9222 },
      },
      {
        pointChat: { privacyExclusions: "not-an-array" },
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 9222 },
      },
      {
        pointChat: {
          quickActions: [
            { id: "dup", kind: "explain", label: "A" },
            { id: "dup", kind: "translate", label: "B" },
          ],
        },
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 9222 },
      },
    ]) {
      const invalidFieldDir = makeTempDir();
      writeFileSync(
        path.join(invalidFieldDir, "config.json"),
        JSON.stringify(invalidKnownConfig),
        "utf8",
      );
      expect(readPersistedDeveloperModeSync(invalidFieldDir)).toEqual(
        DEFAULT_DEVELOPER_MODE_CONFIG,
      );
      expect(
        resolveStartupCdpDecision({ argv: [], userDataDir: invalidFieldDir })
          .active,
      ).toBe(false);
    }

    // Strict schema must stay in exact key parity with desktopConfig.
    expect(Object.keys(strictDesktopConfig.shape).sort()).toEqual(
      Object.keys(desktopConfig.shape).sort(),
    );
  });

  it("keeps enabled and cdpEnabled independent when config is valid", () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        developerMode: { enabled: false, cdpEnabled: true, cdpPort: 9225 },
      }),
      "utf8",
    );

    const decision = resolveStartupCdpDecision({ argv: [], userDataDir: dir });
    expect(decision).toEqual({
      active: true,
      source: "config",
      host: "127.0.0.1",
      port: 9225,
      removeSwitches: SANITIZED_CDP_SWITCHES,
      switches: [
        ["remote-debugging-address", "127.0.0.1"],
        ["remote-debugging-port", "9225"],
      ],
    });
  });

  it("sets platform-accurate cliOverrideExitHint (P2-1)", () => {
    const dir = makeTempDir();
    const decision = resolveStartupCdpDecision({
      argv: ["--remote-debugging-port=9229"],
      userDataDir: dir,
    });
    expect(
      initialCdpRuntimeStatus(decision, {
        platform: "darwin",
        isPackaged: true,
      }),
    ).toMatchObject({
      active: true,
      source: "cli",
      bindState: "pending",
      cliPort: 9229,
      cliOverrideExitHint: "restart_clears_cli",
    });
    expect(
      initialCdpRuntimeStatus(decision, {
        platform: "win32",
        isPackaged: true,
      }),
    ).toMatchObject({
      cliOverrideExitHint: "relaunch_without_cli",
    });
    expect(
      initialCdpRuntimeStatus(decision, {
        platform: "linux",
        isPackaged: true,
      }),
    ).toMatchObject({
      cliOverrideExitHint: "relaunch_without_cli",
    });
  });
});

describe("probeLoopbackCdpEndpoint (P1-2)", () => {
  function fakeRequest(
    behavior: (
      opts: http.RequestOptions,
      req: EventEmitter & {
        destroy: ReturnType<typeof vi.fn>;
        end: () => void;
      },
      cb: (
        res: EventEmitter & {
          statusCode?: number;
          resume: ReturnType<typeof vi.fn>;
          destroy: ReturnType<typeof vi.fn>;
        },
      ) => void,
    ) => void,
  ): typeof http.request {
    return ((
      opts: http.RequestOptions,
      cb?: (res: http.IncomingMessage) => void,
    ) => {
      const req = Object.assign(new EventEmitter(), {
        destroy: vi.fn(),
        end: () => {
          behavior(
            opts,
            req as never,
            cb as unknown as (
              res: EventEmitter & {
                statusCode?: number;
                resume: ReturnType<typeof vi.fn>;
                destroy: ReturnType<typeof vi.fn>;
              },
            ) => void,
          );
        },
      });
      return req as unknown as http.ClientRequest;
    }) as typeof http.request;
  }

  it("reports listening only on valid loopback /json/version with Protocol-Version and matching ws://127.0.0.1:<port>/devtools/...", async () => {
    let seenOpts: http.RequestOptions | undefined;
    const reqImpl = fakeRequest((opts, _req, cb) => {
      seenOpts = opts;
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        resume: vi.fn(),
        destroy: vi.fn(),
      });
      cb(res);
      res.emit(
        "data",
        Buffer.from(
          JSON.stringify({
            Browser: "Chrome/136.0.0.0",
            "Protocol-Version": "1.3",
            webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/abc",
          }),
        ),
      );
      res.emit("end");
    });

    const state = await probeLoopbackCdpEndpoint(9222, { request: reqImpl });
    expect(state).toBe("listening");
    expect(seenOpts?.hostname).toBe("127.0.0.1");
    expect(seenOpts?.port).toBe(9222);
    expect(seenOpts?.path).toBe("/json/version");
    expect(seenOpts?.agent).toBe(false);
    expect(
      (seenOpts?.headers as Record<string, unknown> | undefined)?.Origin,
    ).toBeUndefined();
  });

  it("rejects spoofed plain HTTP JSON with only Browser field or non-loopback ws URL as port_in_use", async () => {
    const spoofedBrowserOnly = fakeRequest((_opts, _req, cb) => {
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        resume: vi.fn(),
        destroy: vi.fn(),
      });
      cb(res);
      res.emit("data", Buffer.from(JSON.stringify({ Browser: "FakeServer" })));
      res.emit("end");
    });
    expect(
      await probeLoopbackCdpEndpoint(9222, { request: spoofedBrowserOnly }),
    ).toBe("port_in_use");

    const spoofedRemoteWs = fakeRequest((_opts, _req, cb) => {
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        resume: vi.fn(),
        destroy: vi.fn(),
      });
      cb(res);
      res.emit(
        "data",
        Buffer.from(
          JSON.stringify({
            "Protocol-Version": "1.3",
            webSocketDebuggerUrl: "ws://0.0.0.0:9222/devtools/browser/abc",
          }),
        ),
      );
      res.emit("end");
    });
    expect(
      await probeLoopbackCdpEndpoint(9222, { request: spoofedRemoteWs }),
    ).toBe("port_in_use");
  });

  it("distinguishes ECONNREFUSED as not_listening instead of port_in_use", async () => {
    const refused = fakeRequest((_opts, req) => {
      const err = new Error("refused") as NodeJS.ErrnoException;
      err.code = "ECONNREFUSED";
      req.emit("error", err);
    });
    expect(await probeLoopbackCdpEndpoint(9222, { request: refused })).toBe(
      "not_listening",
    );
  });

  it("enforces an absolute deadline against slow-drip streaming responses", async () => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const destroySpy = vi.fn();
    const slowDrip = fakeRequest((_opts, req, cb) => {
      req.destroy = destroySpy;
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        resume: vi.fn(),
        destroy: vi.fn(),
      });
      cb(res);
      timer = setInterval(() => {
        res.emit("data", Buffer.from(" "));
      }, 20);
    });

    const startedAt = Date.now();
    try {
      const state = await probeLoopbackCdpEndpoint(9222, {
        request: slowDrip,
        timeoutMs: 80,
      });
      const elapsed = Date.now() - startedAt;
      expect(state).toBe("probe_failed");
      expect(elapsed).toBeLessThan(350);
      expect(destroySpy).toHaveBeenCalled();
    } finally {
      if (timer) clearInterval(timer);
    }
  });

  it("aborts in-flight probe cleanly when AbortSignal fires", async () => {
    const controller = new AbortController();
    const destroySpy = vi.fn();
    const hanging = fakeRequest((_opts, req) => {
      req.destroy = destroySpy;
    });
    const pending = probeLoopbackCdpEndpoint(9222, {
      request: hanging,
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    controller.abort();
    expect(await pending).toBe("probe_failed");
    expect(destroySpy).toHaveBeenCalled();
  });

  it("immediately destroys transport on non-200 slow-drip responses without leaking the connection (P1-1)", async () => {
    let serverClosedAt: number | undefined;
    let dripTimer: ReturnType<typeof setInterval> | undefined;
    const server = http.createServer();
    const serverClosed = new Promise<void>((resolve) => {
      server.on("request", (_req, res) => {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.write("not found");
        dripTimer = setInterval(() => {
          if (!res.destroyed) {
            res.write("drip");
          }
        }, 50);
        res.on("close", () => {
          serverClosedAt = Date.now();
          if (dripTimer) clearInterval(dripTimer);
          resolve();
        });
      });
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const port = (server.address() as AddressInfo).port;

    try {
      const settledAt = await probeLoopbackCdpEndpoint(port, {
        timeoutMs: 2_000,
      }).then((state) => {
        expect(state).toBe("port_in_use");
        return Date.now();
      });

      await Promise.race([
        serverClosed,
        new Promise<never>((_resolve, reject) =>
          setTimeout(
            () => reject(new Error("server socket stayed open after non-200")),
            500,
          ),
        ),
      ]);
      expect(serverClosedAt).toBeDefined();
      expect(Math.abs((serverClosedAt ?? 0) - settledAt)).toBeLessThan(300);
    } finally {
      if (dripTimer) clearInterval(dripTimer);
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("ConfigStore atomic persistence rollback (P1-1)", () => {
  it("keeps in-memory state unchanged and removes temp files when renameSync fails", () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "config.json");
    const store = new ConfigStore(configPath);
    store.update({
      developerMode: { enabled: false, cdpEnabled: false, cdpPort: 9222 },
    });

    // Replace config.json with a directory so renameSync(staged, configPath) throws EISDIR.
    rmSync(configPath, { force: true });
    mkdirSync(configPath);

    expect(() =>
      store.update({
        developerMode: { enabled: false, cdpEnabled: true, cdpPort: 9233 },
      }),
    ).toThrow();

    // Failed write must NOT leak cdpEnabled=true into in-memory snapshot or leave .tmp files.
    expect(store.get().developerMode).toEqual({
      enabled: false,
      cdpEnabled: false,
      cdpPort: 9222,
    });
    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual(
      [],
    );

    // Remove the obstruction and persist an unrelated change; cdpEnabled must still be false on disk.
    rmSync(configPath, { recursive: true, force: true });
    store.update({ theme: "dark" });
    const persisted = JSON.parse(readFileSync(configPath, "utf8")) as {
      theme?: string;
      developerMode?: { cdpEnabled?: boolean; cdpPort?: number };
    };
    expect(persisted.theme).toBe("dark");
    expect(persisted.developerMode?.cdpEnabled).toBe(false);
    expect(persisted.developerMode?.cdpPort).toBe(9222);
  });
});

describe("registerDeveloperModeIpc", () => {
  it("persists state, reuses installId as clientId, validates ports 1024..65534 strictly, and opens DevTools", async () => {
    const dir = makeTempDir();
    const config = new ConfigStore(path.join(dir, "config.json"));
    const installId = config.ensureInstallId();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sent: Array<{ channel: string; payload: unknown }> = [];
    const openDevTools = vi.fn(() => true);

    const ctx = {
      config,
      bus: new EventBus(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      get: vi.fn(),
    } as unknown as ModuleContext;

    const cleanup = registerDeveloperModeIpc(
      ctx,
      (channel, handler) => {
        handlers.set(channel, handler);
      },
      (channel, payload) => {
        sent.push({ channel, payload });
      },
      {
        initialCdpRuntime: initialCdpRuntimeStatus(
          resolveStartupCdpDecision({ argv: [], userDataDir: dir }),
        ),
        openDevTools,
      },
    );

    const initial = handlers.get(
      DEVELOPER_MODE_IPC.developerModeGetState,
    )!() as ReturnType<typeof buildDeveloperModeState>;
    expect(initial.enabled).toBe(false);
    expect(initial.cdpEnabled).toBe(false);
    expect(initial.cdpPort).toBe(9222);
    expect(initial.savedCdpAddress).toBe("127.0.0.1:9222");
    expect(initial.clientId).toBe(installId);
    expect(initial.restartRequired).toBe(false);
    expect(initial.devToolsAvailable).toBe(true);

    const afterDevOn = handlers.get(DEVELOPER_MODE_IPC.developerModeUpdate)!({
      enabled: true,
    }) as ReturnType<typeof buildDeveloperModeState>;
    expect(afterDevOn.enabled).toBe(true);
    expect(afterDevOn.restartRequired).toBe(false);

    const afterCdpOn = handlers.get(DEVELOPER_MODE_IPC.developerModeUpdate)!({
      cdpEnabled: true,
      cdpPort: 9234,
    }) as ReturnType<typeof buildDeveloperModeState>;
    expect(afterCdpOn.cdpEnabled).toBe(true);
    expect(afterCdpOn.cdpPort).toBe(9234);
    expect(afterCdpOn.savedCdpAddress).toBe("127.0.0.1:9234");
    expect(afterCdpOn.restartRequired).toBe(true);
    expect(sent.length).toBeGreaterThanOrEqual(2);

    expect(() =>
      handlers.get(DEVELOPER_MODE_IPC.developerModeUpdate)!({ cdpPort: 80 }),
    ).toThrow();
    expect(() =>
      handlers.get(DEVELOPER_MODE_IPC.developerModeUpdate)!({ cdpPort: 65535 }),
    ).toThrow();
    expect(() =>
      handlers.get(DEVELOPER_MODE_IPC.developerModeUpdate)!({
        serverUrl: "https://evil.example",
      }),
    ).toThrow();

    expect(
      handlers.get(DEVELOPER_MODE_IPC.developerModeOpenDevTools)!(),
    ).toEqual({ ok: true });
    expect(openDevTools).toHaveBeenCalledTimes(1);

    cleanup();
  });

  it("aborts in-flight probe on cleanup and reports probe results accurately", async () => {
    const dir = makeTempDir();
    const config = new ConfigStore(path.join(dir, "config.json"));
    config.ensureInstallId();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sent: Array<{ channel: string; payload: unknown }> = [];
    let receivedSignal: AbortSignal | undefined;

    const ctx = {
      config,
      bus: new EventBus(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      get: vi.fn(),
    } as unknown as ModuleContext;

    const cleanup = registerDeveloperModeIpc(
      ctx,
      (channel, handler) => handlers.set(channel, handler),
      (channel, payload) => sent.push({ channel, payload }),
      {
        initialCdpRuntime: {
          active: true,
          host: "127.0.0.1",
          port: 9222,
          address: "127.0.0.1:9222",
          source: "config",
          bindState: "pending",
        },
        probeCdpPort: async (_port, opts) => {
          receivedSignal = opts?.signal;
          return "not_listening";
        },
      },
    );

    await vi.waitFor(() => {
      const current = handlers.get(
        DEVELOPER_MODE_IPC.developerModeGetState,
      )!() as ReturnType<typeof buildDeveloperModeState>;
      expect(current.cdpRuntime.bindState).toBe("not_listening");
    });
    expect(receivedSignal).toBeDefined();
    expect(sent.at(-1)?.channel).toBe(
      DEVELOPER_MODE_IPC.developerModeStateEvent,
    );
    expect(
      computeDeveloperModeRestartRequired(
        { cdpEnabled: true, cdpPort: 9222 },
        {
          active: true,
          host: "127.0.0.1",
          port: 9229,
          address: "127.0.0.1:9229",
          source: "cli",
          bindState: "listening",
          cliPort: 9229,
        },
      ),
    ).toBe(false);

    cleanup();
    expect(receivedSignal?.aborted).toBe(true);
  });
});
