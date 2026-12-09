import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ConfigStore } from "../config.js";
import { EventBus, type ModuleContext } from "../modules.js";
import {
  TailscaleMeshGateway,
  incomingScheme,
  isAllowedMeshPeerIp,
  rewriteEnrollmentGatewayUrl,
  rewriteInstallScriptOrigin,
} from "./gateway.js";
import {
  MESH_INVITE_PREFIX,
  MeshInviteManager,
  encodeMeshInvite,
  parseMeshInvite,
  parseMeshJoinTarget,
} from "./invite.js";
import { TailscaleMeshModule } from "./module.js";
import {
  buildHubReachableEndpoints,
  buildHubReachableUrls,
  parseTailscaleStatusJson,
  probeTailscaleStatus,
} from "./tailscale-status.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
});

describe("Tailscale status parser & probe", () => {
  it("parses tailscale status --json with self, MagicDNS, and sorted peers", () => {
    const json = JSON.stringify({
      BackendState: "Running",
      CurrentTailnet: { Name: "example.ts.net" },
      Self: {
        ID: "self-node",
        HostName: "mac-mini",
        DNSName: "mac-mini.tail1234.ts.net.",
        OS: "macOS",
        Online: true,
        TailscaleIPs: ["100.64.10.1", "fd7a:115c:a1e0::1"],
      },
      Peer: {
        peerOff: {
          ID: "peer-off",
          HostName: "alpha-win",
          DNSName: "alpha-win.tail1234.ts.net.",
          OS: "windows",
          Online: false,
          TailscaleIPs: ["100.64.10.3"],
        },
        peerOn: {
          ID: "peer-on",
          HostName: "macbook-pro",
          DNSName: "macbook-pro.tail1234.ts.net.",
          OS: "macOS",
          Online: true,
          TailscaleIPs: ["100.64.10.2"],
        },
      },
    });

    const status = parseTailscaleStatusJson(json, ["100.64.10.1"]);
    expect(status).toEqual({
      cliAvailable: true,
      running: true,
      selfIp: "100.64.10.1",
      dnsName: "mac-mini.tail1234.ts.net",
      tailnetName: "example.ts.net",
      addresses: ["100.64.10.1", "fd7a:115c:a1e0::1"],
      peers: [
        {
          id: "peer-on",
          hostName: "macbook-pro",
          dnsName: "macbook-pro.tail1234.ts.net",
          ip: "100.64.10.2",
          os: "macOS",
          online: true,
          self: false,
        },
        {
          id: "peer-off",
          hostName: "alpha-win",
          dnsName: "alpha-win.tail1234.ts.net",
          ip: "100.64.10.3",
          os: "windows",
          online: false,
          self: false,
        },
      ],
    });

    expect(
      buildHubReachableUrls({
        port: 48220,
        tailscale: status!,
      }),
    ).toEqual([
      "http://mac-mini.tail1234.ts.net:48220",
      "http://100.64.10.1:48220",
      "http://[fd7a:115c:a1e0::1]:48220",
    ]);
  });

  it("falls back gracefully to interface discovery when tailscale CLI is missing", async () => {
    const status = await probeTailscaleStatus({
      discover: () => ({
        lan: ["192.168.1.20"],
        tailscale: ["100.80.1.9"],
        allIps: ["127.0.0.1", "192.168.1.20", "100.80.1.9"],
      }),
      runCli: async () => {
        throw new Error("ENOENT");
      },
    });

    expect(status).toEqual({
      cliAvailable: false,
      running: true,
      selfIp: "100.80.1.9",
      addresses: ["100.80.1.9"],
      peers: [],
    });
  });
});

describe("MeshInviteManager and invite token parsing", () => {
  it("encodes, parses, validates, and consumes single-use invites with TTL", () => {
    let now = 1_700_000_000_000;
    const manager = new MeshInviteManager({
      ttlMs: 60_000,
      now: () => now,
    });

    const created = manager.create({
      hubUrl: "http://100.64.12.34:48220",
      hostName: "Mac Mini",
    });
    expect(created.inviteToken.startsWith(MESH_INVITE_PREFIX)).toBe(true);

    const parsed = parseMeshInvite(created.inviteToken);
    expect(parsed?.hubUrl).toBe("http://100.64.12.34:48220");
    expect(parsed?.hostName).toBe("Mac Mini");

    // Wrong code fails without consuming.
    expect(manager.consume("wrong-code")).toBe(false);
    expect(manager.current()).toBeDefined();

    // Exact code succeeds once and cannot be replayed.
    expect(manager.consume(parsed!.code)).toBe(true);
    expect(manager.consume(parsed!.code)).toBe(false);
    expect(manager.current()).toBeUndefined();

    // Expiry invalidates invites.
    const second = manager.create({ hubUrl: "http://100.64.12.34:48220" });
    const secondParsed = parseMeshInvite(second.inviteToken)!;
    now += 60_001;
    expect(manager.consume(secondParsed.code)).toBe(false);
    expect(manager.current()).toBeUndefined();
  });

  it("parses both invite tokens and direct Tailscale/HTTPS URLs", () => {
    const inviteToken = encodeMeshInvite({
      hubUrl: "http://mac-mini.tail1234.ts.net:48220",
      code: "a".repeat(43),
      expiresAt: 1_700_000_060_000,
    });
    expect(parseMeshJoinTarget(inviteToken)?.kind).toBe("invite");
    expect(parseMeshJoinTarget("100.64.12.34:48220")).toEqual({
      kind: "url",
      hubUrl: "http://100.64.12.34:48220",
    });
    expect(parseMeshJoinTarget("mac-mini.tail1234.ts.net:48220")).toEqual({
      kind: "url",
      hubUrl: "http://mac-mini.tail1234.ts.net:48220",
    });
    expect(parseMeshJoinTarget("https://hub.example.com")).toEqual({
      kind: "url",
      hubUrl: "https://hub.example.com",
    });
    expect(parseMeshJoinTarget("http://public.example.com")).toBeUndefined();
  });
});

describe("TailscaleMeshGateway", () => {
  it("accepts only Tailscale IPs (and optional loopback) as mesh peers", () => {
    expect(isAllowedMeshPeerIp("100.64.0.1")).toBe(true);
    expect(isAllowedMeshPeerIp("::ffff:100.127.255.254")).toBe(true);
    expect(isAllowedMeshPeerIp("fd7a:115c:a1e0::42")).toBe(true);
    expect(isAllowedMeshPeerIp("127.0.0.1", true)).toBe(true);
    expect(isAllowedMeshPeerIp("127.0.0.1", false)).toBe(false);
    expect(isAllowedMeshPeerIp("192.168.1.50")).toBe(false);
    expect(isAllowedMeshPeerIp("10.0.0.5")).toBe(false);
    expect(isAllowedMeshPeerIp("8.8.8.8")).toBe(false);

    // Opt-in LAN mode allows RFC 1918 IPv4 and IPv6 ULA peers while still
    // rejecting public internet and proxy TUN fake-IP ranges.
    expect(
      isAllowedMeshPeerIp("192.168.1.50", {
        allowLan: true,
        allowLoopback: false,
      }),
    ).toBe(true);
    expect(
      isAllowedMeshPeerIp("::ffff:10.0.0.5", {
        allowLan: true,
        allowLoopback: false,
      }),
    ).toBe(true);
    expect(
      isAllowedMeshPeerIp("172.16.20.4", {
        allowLan: true,
        allowLoopback: false,
      }),
    ).toBe(true);
    expect(
      isAllowedMeshPeerIp("fd12:3456::9", {
        allowLan: true,
        allowLoopback: false,
      }),
    ).toBe(true);
    expect(
      isAllowedMeshPeerIp("198.18.0.1", {
        allowLan: true,
        allowLoopback: false,
      }),
    ).toBe(false);
    expect(
      isAllowedMeshPeerIp("8.8.8.8", { allowLan: true, allowLoopback: false }),
    ).toBe(false);
  });

  it("rewrites loopback enrollment gateway_url and install script origins", () => {
    const rewritten = rewriteEnrollmentGatewayUrl(
      JSON.stringify({
        computer_id: "computer_2",
        tenant_id: "tenant_1",
        gateway_url: "ws://127.0.0.1:4100/v1/runner-gateway",
        gateway_token: "token_secret",
      }),
      "100.64.10.1:48220",
      "http",
    );
    expect(JSON.parse(rewritten).gateway_url).toBe(
      "ws://100.64.10.1:48220/v1/runner-gateway",
    );

    const rewrittenHttps = rewriteEnrollmentGatewayUrl(
      JSON.stringify({
        gateway_url: "ws://localhost:4100/v1/runner-gateway",
      }),
      "mac-mini.tail1234.ts.net",
      "https",
    );
    expect(JSON.parse(rewrittenHttps).gateway_url).toBe(
      "wss://mac-mini.tail1234.ts.net/v1/runner-gateway",
    );

    const nonLoopback = JSON.stringify({
      gateway_url: "wss://external.example.com/v1/runner-gateway",
    });
    expect(
      rewriteEnrollmentGatewayUrl(nonLoopback, "100.64.10.1:48220", "http"),
    ).toBe(nonLoopback);

    expect(
      rewriteInstallScriptOrigin(
        'web_origin="${LINGER_WEB_URL:-http://127.0.0.1:3000}"',
        "http://127.0.0.1:3000",
        "http://100.64.10.1:48220",
      ),
    ).toBe('web_origin="${LINGER_WEB_URL:-http://100.64.10.1:48220}"');
  });

  it("proxies HTTP, enrollment rewrite, invite redemption, Origin normalization, and WS upgrades end-to-end", async () => {
    const observedHeaders: http.IncomingHttpHeaders[] = [];
    const upstream = http.createServer((req, res) => {
      observedHeaders.push(req.headers);
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (
        req.method === "POST" &&
        req.url === "/v0/local-computer-enrollments/enr_1/exchange"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            computer_id: "computer_remote",
            tenant_id: "tenant_1",
            gateway_url: "ws://127.0.0.1:4199/v1/runner-gateway",
            gateway_token: "sr1.fake.token",
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ origin: req.headers.origin ?? null }));
    });
    upstream.on("upgrade", (req, socket) => {
      observedHeaders.push(req.headers);
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
      );
      socket.once("data", (chunk) => {
        socket.end(Buffer.from(`echo:${chunk.toString("utf8")}`));
      });
    });

    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const upstreamPort = (upstream.address() as AddressInfo).port;
    const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.closeAllConnections?.();
          upstream.close(() => resolve());
        }),
    );

    const invites = new MeshInviteManager();
    const gateway = new TailscaleMeshGateway({
      bindHost: "127.0.0.1",
      port: 0,
      hostName: () => "Mac Mini Hub",
      hostname: "mac-mini",
      getUpstreamOrigin: () => upstreamOrigin,
      getAddresses: () => ({
        lan: ["192.168.1.10"],
        tailscale: ["100.64.10.1"],
        allIps: ["127.0.0.1", "192.168.1.10", "100.64.10.1"],
      }),
      getTailscaleDnsName: () => "mac-mini.tail1234.ts.net",
      invites,
      mintSession: async () => "minted_session_hex_token",
    });

    const port = await gateway.start();
    cleanups.push(() => gateway.stop());
    const baseUrl = `http://127.0.0.1:${port}`;

    // 1. Health check works.
    const health = await fetch(`${baseUrl}/__mesh/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true,
      mesh_version: 1,
      hub_name: "Mac Mini Hub",
    });

    // 2. Host header allowlist rejects foreign Host (DNS rebinding guard).
    const badHost = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/healthz",
          headers: { host: "evil.example.com" },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(badHost).toBe(403);

    // 3. Single-use invite redemption returns minted session once.
    const invite = invites.create({ hubUrl: `http://100.64.10.1:${port}` });
    const code = parseMeshInvite(invite.inviteToken)!.code;
    const redeemed = await fetch(`${baseUrl}/__mesh/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(redeemed.status).toBe(200);
    expect(await redeemed.json()).toEqual({
      ok: true,
      session_cookie: "minted_session_hex_token",
      hub_name: "Mac Mini Hub",
    });
    const replayed = await fetch(`${baseUrl}/__mesh/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(replayed.status).toBe(401);

    // 4. Enrollment exchange rewrites loopback gateway_url to the Hub's Tailscale Host.
    const exchangeBody = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          method: "POST",
          path: "/v0/local-computer-enrollments/enr_1/exchange",
          headers: {
            host: `100.64.10.1:${port}`,
            "content-type": "application/json",
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({}));
    });
    expect(JSON.parse(exchangeBody).gateway_url).toBe(
      `ws://100.64.10.1:${port}/v1/runner-gateway`,
    );

    // 5. Same-origin Origin is normalized to upstream; foreign Origin is NOT rewritten.
    const sameOriginResp = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/v0/test",
          headers: {
            host: `mac-mini.tail1234.ts.net:${port}`,
            origin: `http://mac-mini.tail1234.ts.net:${port}`,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(JSON.parse(sameOriginResp).origin).toBe(upstreamOrigin);

    const foreignOriginResp = await new Promise<string>((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/v0/test",
          headers: {
            host: `mac-mini.tail1234.ts.net:${port}`,
            origin: "https://attacker.example.com",
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(JSON.parse(foreignOriginResp).origin).toBe(
      "https://attacker.example.com",
    );

    // 6. WebSocket upgrade (e.g. /v1/runner-gateway) tunnels bidirectionally.
    const wsReply = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write(
          [
            "GET /v1/runner-gateway HTTP/1.1",
            `Host: 100.64.10.1:${port}`,
            "Upgrade: websocket",
            "Connection: Upgrade",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Sec-WebSocket-Version: 13",
            "",
            "",
          ].join("\r\n"),
        );
      });
      let upgraded = false;
      socket.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        if (!upgraded && text.includes("101 Switching Protocols")) {
          upgraded = true;
          socket.write("hello-runner");
          return;
        }
        if (text.includes("echo:hello-runner")) {
          socket.end();
          resolve(text);
        }
      });
      socket.on("error", reject);
    });
    expect(wsReply).toContain("echo:hello-runner");
  });
});

describe("TailscaleMeshModule Hub-and-Spoke lifecycle", () => {
  it("enables Hub, issues invite, joins Spoke with session injection, and switches back to local", async () => {
    const tmpDir = `${process.cwd()}/.linger-test-mesh-${Date.now()}`;
    const configFile = `${tmpDir}/config.json`;
    const config = new ConfigStore(configFile, {
      serverUrl: "http://127.0.0.1:3000",
      localServer: true,
      displayName: "Mac Mini",
    });

    const bus = new EventBus();
    const setServerMock = vi.fn((url: string) => {
      config.update({ serverUrl: url, localServer: false });
      bus.emit("server.changed", url);
      return true;
    });
    const setSessionCookieMock = vi.fn(async () => undefined);
    const triggerEnrollMock = vi.fn();
    const switchToLocalMock = vi.fn(async () => {
      config.update({
        serverUrl: "http://127.0.0.1:3000",
        localServer: true,
      });
      return "http://127.0.0.1:3000";
    });

    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: (name: string) =>
        name === "WindowManager" ? { setServer: setServerMock } : undefined,
    } as unknown as ModuleContext;

    const hubServer = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === "/__mesh/redeem" && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            session_cookie: "remote_session_cookie_123",
            hub_name: "Remote Hub",
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      hubServer.listen(0, "127.0.0.1", resolve),
    );
    const remotePort = (hubServer.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          hubServer.closeAllConnections?.();
          hubServer.close(() => resolve());
        }),
    );

    const mesh = new TailscaleMeshModule({
      bindHost: "127.0.0.1",
      defaultHostName: "Mac Mini",
      localServer: {
        home: tmpDir,
        hasLocalInstance: async () => true,
        account: async () => ({
          email: "owner@linger.local",
          password: "pw",
          file: `${tmpDir}/account.json`,
        }),
        switchToLocalServer: switchToLocalMock,
      },
      resolveLocalEndpoints: async () => ({
        webOrigin: "http://127.0.0.1:3000",
        teamhubUrl: "http://127.0.0.1:8080",
        root: tmpDir,
      }),
      discoverAddresses: () => ({
        lan: ["192.168.1.2"],
        tailscale: ["100.64.0.10"],
        allIps: ["127.0.0.1", "192.168.1.2", "100.64.0.10"],
      }),
      probeTailscale: async () => ({
        cliAvailable: true,
        running: true,
        selfIp: "100.64.0.10",
        dnsName: "mac-mini.tail1234.ts.net",
        addresses: ["100.64.0.10"],
        peers: [],
      }),
      setSessionCookie: setSessionCookieMock,
      triggerEnroll: triggerEnrollMock,
      allowLoopbackJoin: true,
    });
    cleanups.push(async () => {
      await mesh.stop();
      const { rm } = await import("node:fs/promises");
      await rm(tmpDir, { recursive: true, force: true });
    });

    await mesh.start(ctx);

    // Enable Hub on an ephemeral local port via custom port.
    const enabled = await mesh.runCommand({
      op: "config.update",
      patch: { enabled: true, port: 48229 },
    });
    expect(enabled.mode).toBe("local_hub");
    expect(enabled.hubRunning).toBe(true);
    expect(enabled.hubListenPort).toBe(48229);
    expect(enabled.hubUrls[0]).toBe("http://mac-mini.tail1234.ts.net:48229");

    // Generate join invite.
    const withInvite = await mesh.runCommand({ op: "invite.create" });
    expect(withInvite.invite?.inviteToken.startsWith(MESH_INVITE_PREFIX)).toBe(
      true,
    );

    // Join another remote Hub via invite token.
    const remoteInvite = encodeMeshInvite({
      hubUrl: `http://127.0.0.1:${remotePort}`,
      code: "b".repeat(43),
      hostName: "Remote Hub",
      expiresAt: Date.now() + 60_000,
    });
    const joined = await mesh.runCommand({
      op: "hub.join",
      target: remoteInvite,
    });
    expect(setSessionCookieMock).toHaveBeenCalledWith(
      `http://127.0.0.1:${remotePort}`,
      "remote_session_cookie_123",
    );
    expect(setServerMock).toHaveBeenCalledWith(
      `http://127.0.0.1:${remotePort}`,
    );
    expect(triggerEnrollMock).toHaveBeenCalledOnce();
    expect(joined.hubRunning).toBe(false);

    // Switch back to local server.
    await mesh.runCommand({ op: "hub.leaveToLocal" });
    expect(switchToLocalMock).toHaveBeenCalledOnce();
  });

  it("refuses non-Tailscale public origins and respects user cancellation on hub.join", async () => {
    const tmpDir = `${process.cwd()}/.linger-test-mesh-sec-${Date.now()}`;
    const config = new ConfigStore(`${tmpDir}/config.json`, {
      serverUrl: "http://127.0.0.1:3000",
      localServer: true,
    });
    const bus = new EventBus();
    const setServerMock = vi.fn(() => true);
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: (name: string) =>
        name === "WindowManager" ? { setServer: setServerMock } : undefined,
    } as unknown as ModuleContext;

    const confirmJoin = vi.fn(async () => false);
    const mesh = new TailscaleMeshModule({
      resolveLocalEndpoints: async () => ({
        webOrigin: "http://127.0.0.1:3000",
        teamhubUrl: "http://127.0.0.1:8080",
        root: tmpDir,
      }),
      discoverAddresses: () => ({
        lan: [],
        tailscale: ["100.64.0.10"],
        allIps: ["127.0.0.1", "100.64.0.10"],
      }),
      probeTailscale: async () => ({
        cliAvailable: false,
        running: true,
        selfIp: "100.64.0.10",
        addresses: ["100.64.0.10"],
        peers: [],
      }),
      confirmJoin,
    });
    cleanups.push(async () => {
      await mesh.stop();
      const { rm } = await import("node:fs/promises");
      await rm(tmpDir, { recursive: true, force: true });
    });

    await mesh.start(ctx);

    await expect(
      mesh.runCommand({
        op: "hub.join",
        target: "https://attacker.example.com",
      }),
    ).rejects.toThrow("Tailscale addresses");
    expect(confirmJoin).not.toHaveBeenCalled();
    expect(setServerMock).not.toHaveBeenCalled();

    // Valid Tailscale target cancelled in the native confirmation dialog does not switch.
    await mesh.runCommand({
      op: "hub.join",
      target: "http://100.64.0.99:48220",
    });
    expect(confirmJoin).toHaveBeenCalledWith(
      "http://100.64.0.99:48220",
      undefined,
    );
    expect(setServerMock).not.toHaveBeenCalled();

    // Valid LAN target is also accepted and triggers confirmation.
    confirmJoin.mockClear();
    await mesh.runCommand({
      op: "hub.join",
      target: "192.168.1.55:48220",
    });
    expect(confirmJoin).toHaveBeenCalledWith(
      "http://192.168.1.55:48220",
      undefined,
    );
    expect(setServerMock).not.toHaveBeenCalled();
  });

  it("supports LAN-only Hub mode without Tailscale, endpoint-targeted invites, and live allowLan toggles", async () => {
    const tmpDir = `${process.cwd()}/.linger-test-mesh-lan-${Date.now()}`;
    const config = new ConfigStore(`${tmpDir}/config.json`, {
      serverUrl: "http://127.0.0.1:3000",
      localServer: true,
      displayName: "Studio Mac",
    });
    const bus = new EventBus();
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => undefined,
    } as unknown as ModuleContext;

    const mesh = new TailscaleMeshModule({
      bindHost: "127.0.0.1",
      defaultHostName: "Studio Mac",
      resolveLocalEndpoints: async () => ({
        webOrigin: "http://127.0.0.1:3000",
        teamhubUrl: "http://127.0.0.1:8080",
        root: tmpDir,
      }),
      discoverAddresses: () => ({
        lan: ["192.168.1.10", "10.0.0.8"],
        tailscale: [],
        allIps: ["127.0.0.1", "192.168.1.10", "10.0.0.8"],
      }),
      probeTailscale: async () => ({
        cliAvailable: false,
        running: false,
        addresses: [],
        peers: [],
      }),
    });
    cleanups.push(async () => {
      await mesh.stop();
      const { rm } = await import("node:fs/promises");
      await rm(tmpDir, { recursive: true, force: true });
    });

    await mesh.start(ctx);

    // Fresh unconfigured Desktop defaults allowLan to true so LAN devices can
    // join immediately even without Tailscale installed.
    expect(mesh.state().config.allowLan).toBe(true);
    expect(mesh.state().lanAddresses).toEqual(["192.168.1.10", "10.0.0.8"]);

    const enabled = await mesh.runCommand({
      op: "config.update",
      patch: { enabled: true, port: 48231 },
    });
    expect(enabled.hubRunning).toBe(true);
    expect(enabled.hubUrls).toEqual([
      "http://192.168.1.10:48231",
      "http://10.0.0.8:48231",
    ]);
    expect(enabled.hubEndpoints).toEqual([
      { url: "http://192.168.1.10:48231", kind: "lan" },
      { url: "http://10.0.0.8:48231", kind: "lan" },
    ]);

    // Gateway accepts Host header matching the LAN IP when allowLan is true.
    // Disable http.globalAgent keep-alive pooling so the follow-up request
    // after restarting the gateway on the same port never reuses a closed socket.
    const lanHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          agent: false,
          hostname: "127.0.0.1",
          port: enabled.hubListenPort,
          path: "/__mesh/health",
          headers: {
            connection: "close",
            host: `192.168.1.10:${enabled.hubListenPort}`,
          },
        },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(lanHostStatus).toBe(200);

    // Invite can target a specific LAN endpoint.
    const invited = await mesh.runCommand({
      op: "invite.create",
      hubUrl: "http://10.0.0.8:48231",
    });
    expect(invited.invite?.hubUrl).toBe("http://10.0.0.8:48231");
    expect(parseMeshInvite(invited.invite!.inviteToken)?.hubUrl).toBe(
      "http://10.0.0.8:48231",
    );

    // Rejects arbitrary URLs not active on this Hub.
    await expect(
      mesh.runCommand({
        op: "invite.create",
        hubUrl: "http://192.168.99.99:48231",
      }),
    ).rejects.toThrow("not active on this device");

    // Disabling allowLan while keeping the same port restarts the gateway to
    // reject LAN Host headers and revokes the now-unreachable LAN invite.
    const tailscaleOnly = await mesh.runCommand({
      op: "config.update",
      patch: { allowLan: false },
    });
    expect(tailscaleOnly.config.allowLan).toBe(false);
    expect(tailscaleOnly.hubUrls).toEqual([]);
    expect(tailscaleOnly.invite).toBeUndefined();

    const rejectedHostStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          agent: false,
          hostname: "127.0.0.1",
          port: tailscaleOnly.hubListenPort,
          path: "/__mesh/health",
          headers: {
            connection: "close",
            host: `192.168.1.10:${tailscaleOnly.hubListenPort}`,
          },
        },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(rejectedHostStatus).toBe(403);

    expect(
      buildHubReachableEndpoints({
        port: 48220,
        tailscale: {
          cliAvailable: false,
          running: false,
          addresses: [],
          peers: [],
        },
        lanAddresses: ["192.168.1.10"],
        allowLan: true,
      }),
    ).toEqual([{ url: "http://192.168.1.10:48220", kind: "lan" }]);
  });

  it("keeps persisted pre-LAN configs fail-closed (allowLan: false) when upgrading", async () => {
    const { mkdir, writeFile, rm } = await import("node:fs/promises");
    const tmpDir = `${process.cwd()}/.linger-test-mesh-compat-${Date.now()}`;
    await mkdir(tmpDir, { recursive: true });
    const configFile = `${tmpDir}/config.json`;
    await writeFile(
      configFile,
      JSON.stringify({
        serverUrl: "http://127.0.0.1:3000",
        localServer: true,
        tailscaleMesh: { enabled: true, port: 48220 },
      }),
      "utf8",
    );
    cleanups.push(async () => {
      await rm(tmpDir, { recursive: true, force: true });
    });

    const config = new ConfigStore(configFile);
    expect(config.get().tailscaleMesh?.allowLan).toBe(false);
  });

  it("rejects non-object JSON arrays in parseTailscaleStatusJson so candidate fallback continues (#733)", async () => {
    expect(parseTailscaleStatusJson("[]", [])).toBeUndefined();
    let calls = 0;
    const status = await probeTailscaleStatus({
      discover: () => ({
        lan: [],
        tailscale: ["100.80.1.9"],
        allIps: ["127.0.0.1", "100.80.1.9"],
      }),
      runCli: async () => {
        calls += 1;
        if (calls === 1) return "[]";
        return JSON.stringify({
          BackendState: "Running",
          Self: {
            HostName: "fallback-mac",
            DNSName: "fallback-mac.tail1234.ts.net.",
            TailscaleIPs: ["100.80.1.9"],
          },
        });
      },
    });
    expect(calls).toBe(2);
    expect(status.dnsName).toBe("fallback-mac.tail1234.ts.net");
  });

  it("ignores X-Forwarded-Proto: https from non-loopback peers and handles default port 80 install script rewriting (#733)", () => {
    const fakeReq = {
      headers: { "x-forwarded-proto": "https" },
    } as unknown as http.IncomingMessage;
    expect(incomingScheme(fakeReq, "127.0.0.1")).toBe("https");
    expect(incomingScheme(fakeReq, "::1")).toBe("https");
    expect(incomingScheme(fakeReq, "100.64.10.1")).toBe("http");
    expect(incomingScheme(fakeReq, "192.168.1.50")).toBe("http");

    expect(
      rewriteInstallScriptOrigin(
        "URL1=http://localhost:8080/a URL2=http://127.0.0.1:9000/b URL3=http://127.0.0.1/install URL4=http://localhost",
        "http://127.0.0.1",
        "http://100.64.0.1:48220",
      ),
    ).toBe(
      "URL1=http://localhost:8080/a URL2=http://127.0.0.1:9000/b URL3=http://100.64.0.1:48220/install URL4=http://100.64.0.1:48220",
    );
  });

  it("blocks shell-injection customHost in Host allowlist and terminates downstream on upstream mid-stream abort (#733)", async () => {
    const upstream = http.createServer((req, res) => {
      if (req.url === "/install/linger-computer.sh") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("WEB_URL='http://127.0.0.1:3000'\n");
        return;
      }
      if (req.url === "/aborted-stream") {
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": "50000",
        });
        res.write("hello");
        setTimeout(() => {
          res.socket?.destroy();
        }, 20);
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const upstreamPort = (upstream.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.closeAllConnections?.();
          upstream.close(() => resolve());
        }),
    );

    const gateway = new TailscaleMeshGateway({
      bindHost: "127.0.0.1",
      port: 0,
      hostName: () => "Hub",
      customHost: "hub';id;echo'",
      getUpstreamOrigin: () => `http://127.0.0.1:${upstreamPort}`,
      getAddresses: () => ({
        lan: [],
        tailscale: ["100.64.10.1"],
        allIps: ["127.0.0.1", "100.64.10.1"],
      }),
      invites: new MeshInviteManager(),
      mintSession: async () => undefined,
    });
    const port = await gateway.start();
    cleanups.push(() => gateway.stop());

    // Malicious customHost must never be accepted in Host allowlist.
    const injectionStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          agent: false,
          hostname: "127.0.0.1",
          port,
          path: "/install/linger-computer.sh",
          headers: { host: `hub';id;echo':${port}` },
        },
        (res) => {
          res.resume();
          res.once("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(injectionStatus).toBe(403);

    // Mid-stream upstream socket destruction aborts downstream promptly without hanging.
    const abortedResult = await Promise.race([
      new Promise<string>((resolve) => {
        const req = http.request(
          {
            agent: false,
            hostname: "127.0.0.1",
            port,
            path: "/aborted-stream",
            headers: { host: `100.64.10.1:${port}` },
          },
          (res) => {
            res.on("aborted", () => resolve("aborted"));
            res.on("error", () => resolve("error"));
            res.on("close", () => resolve("close"));
            res.resume();
          },
        );
        req.on("error", () => resolve("req_error"));
        req.end();
      }),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("timeout"), 1_500),
      ),
    ]);
    expect(abortedResult).not.toBe("timeout");
  });

  it("validates customHost strictly, updates/revokes on live gateway, blocks HTTPS self-join, and serializes concurrent hub.join (#733)", async () => {
    const tmpDir = `${process.cwd()}/.linger-test-mesh-733-${Date.now()}`;
    const config = new ConfigStore(`${tmpDir}/config.json`, {
      serverUrl: "http://127.0.0.1:3000",
      localServer: true,
      displayName: "Hub Mac",
    });
    const bus = new EventBus();
    const joinOrder: string[] = [];
    const setServerMock = vi.fn((url: string) => {
      joinOrder.push(url);
      config.update({ serverUrl: url, localServer: false });
      bus.emit("server.changed", url);
      return true;
    });
    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: (name: string) =>
        name === "WindowManager" ? { setServer: setServerMock } : undefined,
    } as unknown as ModuleContext;

    const confirmJoin = vi.fn(async () => true);
    const fetcher = vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes("100.64.2.1")) {
        // Intentionally ignore AbortSignal and resolve slowly to test generation ordering.
        await new Promise((resolve) => setTimeout(resolve, 80));
      } else {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const mesh = new TailscaleMeshModule({
      bindHost: "127.0.0.1",
      resolveLocalEndpoints: async () => ({
        webOrigin: "http://127.0.0.1:3000",
        teamhubUrl: "http://127.0.0.1:8080",
        root: tmpDir,
      }),
      discoverAddresses: () => ({
        lan: ["192.168.1.10"],
        tailscale: ["100.64.0.10"],
        allIps: ["127.0.0.1", "192.168.1.10", "100.64.0.10"],
      }),
      probeTailscale: async () => ({
        cliAvailable: true,
        running: true,
        selfIp: "100.64.0.10",
        dnsName: "mac.tail123.ts.net",
        addresses: ["100.64.0.10"],
        peers: [],
      }),
      confirmJoin,
      fetcher: fetcher as unknown as typeof fetch,
    });
    cleanups.push(async () => {
      await mesh.stop();
      const { rm } = await import("node:fs/promises");
      await rm(tmpDir, { recursive: true, force: true });
    });

    await mesh.start(ctx);

    const enabled = await mesh.runCommand({
      op: "config.update",
      patch: { enabled: true, port: 48233 },
    });
    expect(enabled.hubRunning).toBe(true);

    // Adding a valid Tailscale customHost makes the running gateway accept it immediately.
    await mesh.runCommand({
      op: "config.update",
      patch: { customHost: "hub-alias.tail123.ts.net" },
    });
    const probeHost = async (host: string): Promise<number> =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            agent: false,
            hostname: "127.0.0.1",
            port: 48233,
            path: "/__mesh/health",
            headers: { connection: "close", host: `${host}:48233` },
          },
          (res) => {
            res.resume();
            res.once("end", () => resolve(res.statusCode ?? 0));
          },
        );
        req.on("error", reject);
        req.end();
      });

    expect(await probeHost("hub-alias.tail123.ts.net")).toBe(200);

    // Invalid/non-mesh/scheme-prefixed customHost throws and preserves existing customHost.
    await expect(
      mesh.runCommand({
        op: "config.update",
        patch: { customHost: "hub';id;echo'" },
      }),
    ).rejects.toThrow("Custom host");
    await expect(
      mesh.runCommand({
        op: "config.update",
        patch: { customHost: "hub.example.com" },
      }),
    ).rejects.toThrow("Custom host");
    await expect(
      mesh.runCommand({
        op: "config.update",
        patch: { customHost: "https://mac.tail123.ts.net" },
      }),
    ).rejects.toThrow("Custom host");
    expect(mesh.state().config.customHost).toBe("hub-alias.tail123.ts.net");

    // Revoking customHost immediately denies the revoked Host header on the running gateway.
    await mesh.runCommand({
      op: "config.update",
      patch: { customHost: null },
    });
    expect(mesh.state().config.customHost).toBeUndefined();
    expect(await probeHost("hub-alias.tail123.ts.net")).toBe(403);

    // Self-join via https:// to own Tailscale DNS/IP is rejected before confirmJoin.
    await expect(
      mesh.runCommand({
        op: "hub.join",
        target: "https://mac.tail123.ts.net",
      }),
    ).rejects.toThrow("own LingerX Hub");
    await expect(
      mesh.runCommand({
        op: "hub.join",
        target: "https://100.64.0.10",
      }),
    ).rejects.toThrow("own LingerX Hub");
    expect(confirmJoin).not.toHaveBeenCalled();

    // Concurrent slow hub.join(A) + fast hub.join(B) always ends on B (latest call wins).
    await Promise.all([
      mesh.runCommand({
        op: "hub.join",
        target: "http://100.64.2.1:48220",
      }),
      mesh.runCommand({
        op: "hub.join",
        target: "http://100.64.2.2:48220",
      }),
    ]);
    expect(config.get().serverUrl).toBe("http://100.64.2.2:48220");
    expect(joinOrder).toEqual(["http://100.64.2.2:48220"]);
  });
});
