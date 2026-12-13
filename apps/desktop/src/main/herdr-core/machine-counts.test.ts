import http from "node:http";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";

import { CompanionGateway } from "../companion/gateway.js";
import { PairingManager, ensureHostId } from "../companion/pairing.js";
import { silentLog, tempDirectory } from "../test-support.js";
import { HerdrCoreLocalBridge } from "./local-bridge.js";
import {
  countTerminalsByMachine,
  enrichMachinesWithTerminalCounts,
} from "./machine-counts.js";
import type { HerdrCoreTransport } from "./protocol.js";
import type { HerdrCoreMachine, HerdrCoreTerminal } from "./types.js";

function makeTerminal(
  overrides: Partial<HerdrCoreTerminal> & { readonly address: string },
): HerdrCoreTerminal {
  return {
    state: "live",
    cwd: "/srv/app",
    argv: ["sh"],
    labels: {},
    cols: 120,
    rows: 36,
    created_ms: 1_732_670_000_000,
    ...overrides,
  };
}

function createRpcMock(
  onRpc: (method: string, params: Record<string, unknown>) => unknown,
) {
  const connectTransport = async (): Promise<HerdrCoreTransport> => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    let lineBuf = "";

    clientToServer.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf8");
      while (true) {
        const nl = lineBuf.indexOf("\n");
        if (nl === -1) break;
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as {
          readonly id?: number;
          readonly method: string;
          readonly params?: Record<string, unknown>;
        };
        if (req.method === "hello") {
          serverToClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              result: {
                generation: 1,
                framed: false,
                version: "0.1.21",
                core: { id: "core-hub", name: "mac-hub" },
              },
            })}\n`,
          );
          continue;
        }
        try {
          const result = onRpc(req.method, req.params ?? {});
          serverToClient.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`,
          );
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          serverToClient.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: req.id,
              error: {
                code: -32000,
                message,
                data: { kind: "unavailable" },
              },
            })}\n`,
          );
        }
      }
    });

    return {
      readable: serverToClient,
      writable: clientToServer,
      close: () => {
        clientToServer.end();
        serverToClient.end();
      },
    };
  };

  return { connectTransport };
}

function httpGetJson(
  port: number,
  path: string,
  bearerToken: string,
): Promise<{ readonly status: number; readonly body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method: "GET",
        headers: { authorization: `Bearer ${bearerToken}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("herdr-core machine live/blocked count aggregation", () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("counts live and blocked terminals per remote machine while ignoring finished terminals", () => {
    const terminals: HerdrCoreTerminal[] = [
      makeTerminal({
        address: "remote-a/t1",
        status: { state: "blocked", kind: "permission", msg: "Approve?" },
      }),
      makeTerminal({
        address: "remote-a/t2",
        status: { state: "working", msg: "Building" },
      }),
      makeTerminal({
        address: "remote-a/t3",
        state: "finished",
        status: { state: "blocked", msg: "Stale finished prompt" },
      }),
      makeTerminal({
        address: "remote-b/t1",
        status: { state: "idle" },
      }),
      makeTerminal({
        address: "t0",
        status: { state: "blocked" },
      }),
      makeTerminal({
        address: "local/t2",
        status: { state: "working" },
      }),
    ];

    const counts = countTerminalsByMachine(terminals);
    expect(counts.liveByMachine.get("remote-a")).toBe(2);
    expect(counts.blockedByMachine.get("remote-a")).toBe(1);
    expect(counts.liveByMachine.get("remote-b")).toBe(1);
    expect(counts.blockedByMachine.get("remote-b")).toBeUndefined();
    expect(counts.liveByMachine.get("local")).toBe(2);
    expect(counts.blockedByMachine.get("local")).toBe(1);

    const machines: HerdrCoreMachine[] = [
      {
        name: "remote-a",
        host: "10.0.0.10",
        state: "connected",
        version: "0.1.21",
      },
      {
        name: "remote-b",
        host: "10.0.0.11",
        state: "connected",
        version: "0.1.21",
      },
      {
        name: "remote-c",
        host: "10.0.0.12",
        state: "disconnected",
        version: "0.1.21",
      },
    ];
    expect(enrichMachinesWithTerminalCounts(machines, terminals)).toEqual([
      {
        name: "remote-a",
        host: "10.0.0.10",
        state: "connected",
        version: "0.1.21",
        live_count: 2,
        blocked_count: 1,
      },
      {
        name: "remote-b",
        host: "10.0.0.11",
        state: "connected",
        version: "0.1.21",
        live_count: 1,
        blocked_count: 0,
      },
      {
        name: "remote-c",
        host: "10.0.0.12",
        state: "disconnected",
        version: "0.1.21",
        live_count: 0,
        blocked_count: 0,
      },
    ]);

    // When terminal listing is unavailable (null), preserve existing counts or clamp to 0.
    expect(
      enrichMachinesWithTerminalCounts(
        [
          { name: "remote-a", live_count: 3, blocked_count: 1 },
          { name: "remote-b", live_count: -2 },
        ],
        null,
      ),
    ).toEqual([
      { name: "remote-a", live_count: 3, blocked_count: 1 },
      { name: "remote-b", live_count: 0, blocked_count: 0 },
    ]);
  });

  it("populates remote machine live_count and blocked_count consistently on local bridge and Companion Direct Bridge", async () => {
    const rawMachines: HerdrCoreMachine[] = [
      {
        id: "mach-a",
        name: "remote-a",
        host: "10.0.0.10",
        state: "connected",
        version: "0.1.21",
      },
      {
        id: "mach-b",
        name: "remote-b",
        host: "10.0.0.11",
        state: "connected",
        version: "0.1.21",
      },
    ];
    const allTerminals: HerdrCoreTerminal[] = [
      makeTerminal({
        address: "remote-a/t1",
        status: { state: "blocked", kind: "permission", msg: "Allow?" },
      }),
      makeTerminal({
        address: "remote-a/t2",
        status: { state: "working", msg: "Running tests" },
      }),
      makeTerminal({
        address: "remote-a/t3",
        state: "finished",
        status: { state: "blocked", msg: "Old exit" },
      }),
      makeTerminal({
        address: "remote-b/t1",
        status: { state: "idle" },
      }),
    ];

    const mock = createRpcMock((method, params) => {
      switch (method) {
        case "server.status":
          return {
            version: "0.1.21",
            core: { id: "core-hub", name: "mac-hub" },
            pid: 9001,
            uptime_ms: 42_000,
            live: 3,
            finished: 1,
          };
        case "terminal.list":
          return {
            terminals:
              params.all === true
                ? allTerminals
                : allTerminals.filter((t) => t.state === "live"),
            machines: rawMachines,
            hidden_finished: 1,
          };
        case "machine.list":
          return { machines: rawMachines };
        default:
          return { ok: true };
      }
    });

    const bridge = new HerdrCoreLocalBridge({
      dialTargetOverride: () => ({ connectTransport: mock.connectTransport }),
      log: silentLog,
    });
    const bridgePort = await bridge.start();
    cleanups.push(() => bridge.stop());

    const dataDir = tempDirectory();
    const hostId = ensureHostId(dataDir);
    const pairing = new PairingManager({
      directory: dataDir,
      hostId,
      getHostName: () => "Mac Hub",
      getTlsFingerprint: () => "",
      getTenantId: () => "t-1",
      mintDeviceSession: async () => ({
        sessionCookie: "sess-1",
        sessionMode: "dedicated",
        tenantId: "t-1",
      }),
      logoutDedicatedSession: async () => {},
      log: silentLog,
    });
    const activePairing = pairing.openPairingWindow();
    const paired = await pairing.pair({
      pin: activePairing.pin,
      device_name: "Test Phone",
      platform: "android",
    });
    expect(paired.ok).toBe(true);
    if (!paired.ok) throw new Error("pairing failed");

    const gateway = new CompanionGateway({
      bindHost: "127.0.0.1",
      port: 0,
      tls: false,
      pairing,
      hostId,
      getHostName: () => "Mac Hub",
      desktopVersion: "0.16.20",
      getTeamHubBaseUrl: () => undefined,
      getDocumentRuntimeUrl: () => undefined,
      getHerdrCoreBridge: () => bridge,
      getStatusSnapshot: () => ({
        computer_id: "comp-1",
        daemon_connection: "online",
        runtime_state: "ready",
        active_operations: 0,
        prevent_sleep: false,
        local_server_phase: "ready",
        local_models_degraded: false,
        server_url_mode: "local",
      }),
      log: silentLog,
    });
    const gwPort = await gateway.start();
    cleanups.push(() => gateway.stop());

    const expectedMachines = [
      expect.objectContaining({
        id: "mach-a",
        name: "remote-a",
        host: "10.0.0.10",
        state: "connected",
        version: "0.1.21",
        live_count: 2,
        blocked_count: 1,
      }),
      expect.objectContaining({
        id: "mach-b",
        name: "remote-b",
        host: "10.0.0.11",
        state: "connected",
        version: "0.1.21",
        live_count: 1,
        blocked_count: 0,
      }),
    ];

    const bridgePaths = [
      "/herdr-core/status",
      "/herdr-core/terminals?all=true",
      "/herdr-core/terminals?machine=remote-b",
      "/herdr-core/machines",
    ];
    for (const p of bridgePaths) {
      const res = await httpGetJson(bridgePort, p, bridge.token());
      expect(res.status).toBe(200);
      expect((res.body as { readonly machines: unknown[] }).machines).toEqual(
        expectedMachines,
      );
    }

    const companionPaths = [
      "/companion/v1/herdr-core/status",
      "/companion/v1/herdr-core/terminals?all=true",
      "/companion/v1/herdr-core/machines",
    ];
    for (const p of companionPaths) {
      const res = await httpGetJson(gwPort, p, paired.payload.token);
      expect(res.status).toBe(200);
      expect((res.body as { readonly machines: unknown[] }).machines).toEqual(
        expectedMachines,
      );
    }
  });

  it("degrades /machines cleanly to zero counts when terminal.list RPC fails", async () => {
    const mock = createRpcMock((method) => {
      if (method === "machine.list") {
        return {
          machines: [
            {
              name: "remote-a",
              host: "10.0.0.10",
              state: "connected",
              version: "0.1.21",
            },
          ],
        };
      }
      if (method === "terminal.list") {
        throw new Error("terminal.list temporarily unavailable");
      }
      return { ok: true };
    });

    const bridge = new HerdrCoreLocalBridge({
      dialTargetOverride: () => ({ connectTransport: mock.connectTransport }),
      log: silentLog,
    });
    const bridgePort = await bridge.start();
    cleanups.push(() => bridge.stop());

    const res = await httpGetJson(
      bridgePort,
      "/herdr-core/machines",
      bridge.token(),
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      machines: [
        {
          name: "remote-a",
          host: "10.0.0.10",
          state: "connected",
          version: "0.1.21",
          live_count: 0,
          blocked_count: 0,
        },
      ],
    });
  });
});
