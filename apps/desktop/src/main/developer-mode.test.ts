import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { DEVELOPER_MODE_IPC } from "../shared/developer-mode-api.js";
import { ConfigStore } from "./config.js";
import { registerDeveloperModeIpc } from "./desktop-ipc-developer-mode.js";
import {
  DEFAULT_DEVELOPER_MODE_CONFIG,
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

describe("developer-mode CDP port validation and CLI parsing", () => {
  it("accepts only integer ports in 1024..65535", () => {
    expect(isValidCdpPort(1024)).toBe(true);
    expect(isValidCdpPort(9222)).toBe(true);
    expect(isValidCdpPort(65535)).toBe(true);

    expect(isValidCdpPort(0)).toBe(false);
    expect(isValidCdpPort(80)).toBe(false);
    expect(isValidCdpPort(1023)).toBe(false);
    expect(isValidCdpPort(65536)).toBe(false);
    expect(isValidCdpPort(9222.5)).toBe(false);
    expect(isValidCdpPort(Number.NaN)).toBe(false);
    expect(isValidCdpPort("9222")).toBe(false);

    expect(parseCdpPortValue("9222")).toBe(9222);
    expect(parseCdpPortValue("80")).toBeUndefined();
    expect(parseCdpPortValue("9222 ")).toBeUndefined();
    expect(parseCdpPortValue("9222\n")).toBeUndefined();
    expect(parseCdpPortValue("+9222")).toBeUndefined();
    expect(parseCdpPortValue("65536")).toBeUndefined();
  });

  it("parses --remote-debugging-port in both = and space forms and tracks address flag", () => {
    expect(parseCliCdpArgs(["--remote-debugging-port=9333"])).toEqual({
      hasPortFlag: true,
      port: 9333,
      hasAddressFlag: false,
    });
    expect(
      parseCliCdpArgs([
        "--remote-debugging-address=127.0.0.1",
        "--remote-debugging-port",
        "9444",
      ]),
    ).toEqual({
      hasPortFlag: true,
      port: 9444,
      hasAddressFlag: true,
    });
    expect(parseCliCdpArgs(["--remote-debugging-port=80"])).toEqual({
      hasPortFlag: true,
      hasAddressFlag: false,
    });
  });
});

describe("resolveStartupCdpDecision security contract", () => {
  it("defaults to CDP disabled with zero switches when config is absent", () => {
    const dir = makeTempDir();
    const decision = resolveStartupCdpDecision({ argv: [], userDataDir: dir });
    expect(decision).toEqual({
      active: false,
      source: "disabled",
      host: "127.0.0.1",
      switches: [],
    });
  });

  it("fails closed when config.json is corrupt or has an invalid port", () => {
    const corruptDir = makeTempDir();
    writeFileSync(path.join(corruptDir, "config.json"), "{not-json", "utf8");
    expect(readPersistedDeveloperModeSync(corruptDir)).toEqual(
      DEFAULT_DEVELOPER_MODE_CONFIG,
    );
    expect(
      resolveStartupCdpDecision({ argv: [], userDataDir: corruptDir }).active,
    ).toBe(false);

    const badPortDir = makeTempDir();
    writeFileSync(
      path.join(badPortDir, "config.json"),
      JSON.stringify({
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 80 },
      }),
      "utf8",
    );
    expect(
      resolveStartupCdpDecision({ argv: [], userDataDir: badPortDir }).active,
    ).toBe(false);
  });

  it("always binds strictly to 127.0.0.1 and never appends --remote-allow-origins", () => {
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
      switches: [
        ["remote-debugging-address", "127.0.0.1"],
        ["remote-debugging-port", "9225"],
      ],
    });
    expect(
      decision.switches.some(([name]) => name.includes("allow-origins")),
    ).toBe(false);
  });

  it("gives CLI --remote-debugging-port precedence over persisted config and enforces 127.0.0.1 when address is omitted", () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 9222 },
      }),
      "utf8",
    );

    const decision = resolveStartupCdpDecision({
      argv: ["--remote-debugging-port=9299"],
      userDataDir: dir,
    });
    expect(decision).toEqual({
      active: true,
      source: "cli",
      host: "127.0.0.1",
      port: 9299,
      cliPort: 9299,
      switches: [["remote-debugging-address", "127.0.0.1"]],
    });
  });

  it("never falls back to persisted config when an invalid CLI port flag is supplied", () => {
    const dir = makeTempDir();
    writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        developerMode: { enabled: true, cdpEnabled: true, cdpPort: 9222 },
      }),
      "utf8",
    );

    const decision = resolveStartupCdpDecision({
      argv: ["--remote-debugging-port=99999"],
      userDataDir: dir,
    });
    expect(decision.active).toBe(false);
    expect(decision.switches).toEqual([]);
  });
});

describe("probeLoopbackCdpEndpoint", () => {
  function fakeRequest(
    behavior: (
      opts: http.RequestOptions,
      req: EventEmitter & {
        setTimeout: () => void;
        destroy: () => void;
        end: () => void;
      },
      cb: (
        res: EventEmitter & { statusCode?: number; resume: () => void },
      ) => void,
    ) => void,
  ): typeof http.request {
    return ((
      opts: http.RequestOptions,
      cb?: (res: http.IncomingMessage) => void,
    ) => {
      const req = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn(),
        destroy: vi.fn(),
        end: () => {
          behavior(
            opts,
            req as never,
            cb as unknown as (
              res: EventEmitter & { statusCode?: number; resume: () => void },
            ) => void,
          );
        },
      });
      return req as unknown as http.ClientRequest;
    }) as typeof http.request;
  }

  it("reports listening on valid loopback /json/version response without Origin header", async () => {
    let seenOpts: http.RequestOptions | undefined;
    const reqImpl = fakeRequest((opts, _req, cb) => {
      seenOpts = opts;
      const res = Object.assign(new EventEmitter(), {
        statusCode: 200,
        resume: vi.fn(),
      });
      cb(res);
      res.emit(
        "data",
        Buffer.from(
          JSON.stringify({
            Browser: "Chrome/136.0.0.0",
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

  it("reports port_in_use when another non-CDP service responds or refuses connection", async () => {
    const nonCdp = fakeRequest((_opts, _req, cb) => {
      const res = Object.assign(new EventEmitter(), {
        statusCode: 404,
        resume: vi.fn(),
      });
      cb(res);
    });
    expect(await probeLoopbackCdpEndpoint(9222, { request: nonCdp })).toBe(
      "port_in_use",
    );

    const refused = fakeRequest((_opts, req) => {
      const err = new Error("refused") as NodeJS.ErrnoException;
      err.code = "ECONNREFUSED";
      req.emit("error", err);
    });
    expect(await probeLoopbackCdpEndpoint(9222, { request: refused })).toBe(
      "port_in_use",
    );
  });
});

describe("registerDeveloperModeIpc", () => {
  it("persists state, reuses installId as clientId, validates ports strictly, and opens DevTools", async () => {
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

    // Enabling developer mode alone is instant (no restart required).
    const afterDevOn = handlers.get(DEVELOPER_MODE_IPC.developerModeUpdate)!({
      enabled: true,
    }) as ReturnType<typeof buildDeveloperModeState>;
    expect(afterDevOn.enabled).toBe(true);
    expect(afterDevOn.restartRequired).toBe(false);

    // Enabling CDP requires restart.
    const afterCdpOn = handlers.get(DEVELOPER_MODE_IPC.developerModeUpdate)!({
      cdpEnabled: true,
      cdpPort: 9234,
    }) as ReturnType<typeof buildDeveloperModeState>;
    expect(afterCdpOn.cdpEnabled).toBe(true);
    expect(afterCdpOn.cdpPort).toBe(9234);
    expect(afterCdpOn.savedCdpAddress).toBe("127.0.0.1:9234");
    expect(afterCdpOn.restartRequired).toBe(true);
    expect(sent.length).toBeGreaterThanOrEqual(2);

    // Rejects invalid ports and unknown keys strictly.
    expect(() =>
      handlers.get(DEVELOPER_MODE_IPC.developerModeUpdate)!({ cdpPort: 80 }),
    ).toThrow();
    expect(() =>
      handlers.get(DEVELOPER_MODE_IPC.developerModeUpdate)!({
        serverUrl: "https://evil.example",
      }),
    ).toThrow();

    // Open DevTools delegates to main window adapter.
    expect(
      handlers.get(DEVELOPER_MODE_IPC.developerModeOpenDevTools)!(),
    ).toEqual({ ok: true });
    expect(openDevTools).toHaveBeenCalledTimes(1);

    cleanup();
  });

  it("runs non-blocking loopback probe when CDP is active and updates bindState", async () => {
    const dir = makeTempDir();
    const config = new ConfigStore(path.join(dir, "config.json"));
    config.ensureInstallId();
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const sent: Array<{ channel: string; payload: unknown }> = [];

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
          bindState: "probe_failed",
        },
        probeCdpPort: async () => "port_in_use",
      },
    );

    await vi.waitFor(() => {
      const current = handlers.get(
        DEVELOPER_MODE_IPC.developerModeGetState,
      )!() as ReturnType<typeof buildDeveloperModeState>;
      expect(current.cdpRuntime.bindState).toBe("port_in_use");
    });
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
  });
});
