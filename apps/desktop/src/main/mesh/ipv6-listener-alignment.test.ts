import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CompanionGateway } from "../companion/gateway.js";
import {
  isHostCompatibleWithListenerFamily,
  listenWithDualStackFallback,
  resolveListenerAddressFamily,
  type DiscoveredAddresses,
  type DualStackListenServer,
} from "../companion/network.js";
import { PairingManager, ensureHostId } from "../companion/pairing.js";
import { ConfigStore } from "../config.js";
import { EventBus, type ModuleContext } from "../modules.js";
import { silentLog, tempDirectory } from "../test-support.js";
import { TailscaleMeshGateway } from "./gateway.js";
import { MeshInviteManager } from "./invite.js";
import { TailscaleMeshModule } from "./module.js";
import { buildHubReachableEndpoints } from "./tailscale-status.js";

const TAILSCALE_IPV6_ONLY = "fd7a:115c:a1e0::6330:f91d";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
});

function createMockServer(
  behavior: (
    port: number,
    host: string,
    emitter: EventEmitter,
  ) => {
    address?: net.AddressInfo | null;
    error?: NodeJS.ErrnoException;
  },
): {
  readonly server: DualStackListenServer;
  readonly listenCalls: { readonly port: number; readonly host: string }[];
} {
  const emitter = new EventEmitter();
  const listenCalls: { readonly port: number; readonly host: string }[] = [];
  let currentAddress: net.AddressInfo | null = null;
  const server: DualStackListenServer = {
    once: (event, listener) => emitter.once(event, listener),
    off: (event, listener) => emitter.off(event, listener),
    address: () => currentAddress,
    listen: (port, host, cb) => {
      listenCalls.push({ port, host });
      const outcome = behavior(port, host, emitter);
      queueMicrotask(() => {
        if (outcome.error) {
          emitter.emit("error", outcome.error);
          return;
        }
        currentAddress = outcome.address ?? null;
        cb?.();
        emitter.emit("listening");
      });
    },
  };
  return { server, listenCalls };
}

function makeErrno(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe("IPv6-only Tailscale listener and endpoint alignment (#2525)", () => {
  it("requests dual-stack :: by default and falls back to 0.0.0.0 only on IPv6-unavailable errors", async () => {
    const dualMock = createMockServer((port) => ({
      address: { address: "::", family: "IPv6", port },
    }));
    const dualResult = await listenWithDualStackFallback(dualMock.server, {
      port: 48220,
    });
    expect(dualMock.listenCalls).toEqual([{ port: 48220, host: "::" }]);
    expect(dualResult).toEqual({
      port: 48220,
      bindHost: "::",
      family: "dual",
    });

    const onFallback = vi.fn();
    const fallbackMock = createMockServer((port, host) => {
      if (host === "::") {
        return { error: makeErrno("EAFNOSUPPORT", "IPv6 disabled") };
      }
      return {
        address: { address: "0.0.0.0", family: "IPv4", port },
      };
    });
    const fallbackResult = await listenWithDualStackFallback(
      fallbackMock.server,
      { port: 48220, onIpv6Fallback: onFallback },
    );
    expect(fallbackMock.listenCalls).toEqual([
      { port: 48220, host: "::" },
      { port: 48220, host: "0.0.0.0" },
    ]);
    expect(onFallback).toHaveBeenCalledTimes(1);
    expect(fallbackResult).toEqual({
      port: 48220,
      bindHost: "0.0.0.0",
      family: "ipv4",
    });

    // EADDRINUSE must not fall back silently to 0.0.0.0.
    const inUseMock = createMockServer(() => ({
      error: makeErrno("EADDRINUSE", "port busy"),
    }));
    await expect(
      listenWithDualStackFallback(inUseMock.server, { port: 48220 }),
    ).rejects.toThrow("port busy");
    expect(inUseMock.listenCalls).toHaveLength(1);
  });

  it("filters advertised endpoints to match the active listener address family", () => {
    expect(resolveListenerAddressFamily(undefined)).toBe("dual");
    expect(resolveListenerAddressFamily("0.0.0.0")).toBe("ipv4");
    expect(resolveListenerAddressFamily("::1")).toBe("ipv6");
    expect(resolveListenerAddressFamily("::")).toBe("dual");

    expect(
      isHostCompatibleWithListenerFamily(TAILSCALE_IPV6_ONLY, "dual"),
    ).toBe(true);
    expect(
      isHostCompatibleWithListenerFamily(TAILSCALE_IPV6_ONLY, "ipv6"),
    ).toBe(true);
    expect(
      isHostCompatibleWithListenerFamily(TAILSCALE_IPV6_ONLY, "ipv4"),
    ).toBe(false);
    expect(isHostCompatibleWithListenerFamily("100.64.10.1", "ipv6")).toBe(
      false,
    );
    expect(
      isHostCompatibleWithListenerFamily("win-box.tailnet.ts.net", "ipv4"),
    ).toBe(true);

    const ipv6OnlyTailscale = {
      cliAvailable: false,
      running: true,
      selfIp: TAILSCALE_IPV6_ONLY,
      addresses: [TAILSCALE_IPV6_ONLY],
      peers: [],
    };
    expect(
      buildHubReachableEndpoints({
        port: 48220,
        tailscale: ipv6OnlyTailscale,
        listenerFamily: "dual",
      }),
    ).toEqual([
      {
        url: `http://[${TAILSCALE_IPV6_ONLY}]:48220`,
        kind: "tailscale",
      },
    ]);
    expect(
      buildHubReachableEndpoints({
        port: 48220,
        tailscale: ipv6OnlyTailscale,
        listenerFamily: "ipv4",
      }),
    ).toEqual([]);
  });

  it("Hub module requests a dual-stack :: listener when advertising IPv6-only Tailscale endpoints and omits IPv6 URLs on IPv4-only fallback", async () => {
    const ipv6OnlyDiscovered: DiscoveredAddresses = {
      lan: [],
      tailscale: [TAILSCALE_IPV6_ONLY],
      allIps: ["127.0.0.1", "::1", TAILSCALE_IPV6_ONLY],
    };
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    });
    const upstreamPort = await new Promise<number>((resolve, reject) => {
      upstream.once("error", reject);
      upstream.listen(0, "127.0.0.1", () => {
        const addr = upstream.address() as net.AddressInfo;
        resolve(addr.port);
      });
    });
    cleanups.push(
      () => new Promise<void>((resolve) => upstream.close(() => resolve())),
    );
    const upstreamOrigin = `http://127.0.0.1:${String(upstreamPort)}`;

    const freePort = await new Promise<number>((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen({ port: 0, host: "::", ipv6Only: false }, () => {
        const addr = probe.address() as net.AddressInfo;
        probe.close(() => resolve(addr.port));
      });
    });

    const capturedListenArgs: { port: unknown; host: unknown }[] = [];
    const origListen = http.Server.prototype.listen;
    vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (
      this: http.Server,
      ...args: unknown[]
    ) {
      capturedListenArgs.push({ port: args[0], host: args[1] });
      return origListen.apply(this, args as never);
    });

    const userData = tempDirectory();
    const config = new ConfigStore(path.join(userData, "config.json"));
    config.update({
      serverUrl: upstreamOrigin,
      tailscaleMesh: { enabled: true, port: freePort, allowLan: true },
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: silentLog,
      get: () => {
        throw new Error("unused");
      },
    };

    const hub = new TailscaleMeshModule({
      discoverAddresses: () => ipv6OnlyDiscovered,
      probeTailscale: async () => ({
        cliAvailable: false,
        running: true,
        selfIp: TAILSCALE_IPV6_ONLY,
        addresses: [TAILSCALE_IPV6_ONLY],
        peers: [],
      }),
      resolveLocalEndpoints: async () => ({
        origin: upstreamOrigin,
        webOrigin: upstreamOrigin,
        root: userData,
      }),
    });
    cleanups.push(() => hub.stop());
    await hub.start(ctx);
    await hub.runCommand({ op: "refresh" });

    const state = hub.state();
    expect(state.hubRunning).toBe(true);
    expect(state.hubListenPort).toBeGreaterThan(0);
    expect(state.hubUrls).toEqual([
      `http://[${TAILSCALE_IPV6_ONLY}]:${String(state.hubListenPort)}`,
    ]);
    expect(capturedListenArgs[0]).toEqual({
      port: freePort,
      host: "::",
    });

    // Real dual-stack reachability on both IPv4 and IPv6 loopback.
    const [v4Res, v6Res] = await Promise.all([
      fetch(`http://127.0.0.1:${String(state.hubListenPort)}/healthz`),
      fetch(`http://[::1]:${String(state.hubListenPort)}/healthz`),
    ]);
    expect(v4Res.status).toBe(200);
    expect(v6Res.status).toBe(200);
    await v4Res.body?.cancel();
    await v6Res.body?.cancel();

    // Stop first hub before binding the same configured port on an IPv4-only listener.
    await hub.stop();

    // Explicit IPv4-only listener never advertises IPv6-only endpoints.
    const ipv4OnlyHub = new TailscaleMeshModule({
      bindHost: "0.0.0.0",
      discoverAddresses: () => ipv6OnlyDiscovered,
      probeTailscale: async () => ({
        cliAvailable: false,
        running: true,
        selfIp: TAILSCALE_IPV6_ONLY,
        addresses: [TAILSCALE_IPV6_ONLY],
        peers: [],
      }),
      resolveLocalEndpoints: async () => ({
        origin: upstreamOrigin,
        webOrigin: upstreamOrigin,
        root: userData,
      }),
    });
    cleanups.push(() => ipv4OnlyHub.stop());
    await ipv4OnlyHub.start(ctx);
    await ipv4OnlyHub.runCommand({ op: "refresh" });
    expect(ipv4OnlyHub.state().hubRunning).toBe(true);
    expect(ipv4OnlyHub.state().hubUrls).toEqual([]);
  });

  it("CompanionGateway and TailscaleMeshGateway bind dual-stack :: by default and accept both IPv4 and IPv6 connections", async () => {
    const dir = tempDirectory();
    const hostId = ensureHostId(dir);
    const pairing = new PairingManager({
      directory: dir,
      hostId,
      getHostName: () => "Win-IPv6-Box",
      getTlsFingerprint: () => "",
      getTenantId: () => undefined,
      mintDeviceSession: async () => undefined,
      logoutDedicatedSession: async () => undefined,
      onDeviceRevoked: () => undefined,
      onChanged: () => undefined,
      log: silentLog,
    });

    const listenCalls: { port: unknown; host: unknown }[] = [];
    const origListen = http.Server.prototype.listen;
    vi.spyOn(http.Server.prototype, "listen").mockImplementation(function (
      this: http.Server,
      ...args: unknown[]
    ) {
      listenCalls.push({ port: args[0], host: args[1] });
      return origListen.apply(this, args as never);
    });

    const companionGateway = new CompanionGateway({
      port: 0,
      tls: false,
      pairing,
      hostId,
      getHostName: () => "Win-IPv6-Box",
      desktopVersion: "1.0.0",
      getAddresses: () => ({
        lan: [],
        tailscale: [TAILSCALE_IPV6_ONLY],
        allIps: ["127.0.0.1", "::1", TAILSCALE_IPV6_ONLY],
      }),
      getTeamHubBaseUrl: () => undefined,
      getDocumentRuntimeUrl: () => undefined,
      getStatusSnapshot: () => ({
        computer_id: null,
        daemon_connection: "disconnected",
        runtime_state: "idle",
        active_operations: 0,
        prevent_sleep: false,
        local_server_phase: "idle",
        local_models_degraded: false,
        server_url_mode: "local",
      }),
      log: silentLog,
    });
    cleanups.push(() => companionGateway.stop());

    const companionPort = await companionGateway.start();
    expect(companionGateway.listenFamily()).toBe("dual");
    expect(listenCalls[0]).toEqual({
      port: 0,
      host: "::",
    });

    const [v4Info, v6Info] = await Promise.all([
      fetch(`http://127.0.0.1:${String(companionPort)}/companion/v1/info`),
      fetch(`http://[::1]:${String(companionPort)}/companion/v1/info`),
    ]);
    expect(v4Info.status).toBe(200);
    expect(v6Info.status).toBe(200);
    await v4Info.body?.cancel();
    await v6Info.body?.cancel();

    const meshGateway = new TailscaleMeshGateway({
      port: 0,
      hostName: () => "Win-IPv6-Box",
      getUpstreamOrigin: () => undefined,
      getAddresses: () => ({
        lan: [],
        tailscale: [TAILSCALE_IPV6_ONLY],
        allIps: ["127.0.0.1", "::1", TAILSCALE_IPV6_ONLY],
      }),
      invites: new MeshInviteManager(),
      mintSession: async () => undefined,
      log: silentLog,
    });
    cleanups.push(() => meshGateway.stop());
    const meshPort = await meshGateway.start();
    expect(meshGateway.listenFamily()).toBe("dual");
    expect(meshPort).toBeGreaterThan(0);
    expect(listenCalls[1]).toEqual({
      port: 0,
      host: "::",
    });
  });
});
