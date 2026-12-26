import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  localIdentityProof,
  localSessionProof,
} from "@linger/local-installation/account";
import {
  composeProject,
  localIdentityKeyFile,
} from "@linger/local-installation/instance";

import { discoverAddresses } from "../companion/network.js";
import { ConfigStore } from "../config.js";
import { EventBus, LOCAL_INSTANCE, type ModuleContext } from "../modules.js";
import {
  TailscaleMeshGateway,
  type TailscaleMeshGatewayOptions,
  incomingScheme,
  rewriteDocumentPreviewUrl,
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
        origin: "http://localhost:3000",
        webOrigin: "http://127.0.0.1:3000",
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
        origin: "http://localhost:3000",
        webOrigin: "http://127.0.0.1:3000",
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
        origin: "http://localhost:3000",
        webOrigin: "http://127.0.0.1:3000",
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
        origin: "http://localhost:3000",
        webOrigin: "http://127.0.0.1:3000",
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

  const loopbackInviteHub = {
    bindHost: "127.0.0.1",
    allowLoopbackPeers: true,
    gatewayFactory: (options: TailscaleMeshGatewayOptions) =>
      new TailscaleMeshGateway({ ...options, port: 0 }),
  };

  async function enableInviteHub(hub: TailscaleMeshModule) {
    const listening = await hub.runCommand({
      op: "config.update",
      patch: { enabled: true },
    });
    expect(listening.hubRunning, listening.hubError).toBe(true);

    // Pin the OS-assigned port so invite.create keeps the same live gateway.
    const enabled = await hub.runCommand({
      op: "config.update",
      patch: { port: listening.hubListenPort },
    });
    expect(enabled.hubListenPort).toBe(listening.hubListenPort);
    return enabled;
  }

  it("mints a dedicated Hub session via instance.origin (localhost) during real Hub-to-Spoke invite join", async () => {
    const tmpRoot = await mkdtemp(
      path.join(os.tmpdir(), "linger-mesh-redeem-"),
    );
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const localHome = path.join(tmpRoot, "custom-home");
    const instanceRoot = path.join(localHome, "instances", LOCAL_INSTANCE);
    const releaseDir = path.join(tmpRoot, "release");
    await mkdir(instanceRoot, { recursive: true, mode: 0o700 });

    const identityKey = randomBytes(32);
    await writeFile(
      localIdentityKeyFile(instanceRoot),
      `${identityKey.toString("base64")}\n`,
      { mode: 0o600 },
    );

    const webServer = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "linger-web" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      webServer.listen(0, "127.0.0.1", resolve),
    );
    const webPort = (webServer.address() as AddressInfo).port;
    const expectedOrigin = `http://localhost:${webPort}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          webServer.closeAllConnections?.();
          webServer.close(() => resolve());
        }),
    );

    const readJson = async (req: http.IncomingMessage): Promise<unknown> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    };

    let identityCalls = 0;
    let localSessionCalls = 0;
    const teamhubServer = http.createServer((req, res) => {
      void (async () => {
        if (req.url === "/v0/local/identity" && req.method === "POST") {
          identityCalls += 1;
          const body = (await readJson(req)) as { nonce?: string };
          const proof = localIdentityProof(
            identityKey,
            body.nonce ?? "",
            expectedOrigin,
          ).toString("base64url");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ proof }));
          return;
        }
        if (req.url === "/v0/local/session" && req.method === "POST") {
          localSessionCalls += 1;
          const body = (await readJson(req)) as {
            nonce?: string;
            timestamp?: number;
            proof?: string;
          };
          const expected = localSessionProof(
            identityKey,
            body.nonce ?? "",
            body.timestamp ?? 0,
            expectedOrigin,
          );
          const actual = Buffer.from(body.proof ?? "", "base64url");
          if (
            actual.length !== expected.length ||
            !timingSafeEqual(actual, expected)
          ) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "UNAUTHENTICATED" }));
            return;
          }
          res.writeHead(200, {
            "content-type": "application/json",
            "set-cookie":
              "teamhub_session=minted_local_identity_cookie; Path=/; HttpOnly; SameSite=Lax",
          });
          res.end(
            JSON.stringify({
              identity: { account: { email: "owner@linger.local" } },
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      })();
    });
    await new Promise<void>((resolve) =>
      teamhubServer.listen(0, "127.0.0.1", resolve),
    );
    const teamhubPort = (teamhubServer.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          teamhubServer.closeAllConnections?.();
          teamhubServer.close(() => resolve());
        }),
    );

    const pickUnusedPort = (base: number, used: Set<number>): number => {
      let port = base;
      while (used.has(port)) port += 1;
      used.add(port);
      return port;
    };
    const usedPorts = new Set<number>([webPort, teamhubPort]);
    const instance = {
      schemaVersion: 1,
      name: LOCAL_INSTANCE,
      mode: "source-native",
      root: instanceRoot,
      project: composeProject(instanceRoot, LOCAL_INSTANCE),
      origin: expectedOrigin,
      port: webPort,
      releaseDir,
      computerConfig: path.join(instanceRoot, "computer", "config.json"),
      computerExecutable: "/usr/local/bin/linger-computer",
      source: {
        repo: releaseDir,
        ports: {
          web: webPort,
          teamhub: teamhubPort,
          nodeServices: pickUnusedPort(59100, usedPorts),
          document: pickUnusedPort(59200, usedPorts),
          postgres: pickUnusedPort(59300, usedPorts),
        },
      },
    };
    await writeFile(
      path.join(instanceRoot, "instance.json"),
      JSON.stringify(instance, null, 2),
      { mode: 0o600 },
    );

    // Hub uses the real loadInstance() + readLocalIdentity() path (no resolveLocalEndpoints stub).
    const hubConfig = new ConfigStore(path.join(tmpRoot, "hub-config.json"), {
      serverUrl: expectedOrigin,
      localServer: true,
      displayName: "Mac Mini Hub",
    });
    const hubBus = new EventBus();
    const hubLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const hubCtx: ModuleContext = {
      config: hubConfig,
      bus: hubBus,
      log: hubLog,
      get: () => undefined,
    } as unknown as ModuleContext;

    const accountMock = vi.fn(async () => ({
      email: "owner@linger.local",
      password: "saved-owner-password",
      file: path.join(instanceRoot, "local-account.json"),
    }));
    const hub = new TailscaleMeshModule({
      ...loopbackInviteHub,
      defaultHostName: "Mac Mini Hub",
      localServer: {
        home: localHome,
        hasLocalInstance: async () => true,
        account: accountMock,
        switchToLocalServer: async () => expectedOrigin,
      },
      discoverAddresses: () => ({
        lan: ["192.168.1.20"],
        tailscale: ["100.64.0.20"],
        allIps: ["127.0.0.1", "192.168.1.20", "100.64.0.20"],
      }),
      probeTailscale: async () => ({
        cliAvailable: false,
        running: true,
        selfIp: "100.64.0.20",
        addresses: ["100.64.0.20"],
        peers: [],
      }),
    });
    cleanups.push(() => hub.stop());
    await hub.start(hubCtx);

    const enabled = await enableInviteHub(hub);
    expect(enabled.hubRunning).toBe(true);

    const invited = await hub.runCommand({ op: "invite.create" });
    const parsedInvite = parseMeshInvite(invited.invite!.inviteToken);
    expect(parsedInvite).toBeDefined();

    // Spoke joins the real Hub over loopback using the Hub's minted invite code.
    const spokeConfig = new ConfigStore(
      path.join(tmpRoot, "spoke-config.json"),
      {
        serverUrl: "http://localhost:3999",
        localServer: true,
        displayName: "MacBook Spoke",
      },
    );
    const spokeBus = new EventBus();
    const setServerMock = vi.fn((url: string) => {
      spokeConfig.update({ serverUrl: url, localServer: false });
      spokeBus.emit("server.changed", url);
      return true;
    });
    const setSessionCookieMock = vi.fn(async () => undefined);
    const triggerEnrollMock = vi.fn();
    const spokeCtx: ModuleContext = {
      config: spokeConfig,
      bus: spokeBus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: (name: string) =>
        name === "WindowManager" ? { setServer: setServerMock } : undefined,
    } as unknown as ModuleContext;

    const spoke = new TailscaleMeshModule({
      allowLoopbackJoin: true,
      setSessionCookie: setSessionCookieMock,
      triggerEnroll: triggerEnrollMock,
      discoverAddresses: () => ({
        lan: ["192.168.1.21"],
        tailscale: ["100.64.0.21"],
        allIps: ["127.0.0.1", "192.168.1.21", "100.64.0.21"],
      }),
      probeTailscale: async () => ({
        cliAvailable: false,
        running: true,
        selfIp: "100.64.0.21",
        addresses: ["100.64.0.21"],
        peers: [],
      }),
    });
    cleanups.push(() => spoke.stop());
    await spoke.start(spokeCtx);

    const loopbackHubUrl = `http://127.0.0.1:${enabled.hubListenPort}`;
    const loopbackInvite = encodeMeshInvite({
      hubUrl: loopbackHubUrl,
      code: parsedInvite!.code,
      hostName: "Mac Mini Hub",
      expiresAt: parsedInvite!.expiresAt ?? Date.now() + 60_000,
    });

    await spoke.runCommand({ op: "hub.join", target: loopbackInvite });

    expect(identityCalls).toBe(1);
    expect(localSessionCalls).toBe(1);
    expect(accountMock).not.toHaveBeenCalled();
    expect(setSessionCookieMock).toHaveBeenCalledWith(
      loopbackHubUrl,
      "minted_local_identity_cookie",
    );
    expect(setServerMock).toHaveBeenCalledWith(loopbackHubUrl);
    expect(triggerEnrollMock).toHaveBeenCalledOnce();
    expect(hubLog.warn).not.toHaveBeenCalled();
  });

  it("falls back to password login on 404 from /v0/local/session and honors localServer.activeHome()", async () => {
    const tmpRoot = await mkdtemp(
      path.join(os.tmpdir(), "linger-mesh-legacy-"),
    );
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const defaultHome = path.join(tmpRoot, "empty-default-home");
    const customHome = path.join(tmpRoot, "moved-home");
    const instanceRoot = path.join(customHome, "instances", LOCAL_INSTANCE);
    const releaseDir = path.join(tmpRoot, "release");
    await mkdir(instanceRoot, { recursive: true, mode: 0o700 });

    const identityKey = randomBytes(32);
    await writeFile(
      localIdentityKeyFile(instanceRoot),
      `${identityKey.toString("base64")}\n`,
      { mode: 0o600 },
    );

    const webServer = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      webServer.listen(0, "127.0.0.1", resolve),
    );
    const webPort = (webServer.address() as AddressInfo).port;
    const expectedOrigin = `http://localhost:${webPort}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          webServer.closeAllConnections?.();
          webServer.close(() => resolve());
        }),
    );

    const readJson = async (req: http.IncomingMessage): Promise<unknown> => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    };

    let loginBody: unknown;
    const teamhubServer = http.createServer((req, res) => {
      void (async () => {
        if (req.url === "/v0/local/identity" && req.method === "POST") {
          const body = (await readJson(req)) as { nonce?: string };
          const proof = localIdentityProof(
            identityKey,
            body.nonce ?? "",
            expectedOrigin,
          ).toString("base64url");
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ proof }));
          return;
        }
        if (req.url === "/v0/local/session" && req.method === "POST") {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "NOT_FOUND" }));
          return;
        }
        if (req.url === "/v0/auth/login" && req.method === "POST") {
          loginBody = await readJson(req);
          res.writeHead(200, {
            "content-type": "application/json",
            "set-cookie":
              "teamhub_session=legacy_password_session; Path=/; HttpOnly; SameSite=Lax",
          });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        res.writeHead(404);
        res.end();
      })();
    });
    await new Promise<void>((resolve) =>
      teamhubServer.listen(0, "127.0.0.1", resolve),
    );
    const teamhubPort = (teamhubServer.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          teamhubServer.closeAllConnections?.();
          teamhubServer.close(() => resolve());
        }),
    );

    const usedPorts = new Set<number>([webPort, teamhubPort]);
    const pickPort = (base: number): number => {
      let port = base;
      while (usedPorts.has(port)) port += 1;
      usedPorts.add(port);
      return port;
    };
    await writeFile(
      path.join(instanceRoot, "instance.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          name: LOCAL_INSTANCE,
          mode: "source-native",
          root: instanceRoot,
          project: composeProject(instanceRoot, LOCAL_INSTANCE),
          origin: expectedOrigin,
          port: webPort,
          releaseDir,
          computerConfig: path.join(instanceRoot, "computer", "config.json"),
          computerExecutable: "/usr/local/bin/linger-computer",
          source: {
            repo: releaseDir,
            ports: {
              web: webPort,
              teamhub: teamhubPort,
              nodeServices: pickPort(59400),
              document: pickPort(59500),
              postgres: pickPort(59600),
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const hubConfig = new ConfigStore(path.join(tmpRoot, "hub-config.json"), {
      serverUrl: expectedOrigin,
      localServer: true,
      displayName: "Legacy Hub",
    });
    const hub = new TailscaleMeshModule({
      ...loopbackInviteHub,
      defaultHostName: "Legacy Hub",
      localServer: {
        home: defaultHome,
        activeHome: async () => customHome,
        hasLocalInstance: async () => true,
        account: async () => ({
          email: "owner@linger.local",
          password: "legacy-password-123",
          file: path.join(instanceRoot, "local-account.json"),
        }),
        switchToLocalServer: async () => expectedOrigin,
      },
      discoverAddresses: () => ({
        lan: ["192.168.1.30"],
        tailscale: [],
        allIps: ["127.0.0.1", "192.168.1.30"],
      }),
      probeTailscale: async () => ({
        cliAvailable: false,
        running: false,
        addresses: [],
        peers: [],
      }),
    });
    cleanups.push(() => hub.stop());
    await hub.start({
      config: hubConfig,
      bus: new EventBus(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => undefined,
    } as unknown as ModuleContext);

    const enabled = await enableInviteHub(hub);
    const invited = await hub.runCommand({ op: "invite.create" });
    const parsedInvite = parseMeshInvite(invited.invite!.inviteToken)!;

    const setSessionCookieMock = vi.fn(async () => undefined);
    const spokeConfig = new ConfigStore(
      path.join(tmpRoot, "spoke-config.json"),
      { serverUrl: "http://localhost:3999", localServer: true },
    );
    const spoke = new TailscaleMeshModule({
      allowLoopbackJoin: true,
      setSessionCookie: setSessionCookieMock,
      discoverAddresses: () => ({
        lan: ["192.168.1.31"],
        tailscale: [],
        allIps: ["127.0.0.1", "192.168.1.31"],
      }),
      probeTailscale: async () => ({
        cliAvailable: false,
        running: false,
        addresses: [],
        peers: [],
      }),
    });
    cleanups.push(() => spoke.stop());
    await spoke.start({
      config: spokeConfig,
      bus: new EventBus(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: (name: string) =>
        name === "WindowManager" ? { setServer: () => true } : undefined,
    } as unknown as ModuleContext);

    const loopbackHubUrl = `http://127.0.0.1:${enabled.hubListenPort}`;
    await spoke.runCommand({
      op: "hub.join",
      target: encodeMeshInvite({
        hubUrl: loopbackHubUrl,
        code: parsedInvite.code,
        hostName: "Legacy Hub",
        expiresAt: Date.now() + 60_000,
      }),
    });

    expect(loginBody).toEqual({
      identifier: "owner@linger.local",
      password: "legacy-password-123",
    });
    expect(setSessionCookieMock).toHaveBeenCalledWith(
      loopbackHubUrl,
      "legacy_password_session",
    );
  });

  it("fails closed without sending credentials when TeamHub fails local identity proof", async () => {
    const tmpRoot = await mkdtemp(
      path.join(os.tmpdir(), "linger-mesh-unverified-"),
    );
    cleanups.push(() => rm(tmpRoot, { recursive: true, force: true }));

    const localHome = path.join(tmpRoot, "home");
    const instanceRoot = path.join(localHome, "instances", LOCAL_INSTANCE);
    const releaseDir = path.join(tmpRoot, "release");
    await mkdir(instanceRoot, { recursive: true, mode: 0o700 });

    const identityKey = randomBytes(32);
    const wrongKey = randomBytes(32);
    await writeFile(
      localIdentityKeyFile(instanceRoot),
      `${identityKey.toString("base64")}\n`,
      { mode: 0o600 },
    );

    const webServer = http.createServer((req, res) => {
      if (req.url === "/healthz") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      webServer.listen(0, "127.0.0.1", resolve),
    );
    const webPort = (webServer.address() as AddressInfo).port;
    const expectedOrigin = `http://localhost:${webPort}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          webServer.closeAllConnections?.();
          webServer.close(() => resolve());
        }),
    );

    let loginCalls = 0;
    const teamhubServer = http.createServer((req, res) => {
      if (req.url === "/v0/local/identity" && req.method === "POST") {
        const wrongProof = localIdentityProof(
          wrongKey,
          "wrong",
          expectedOrigin,
        ).toString("base64url");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ proof: wrongProof }));
        return;
      }
      if (req.url === "/v0/auth/login" && req.method === "POST") {
        loginCalls += 1;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      teamhubServer.listen(0, "127.0.0.1", resolve),
    );
    const teamhubPort = (teamhubServer.address() as AddressInfo).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          teamhubServer.closeAllConnections?.();
          teamhubServer.close(() => resolve());
        }),
    );

    const usedPorts = new Set<number>([webPort, teamhubPort]);
    const pickPort = (base: number): number => {
      let port = base;
      while (usedPorts.has(port)) port += 1;
      usedPorts.add(port);
      return port;
    };
    await writeFile(
      path.join(instanceRoot, "instance.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          name: LOCAL_INSTANCE,
          mode: "source-native",
          root: instanceRoot,
          project: composeProject(instanceRoot, LOCAL_INSTANCE),
          origin: expectedOrigin,
          port: webPort,
          releaseDir,
          computerConfig: path.join(instanceRoot, "computer", "config.json"),
          computerExecutable: "/usr/local/bin/linger-computer",
          source: {
            repo: releaseDir,
            ports: {
              web: webPort,
              teamhub: teamhubPort,
              nodeServices: pickPort(59700),
              document: pickPort(59800),
              postgres: pickPort(59900),
            },
          },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const hubLog = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const accountMock = vi.fn(async () => ({
      email: "owner@linger.local",
      password: "should-never-be-sent",
      file: path.join(instanceRoot, "local-account.json"),
    }));
    const hub = new TailscaleMeshModule({
      ...loopbackInviteHub,
      defaultHostName: "Forged Hub",
      localServer: {
        home: localHome,
        hasLocalInstance: async () => true,
        account: accountMock,
        switchToLocalServer: async () => expectedOrigin,
      },
      discoverAddresses: () => ({
        lan: ["192.168.1.40"],
        tailscale: [],
        allIps: ["127.0.0.1", "192.168.1.40"],
      }),
      probeTailscale: async () => ({
        cliAvailable: false,
        running: false,
        addresses: [],
        peers: [],
      }),
    });
    cleanups.push(() => hub.stop());
    await hub.start({
      config: new ConfigStore(path.join(tmpRoot, "hub-config.json"), {
        serverUrl: expectedOrigin,
        localServer: true,
      }),
      bus: new EventBus(),
      log: hubLog,
      get: () => undefined,
    } as unknown as ModuleContext);

    const enabled = await enableInviteHub(hub);
    const invited = await hub.runCommand({ op: "invite.create" });
    const parsedInvite = parseMeshInvite(invited.invite!.inviteToken)!;

    const spoke = new TailscaleMeshModule({
      allowLoopbackJoin: true,
      discoverAddresses: () => ({
        lan: ["192.168.1.41"],
        tailscale: [],
        allIps: ["127.0.0.1", "192.168.1.41"],
      }),
      probeTailscale: async () => ({
        cliAvailable: false,
        running: false,
        addresses: [],
        peers: [],
      }),
    });
    cleanups.push(() => spoke.stop());
    await spoke.start({
      config: new ConfigStore(path.join(tmpRoot, "spoke-config.json"), {
        serverUrl: "http://localhost:3999",
        localServer: true,
      }),
      bus: new EventBus(),
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: (name: string) =>
        name === "WindowManager" ? { setServer: () => true } : undefined,
    } as unknown as ModuleContext);

    await expect(
      spoke.runCommand({
        op: "hub.join",
        target: encodeMeshInvite({
          hubUrl: `http://127.0.0.1:${enabled.hubListenPort}`,
          code: parsedInvite.code,
          hostName: "Forged Hub",
          expiresAt: Date.now() + 60_000,
        }),
      }),
    ).rejects.toThrow("The Hub rejected this join invite (HTTP 503).");

    expect(accountMock).not.toHaveBeenCalled();
    expect(loginCalls).toBe(0);
    expect(hubLog.warn).toHaveBeenCalledWith(
      "tailscale_mesh.mint_session_failed",
      expect.objectContaining({
        error: "LingerX on this computer is not responding.",
        reason: "wrong proof",
      }),
    );
  });

  it("supports tailscale serve loopback proxy X-Forwarded-Host, IPv6 Tailscale hosts, and document preview rewriting", async () => {
    const observedHeaders: http.IncomingHttpHeaders[] = [];
    const upstream = http.createServer((req, res) => {
      observedHeaders.push(req.headers);
      if (
        req.method === "POST" &&
        req.url === "/v0/local-computer-enrollments/enr_ts/exchange"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            computer_id: "computer_remote",
            tenant_id: "tenant_1",
            gateway_url: "ws://127.0.0.1:58802/v1/runner-gateway",
            gateway_token: "sr1.fake.token",
          }),
        );
        return;
      }
      if (
        req.method === "POST" &&
        req.url === "/v0/document-versions/ver_1/preview-sessions"
      ) {
        res.writeHead(201, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            preview_url:
              "http://localhost:58798/v0/document-previews/tok123/report.html?v=1",
            expires_at: "2026-12-10T10:00:00Z",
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
      socket.end();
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

    const gateway = new TailscaleMeshGateway({
      bindHost: "127.0.0.1",
      port: 0,
      hostName: () => "Mac Mini Hub",
      hostname: "mac-mini",
      getUpstreamOrigin: () => upstreamOrigin,
      getAddresses: () => ({
        lan: ["192.168.1.10"],
        tailscale: ["100.69.249.28", "fd7a:115c:a1e0::1"],
        allIps: [
          "127.0.0.1",
          "192.168.1.10",
          "100.69.249.28",
          "fd7a:115c:a1e0::1",
        ],
      }),
      getTailscaleDnsName: () => "mac-mini.tail1234.ts.net",
      invites: new MeshInviteManager(),
      mintSession: async () => undefined,
    });
    const port = await gateway.start();
    cleanups.push(() => gateway.stop());

    const requestRaw = (
      method: string,
      reqPath: string,
      headers: http.OutgoingHttpHeaders,
      body?: string,
    ) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = http.request(
          {
            agent: false,
            hostname: "127.0.0.1",
            port,
            method,
            path: reqPath,
            headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                text: Buffer.concat(chunks).toString("utf8"),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(body);
      });

    for (const path of [
      "/v0/local/airgap",
      "/v0/local/runtime-modules",
      "/v0/local/network-activity",
      "/v0/%6cocal/airgap",
    ]) {
      const blocked = await requestRaw("PUT", path, {
        host: `127.0.0.1:${port}`,
        "x-forwarded-for": "100.64.0.2",
      });
      expect(blocked.status, path).toBe(403);
    }
    expect(observedHeaders).toHaveLength(0);
    const phone = await requestRaw("PUT", "/v0/me/phone/push-preferences", {
      host: `127.0.0.1:${port}`,
      "x-forwarded-for": "100.64.0.2",
      "x-linger-mesh-forwarded": "0",
      "x-linger-operation-id": "op-1",
      "x-linger-execution-lease-id": "lease-1",
      "X-Linger-Companion-Device-Id": "untrusted",
      "X-Linger-Companion-Signature": "untrusted",
    });
    expect(phone.status).toBe(200);
    expect(observedHeaders[0]).toMatchObject({
      "x-forwarded-for": "100.64.0.2, 127.0.0.1",
      "x-linger-mesh-forwarded": "1",
      "x-linger-operation-id": "op-1",
      "x-linger-execution-lease-id": "lease-1",
    });
    expect(
      Object.keys(observedHeaders[0]!).some((name) =>
        name.startsWith("x-linger-companion-"),
      ),
    ).toBe(false);

    // 1. `tailscale serve` forwarding with Host=127.0.0.1:<port> + X-Forwarded-Host/Proto.
    const serveExchange = await requestRaw(
      "POST",
      "/v0/local-computer-enrollments/enr_ts/exchange",
      {
        host: `127.0.0.1:${port}`,
        "x-forwarded-host": "mac-mini.tail1234.ts.net",
        "x-forwarded-proto": "https",
        "content-type": "application/json",
      },
      "{}",
    );
    expect(serveExchange.status).toBe(200);
    expect(JSON.parse(serveExchange.text).gateway_url).toBe(
      "wss://mac-mini.tail1234.ts.net/v1/runner-gateway",
    );
    expect(observedHeaders.at(-1)?.["x-forwarded-host"]).toBe(
      "mac-mini.tail1234.ts.net",
    );
    expect(observedHeaders.at(-1)?.["x-forwarded-proto"]).toBe("https");

    // 2. Document preview session rewrites loopback preview_url to the Tailscale Serve origin.
    const previewRes = await requestRaw(
      "POST",
      "/v0/document-versions/ver_1/preview-sessions",
      {
        host: `127.0.0.1:${port}`,
        "x-forwarded-host": "mac-mini.tail1234.ts.net",
        "x-forwarded-proto": "https",
        origin: "https://mac-mini.tail1234.ts.net",
        "content-type": "application/json",
      },
      "{}",
    );
    expect(previewRes.status).toBe(201);
    expect(JSON.parse(previewRes.text).preview_url).toBe(
      "https://mac-mini.tail1234.ts.net/v0/document-previews/tok123/report.html?v=1",
    );
    expect(observedHeaders.at(-1)?.origin).toBe(upstreamOrigin);

    // 3. WebSocket upgrade through `tailscale serve` forwards MagicDNS host and https proto.
    await new Promise<void>((resolve, reject) => {
      const socket = net.connect(port, "127.0.0.1", () => {
        socket.write(
          `GET /v1/runner-gateway HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Forwarded-Host: mac-mini.tail1234.ts.net\r\nX-Forwarded-Proto: https\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
        );
      });
      socket.once("data", (chunk) => {
        expect(chunk.toString("utf8")).toContain("101 Switching Protocols");
        socket.destroy();
        resolve();
      });
      socket.once("error", reject);
    });
    expect(observedHeaders.at(-1)?.["x-forwarded-host"]).toBe(
      "mac-mini.tail1234.ts.net",
    );
    expect(observedHeaders.at(-1)?.["x-forwarded-proto"]).toBe("https");

    // 4. Tailscale IPv6 Host is allowed and rewrites enrollment gateway_url cleanly.
    const ipv6Exchange = await requestRaw(
      "POST",
      "/v0/local-computer-enrollments/enr_ts/exchange",
      {
        host: `[fd7a:115c:a1e0::1]:${port}`,
        "content-type": "application/json",
      },
      "{}",
    );
    expect(ipv6Exchange.status).toBe(200);
    expect(JSON.parse(ipv6Exchange.text).gateway_url).toBe(
      `ws://[fd7a:115c:a1e0::1]:${port}/v1/runner-gateway`,
    );

    // 5. Untrusted X-Forwarded-Host from loopback is rejected fail-closed (403).
    const badForwarded = await requestRaw("GET", "/v0/test", {
      host: `127.0.0.1:${port}`,
      "x-forwarded-host": "evil.example.com",
      "x-forwarded-proto": "https",
    });
    expect(badForwarded.status).toBe(403);

    // 6. Direct unit check: rewriteDocumentPreviewUrl keeps non-loopback preview URLs untouched.
    const externalPreview = JSON.stringify({
      preview_url: "https://cdn.example.com/v0/document-previews/tok/file.html",
    });
    expect(
      rewriteDocumentPreviewUrl(externalPreview, "100.69.249.28:48220", "http"),
    ).toBe(externalPreview);
  });

  it("enforces allowLan=false strictly even when EasyTier VPN or manual virtual LAN hosts are present", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const upstreamOrigin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          upstream.closeAllConnections?.();
          upstream.close(() => resolve());
        }),
    );

    const requestAsPeer = async (
      port: number,
      peerIp: string,
      host: string,
    ): Promise<{ status: number; body: Record<string, unknown> }> =>
      new Promise((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            method: "GET",
            path: "/__mesh/health",
            headers: { host, "x-test-peer": peerIp },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (c: Buffer) => chunks.push(c));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end();
      });

    // Case 1: allowLanPeers=false + allowVpnPeers=true with EasyTier 10.126.126.2/24
    // and manual virtual LAN host 10.200.0.9.
    const gwVpnEnabled = new TailscaleMeshGateway({
      bindHost: "127.0.0.1",
      port: 0,
      hostName: () => "Studio Hub",
      hostname: "studio-hub",
      getUpstreamOrigin: () => upstreamOrigin,
      getAddresses: () => ({
        lan: ["192.168.1.42"],
        tailscale: ["100.64.10.1"],
        vpn: ["10.126.126.2"],
        vpnCidrs: ["10.126.126.2/24"],
        allIps: ["127.0.0.1", "192.168.1.42", "100.64.10.1", "10.126.126.2"],
      }),
      getManualVirtualNetHosts: () => ["10.200.0.9"],
      invites: new MeshInviteManager(),
      mintSession: async () => "cookie",
      allowLoopbackPeers: false,
      allowLanPeers: false,
      allowVpnPeers: true,
      getPeerAddress: (req) => String(req.headers["x-test-peer"] ?? ""),
    });
    const port1 = await gwVpnEnabled.start();
    cleanups.push(() => gwVpnEnabled.stop());

    // Physical Wi-Fi LAN peer 192.168.1.50 MUST be rejected with 403!
    const lanPeer = await requestAsPeer(
      port1,
      "192.168.1.50",
      `10.126.126.2:${port1}`,
    );
    expect(lanPeer.status).toBe(403);
    expect(lanPeer.body.error).toBe("MESH_PEER_FORBIDDEN");

    // Unrelated RFC1918 peer outside EasyTier /24 MUST be rejected with 403!
    const otherRfc1918 = await requestAsPeer(
      port1,
      "10.126.127.9",
      `10.126.126.2:${port1}`,
    );
    expect(otherRfc1918.status).toBe(403);

    // EasyTier subnet peer 10.126.126.9 is allowed.
    const easytierPeer = await requestAsPeer(
      port1,
      "10.126.126.9",
      `10.126.126.2:${port1}`,
    );
    expect(easytierPeer.status).toBe(200);

    // Exact manual virtual LAN IP peer 10.200.0.9 is allowed, while sibling 10.200.0.10 is rejected.
    const manualExact = await requestAsPeer(
      port1,
      "10.200.0.9",
      `10.200.0.9:${port1}`,
    );
    expect(manualExact.status).toBe(200);
    const manualSibling = await requestAsPeer(
      port1,
      "10.200.0.10",
      `10.200.0.9:${port1}`,
    );
    expect(manualSibling.status).toBe(403);

    // Tailscale peer 100.64.10.2 is allowed.
    const tsPeer = await requestAsPeer(
      port1,
      "100.64.10.2",
      `100.64.10.1:${port1}`,
    );
    expect(tsPeer.status).toBe(200);

    // Case 2: allowLanPeers=false and allowVpnPeers omitted (must default false, NEVER auto-enable via hasVpn).
    const gwVpnDefault = new TailscaleMeshGateway({
      bindHost: "127.0.0.1",
      port: 0,
      hostName: () => "Studio Hub",
      hostname: "studio-hub",
      getUpstreamOrigin: () => upstreamOrigin,
      getAddresses: () => ({
        lan: ["192.168.1.42"],
        tailscale: ["100.64.10.1"],
        vpn: ["10.126.126.2"],
        vpnCidrs: ["10.126.126.2/24"],
        allIps: ["127.0.0.1", "192.168.1.42", "100.64.10.1", "10.126.126.2"],
      }),
      invites: new MeshInviteManager(),
      mintSession: async () => "cookie",
      allowLoopbackPeers: false,
      allowLanPeers: false,
      getPeerAddress: (req) => String(req.headers["x-test-peer"] ?? ""),
    });
    const port2 = await gwVpnDefault.start();
    cleanups.push(() => gwVpnDefault.stop());

    expect(
      (await requestAsPeer(port2, "192.168.1.50", `100.64.10.1:${port2}`))
        .status,
    ).toBe(403);
    expect(
      (await requestAsPeer(port2, "10.126.126.9", `10.126.126.2:${port2}`))
        .status,
    ).toBe(403);
    expect(
      (await requestAsPeer(port2, "100.64.10.2", `100.64.10.1:${port2}`))
        .status,
    ).toBe(200);

    // Case 3: Real discoverAddresses() with /32 EasyTier mesh interface (et_0 10.126.126.5/32)
    // safely allows EasyTier /24 sibling peer 10.126.126.9 while STILL rejecting physical LAN
    // peer 192.168.1.50 (403) and blocking any manual IP inside the physical LAN /24!
    const gwSlash32Mesh = new TailscaleMeshGateway({
      bindHost: "127.0.0.1",
      port: 0,
      hostName: () => "Studio Hub",
      hostname: "studio-hub",
      getUpstreamOrigin: () => upstreamOrigin,
      getAddresses: () =>
        discoverAddresses({
          en0: [
            {
              address: "192.168.1.42",
              netmask: "255.255.255.0",
              family: "IPv4",
              mac: "00:11:22:33:44:55",
              internal: false,
              cidr: "192.168.1.42/24",
            },
          ],
          et_0: [
            {
              address: "10.126.126.5",
              netmask: "255.255.255.255",
              family: "IPv4",
              mac: "00:11:22:33:44:56",
              internal: false,
              cidr: "10.126.126.5/32",
            },
          ],
        }),
      getManualVirtualNetHosts: () => ["192.168.1.50", "10.200.0.9"],
      invites: new MeshInviteManager(),
      mintSession: async () => "cookie",
      allowLoopbackPeers: false,
      allowLanPeers: false,
      allowVpnPeers: true,
      getPeerAddress: (req) => String(req.headers["x-test-peer"] ?? ""),
    });
    const port3 = await gwSlash32Mesh.start();
    cleanups.push(() => gwSlash32Mesh.stop());

    // EasyTier /24 peer 10.126.126.9 is allowed via safe /32 -> /24 expansion.
    expect(
      (await requestAsPeer(port3, "10.126.126.9", `10.126.126.5:${port3}`))
        .status,
    ).toBe(200);
    // Physical LAN peer 192.168.1.50 MUST still return 403 even if listed manually!
    const lanBypassAttempt = await requestAsPeer(
      port3,
      "192.168.1.50",
      `10.126.126.5:${port3}`,
    );
    expect(lanBypassAttempt.status).toBe(403);
    expect(lanBypassAttempt.body.error).toBe("MESH_PEER_FORBIDDEN");
    // Unrelated RFC1918 peer outside EasyTier /24 still returns 403.
    expect(
      (await requestAsPeer(port3, "10.126.127.9", `10.126.126.5:${port3}`))
        .status,
    ).toBe(403);
    // Non-overlapping manual RFC1918 IP 10.200.0.9 keeps exact minimal allow.
    expect(
      (await requestAsPeer(port3, "10.200.0.9", `10.200.0.9:${port3}`)).status,
    ).toBe(200);

    // Helper for building OS NetworkInterfaceInfo stubs with exact prefix lengths.
    const ifaceEntry = (
      address: string,
      prefixBits: number,
    ): os.NetworkInterfaceInfo => {
      const mask =
        prefixBits === 32 ? 0xffffffff : (~0 << (32 - prefixBits)) >>> 0;
      const netmask = [
        (mask >>> 24) & 0xff,
        (mask >>> 16) & 0xff,
        (mask >>> 8) & 0xff,
        mask & 0xff,
      ].join(".");
      return {
        address,
        netmask,
        family: "IPv4",
        mac: "00:11:22:33:44:55",
        internal: false,
        cidr: `${address}/${prefixBits}`,
      };
    };

    const startOverlapGateway = async (
      interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]>,
      manualHosts: readonly string[] = [],
    ): Promise<number> => {
      const gw = new TailscaleMeshGateway({
        bindHost: "127.0.0.1",
        port: 0,
        hostName: () => "Studio Hub",
        hostname: "studio-hub",
        getUpstreamOrigin: () => upstreamOrigin,
        getAddresses: () => discoverAddresses(interfaces),
        ...(manualHosts.length > 0
          ? { getManualVirtualNetHosts: () => manualHosts }
          : {}),
        invites: new MeshInviteManager(),
        mintSession: async () => "cookie",
        allowLoopbackPeers: false,
        allowLanPeers: false,
        allowVpnPeers: true,
        getPeerAddress: (req) => String(req.headers["x-test-peer"] ?? ""),
      });
      const listenPort = await gw.start();
      cleanups.push(() => gw.stop());
      return listenPort;
    };

    // Scenario 1: en0 192.168.1.42/24 + et_0 192.168.1.50/32 -> BOTH .50 and .51 MUST return 403!
    const p1 = await startOverlapGateway({
      en0: [ifaceEntry("192.168.1.42", 24)],
      et_0: [ifaceEntry("192.168.1.50", 32)],
    });
    for (const peer of ["192.168.1.50", "192.168.1.51"]) {
      const res = await requestAsPeer(p1, peer, `192.168.1.50:${p1}`);
      expect(res.status, `scenario 1 peer ${peer}`).toBe(403);
      expect(res.body.error).toBe("MESH_PEER_FORBIDDEN");
    }

    // Scenario 2: en0 10.126.126.42/16 + et_0 10.126.126.5/32 -> peer 10.126.126.9 MUST return 403!
    const p2 = await startOverlapGateway({
      en0: [ifaceEntry("10.126.126.42", 16)],
      et_0: [ifaceEntry("10.126.126.5", 32)],
    });
    for (const peer of ["10.126.126.9", "10.126.5.9"]) {
      const res = await requestAsPeer(p2, peer, `10.126.126.5:${p2}`);
      expect(res.status, `scenario 2 peer ${peer}`).toBe(403);
      expect(res.body.error).toBe("MESH_PEER_FORBIDDEN");
    }

    // Scenario 3: en0 10.126.126.42/16 + manual 10.126.126.9 -> peer 10.126.126.9 MUST return 403!
    const p3 = await startOverlapGateway(
      { en0: [ifaceEntry("10.126.126.42", 16)] },
      ["10.126.126.9"],
    );
    const s3 = await requestAsPeer(p3, "10.126.126.9", `10.126.126.9:${p3}`);
    expect(s3.status).toBe(403);
    expect(s3.body.error).toBe("MESH_PEER_FORBIDDEN");

    // Scenario 4: en0 192.168.1.42/23 + et_0 192.168.0.5/32 -> peer 192.168.0.9 MUST return 403!
    const p4 = await startOverlapGateway({
      en0: [ifaceEntry("192.168.1.42", 23)],
      et_0: [ifaceEntry("192.168.0.5", 32)],
    });
    for (const peer of ["192.168.0.9", "192.168.0.5"]) {
      const res = await requestAsPeer(p4, peer, `192.168.0.5:${p4}`);
      expect(res.status, `scenario 4 peer ${peer}`).toBe(403);
      expect(res.body.error).toBe("MESH_PEER_FORBIDDEN");
    }

    // Scenario 5 (positive control): en0 192.168.1.42/24 + et_0 10.126.126.5/32 ->
    // EasyTier peer 10.126.126.9 passes (200) while physical LAN peer 192.168.1.50 returns 403.
    const p5 = await startOverlapGateway({
      en0: [ifaceEntry("192.168.1.42", 24)],
      et_0: [ifaceEntry("10.126.126.5", 32)],
    });
    expect(
      (await requestAsPeer(p5, "10.126.126.9", `10.126.126.5:${p5}`)).status,
    ).toBe(200);
    const s5Lan = await requestAsPeer(p5, "192.168.1.50", `10.126.126.5:${p5}`);
    expect(s5Lan.status).toBe(403);
    expect(s5Lan.body.error).toBe("MESH_PEER_FORBIDDEN");
  });

  it("TailscaleMeshModule explicitly passes allowVpnPeers and immediately refreshes hubEndpoints on manual virtual LAN updates", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "linger-mesh-vpn-"));
    cleanups.push(() => rm(tmpDir, { recursive: true, force: true }));
    const config = new ConfigStore(path.join(tmpDir, "config.json"));
    config.update({
      serverUrl: "http://127.0.0.1:3000",
      localServer: true,
      tailscaleMesh: { enabled: true, port: 48220, allowLan: false },
    });

    const capturedOptions: TailscaleMeshGatewayOptions[] = [];
    const bus = new EventBus();
    const emittedEvents: string[] = [];
    bus.on("tailscale-mesh.changed", () => emittedEvents.push("changed"));

    const module = new TailscaleMeshModule({
      discoverAddresses: () => ({
        lan: ["192.168.1.42"],
        tailscale: ["100.64.10.1"],
        vpn: [],
        vpnCidrs: [],
        allIps: ["127.0.0.1", "192.168.1.42", "100.64.10.1"],
      }),
      probeTailscale: async () => ({
        cliAvailable: false,
        running: true,
        selfIp: "100.64.10.1",
        addresses: ["100.64.10.1"],
        peers: [],
      }),
      resolveLocalEndpoints: async () => ({
        origin: "http://127.0.0.1:8080",
        webOrigin: "http://127.0.0.1:3000",
        root: tmpDir,
      }),
      gatewayFactory: (opts) => {
        capturedOptions.push(opts);
        return {
          start: async () => opts.port,
          stop: async () => undefined,
          port: () => opts.port,
          activeConnections: () => 0,
          invalidateAddressCache: () => undefined,
        } as unknown as TailscaleMeshGateway;
      },
    });

    const ctx: ModuleContext = {
      config,
      bus,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      get: () => {
        throw new Error("unused");
      },
    };
    await module.start(ctx);
    await module.runCommand({ op: "refresh" });
    cleanups.push(() => module.stop());

    expect(capturedOptions.at(-1)?.allowLanPeers).toBe(false);
    expect(capturedOptions.at(-1)?.allowVpnPeers).toBe(false);
    expect(module.state().vpnAddresses).toBeUndefined();

    emittedEvents.length = 0;
    config.update({
      companion: { manualVirtualNetHosts: ["10.126.126.9"] },
    });
    const refreshed = await module.refreshManualVirtualNetHosts();
    expect(refreshed.vpnAddresses).toEqual(["10.126.126.9"]);
    expect(refreshed.hubEndpoints).toContainEqual({
      url: "http://10.126.126.9:48220",
      kind: "vpn",
    });
    expect(emittedEvents.length).toBeGreaterThan(0);
    expect(capturedOptions.at(-1)?.allowLanPeers).toBe(false);
    expect(capturedOptions.at(-1)?.allowVpnPeers).toBe(true);
  });
});
