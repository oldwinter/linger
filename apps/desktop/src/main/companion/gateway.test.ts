import { createHmac } from "node:crypto";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { PassThrough } from "node:stream";
import tls from "node:tls";

import { afterEach, describe, expect, it, vi } from "vitest";

import { lingerHome } from "@linger/local-installation/home";
import type { HerdrCoreLocalBridge } from "../herdr-core/local-bridge.js";
import type { Logger } from "../log.js";
import { silentLog, tempDirectory } from "../test-support.js";
import {
  buildUpstreamHeaders,
  CompanionGateway,
  DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS,
  isAllowedV0Route,
  JURY_DEBATE_UPSTREAM_HEADER_TIMEOUT_MS,
  PACKAGE_PREVIEW_UPSTREAM_HEADER_TIMEOUT_MS,
  readJsonBody,
  resolveUpstreamHeaderTimeoutMs,
  type UpstreamHeaderTimeoutRule,
} from "./gateway.js";
import {
  PairingManager,
  TOKEN_ROTATION_GRACE_MS,
  ensureHostId,
} from "./pairing.js";
import { computeSpkiFingerprint, ensureTlsMaterial } from "./tls.js";

vi.mock("@linger/local-installation/home", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@linger/local-installation/home")>()),
  lingerHome: vi.fn(() => tempDirectory()),
}));

interface HttpResponse {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
  readonly rawBody: Buffer;
  readonly tlsProtocol?: string | null;
  readonly peerSpkiFingerprint?: string;
}

function requestRaw(options: {
  readonly tls: boolean;
  readonly port: number;
  readonly method?: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const reqOptions = {
      hostname: "127.0.0.1",
      port: options.port,
      method: options.method ?? "GET",
      path: options.path,
      headers: options.headers ?? {},
    };
    const req = options.tls
      ? https.request({ ...reqOptions, rejectUnauthorized: false })
      : http.request(reqOptions);

    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      let tlsProtocol: string | null | undefined;
      let peerSpkiFingerprint: string | undefined;
      if (options.tls && res.socket instanceof tls.TLSSocket) {
        tlsProtocol = res.socket.getProtocol();
        const peerCert = res.socket.getPeerX509Certificate();
        if (peerCert) {
          peerSpkiFingerprint = computeSpkiFingerprint(peerCert);
        }
      }
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const rawBody = Buffer.concat(chunks);
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: rawBody.toString("utf8"),
          rawBody,
          tlsProtocol,
          peerSpkiFingerprint,
        });
      });
    });
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function startUpstreamServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  onUpgrade?: (
    req: IncomingMessage,
    socket: import("node:stream").Duplex,
    head: Buffer,
  ) => void,
): Promise<{
  readonly url: string;
  readonly close: () => Promise<void>;
}> {
  const server = http.createServer(handler);
  const sockets = new Set<import("node:net").Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  if (onUpgrade) server.on("upgrade", onUpgrade);
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        for (const s of sockets) {
          if (!s.destroyed) s.destroy();
        }
        sockets.clear();
      }),
  };
}

describe("CompanionGateway end-to-end", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    for (const stop of cleanups.splice(0).reverse()) {
      await stop();
    }
  });

  async function createHarness(
    options: {
      readonly tls?: boolean;
      readonly teamhubHandler?: (
        req: IncomingMessage,
        res: ServerResponse,
      ) => void;
      readonly docUpgrade?: (
        req: IncomingMessage,
        socket: import("node:stream").Duplex,
        head: Buffer,
      ) => void;
      readonly customHost?: string;
      readonly getAddresses?: () => {
        readonly lan: readonly string[];
        readonly tailscale: readonly string[];
        readonly vpn?: readonly string[];
        readonly vpnCidrs?: readonly string[];
        readonly allIps: readonly string[];
      };
      readonly getManualVirtualNetHosts?: () => readonly string[];
      readonly pairRateLimitMax?: number;
      readonly pairRateLimitWindowMs?: number;
      readonly maxSsePerDevice?: number;
      readonly maxSseTotal?: number;
      readonly bodyReadTimeoutMs?: number;
      readonly upstreamHeaderTimeoutMs?: number;
      readonly routeUpstreamHeaderTimeouts?: readonly UpstreamHeaderTimeoutRule[];
      readonly wsHandshakeTimeoutMs?: number;
      readonly getHerdrCoreBridge?: () => HerdrCoreLocalBridge | undefined;
      readonly workspaceRoots?: readonly {
        readonly path: string;
        readonly name?: string;
      }[];
      readonly dir?: string;
      readonly now?: () => number;
      readonly monotonicNow?: () => number;
      readonly rotationGraceMs?: number;
      readonly log?: Logger;
      readonly teamhubUrlOverride?: string;
      readonly documentRuntimeUrlOverride?: string;
      readonly getLiveKitUpstreamUrl?: () => string | undefined;
    } = {},
  ) {
    const useTls = options.tls ?? true;
    const dir = options.dir ?? path.join(tempDirectory(), "companion");
    const hostId = ensureHostId(dir);
    const tlsMaterial = useTls ? ensureTlsMaterial(dir) : undefined;
    const logger = options.log ?? silentLog;

    const teamhub = await startUpstreamServer(
      options.teamhubHandler ??
        ((req, res) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              path: req.url,
              cookie: req.headers.cookie ?? null,
              authorization: req.headers.authorization ?? null,
            }),
          );
        }),
    );
    cleanups.push(teamhub.close);

    const docRuntime = await startUpstreamServer((_req, res) => {
      res.writeHead(426);
      res.end();
    }, options.docUpgrade);
    cleanups.push(docRuntime.close);

    const gatewayRef: { current?: CompanionGateway } = {};
    const pairing = new PairingManager({
      directory: dir,
      hostId,
      getHostName: () => "Test Mac",
      getTlsFingerprint: () => tlsMaterial?.fingerprint ?? "",
      getTenantId: () => "tenant_1",
      mintDeviceSession: async () => ({
        sessionCookie: "initial_session_cookie",
        sessionMode: "dedicated",
        tenantId: "tenant_1",
      }),
      onDeviceRevoked: (id) => gatewayRef.current?.revokeDeviceConnections(id),
      log: logger,
      ...(options.now ? { now: options.now } : {}),
      ...(options.monotonicNow ? { monotonicNow: options.monotonicNow } : {}),
      ...(options.rotationGraceMs !== undefined
        ? { rotationGraceMs: options.rotationGraceMs }
        : {}),
    });

    const gateway = new CompanionGateway({
      bindHost: "127.0.0.1",
      port: 0,
      tls: useTls,
      ...(tlsMaterial ? { tlsMaterial } : {}),
      pairing,
      hostId,
      getHostName: () => "Test Mac",
      desktopVersion: "0.16.20",
      ...(options.customHost ? { customHost: options.customHost } : {}),
      hostname: "test-mac.local",
      getAddresses:
        options.getAddresses ??
        (() => ({
          lan: ["192.168.1.25"],
          tailscale: ["100.64.0.9"],
          allIps: ["127.0.0.1", "::1", "192.168.1.25", "100.64.0.9"],
        })),
      ...(options.getManualVirtualNetHosts
        ? { getManualVirtualNetHosts: options.getManualVirtualNetHosts }
        : {}),
      getTeamHubBaseUrl: () => options.teamhubUrlOverride ?? teamhub.url,
      getDocumentRuntimeUrl: () =>
        options.documentRuntimeUrlOverride ?? docRuntime.url,
      ...(options.getLiveKitUpstreamUrl
        ? { getLiveKitUpstreamUrl: options.getLiveKitUpstreamUrl }
        : {}),
      getStatusSnapshot: () => ({
        computer_id: "comp_1",
        daemon_connection: "online",
        runtime_state: "ready",
        active_operations: 2,
        prevent_sleep: true,
        local_server_phase: "ready",
        local_models_degraded: false,
        server_url_mode: "local",
      }),
      ...(options.pairRateLimitMax !== undefined
        ? { pairRateLimitMax: options.pairRateLimitMax }
        : {}),
      ...(options.pairRateLimitWindowMs !== undefined
        ? { pairRateLimitWindowMs: options.pairRateLimitWindowMs }
        : {}),
      ...(options.maxSsePerDevice !== undefined
        ? { maxSsePerDevice: options.maxSsePerDevice }
        : {}),
      ...(options.maxSseTotal !== undefined
        ? { maxSseTotal: options.maxSseTotal }
        : {}),
      ...(options.getHerdrCoreBridge
        ? { getHerdrCoreBridge: options.getHerdrCoreBridge }
        : {}),
      ...(options.bodyReadTimeoutMs !== undefined
        ? { bodyReadTimeoutMs: options.bodyReadTimeoutMs }
        : {}),
      ...(options.upstreamHeaderTimeoutMs !== undefined
        ? { upstreamHeaderTimeoutMs: options.upstreamHeaderTimeoutMs }
        : {}),
      ...(options.routeUpstreamHeaderTimeouts !== undefined
        ? { routeUpstreamHeaderTimeouts: options.routeUpstreamHeaderTimeouts }
        : {}),
      ...(options.wsHandshakeTimeoutMs !== undefined
        ? { wsHandshakeTimeoutMs: options.wsHandshakeTimeoutMs }
        : {}),
      ...(options.workspaceRoots
        ? { getWorkspaceRoots: () => options.workspaceRoots! }
        : {}),
      log: logger,
    });
    gatewayRef.current = gateway;
    const port = await gateway.start();
    cleanups.push(() => gateway.stop());

    return {
      dir,
      gateway,
      pairing,
      port,
      hostId,
      tlsMaterial,
      useTls,
      teamhubUrl: teamhub.url,
    };
  }

  async function pairOne(h: Awaited<ReturnType<typeof createHarness>>) {
    const win = h.pairing.openPairingWindow();
    const res = await requestRaw({
      tls: h.useTls,
      port: h.port,
      method: "POST",
      path: "/companion/v1/pair",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        code: win.pair_secret,
        device_name: "Test Phone",
        platform: "ios",
        app_version: "1.2.3",
      }),
    });
    expect(res.status).toBe(200);
    return JSON.parse(res.body) as { device_id: string; token: string };
  }

  it("serves HTTPS over TLS 1.3 with deterministic SPKI fingerprint and supports HTTP opt-in", async () => {
    const h = await createHarness({ tls: true });
    const info = await requestRaw({
      tls: true,
      port: h.port,
      path: "/companion/v1/info",
    });

    expect(info.status).toBe(200);
    expect(info.tlsProtocol).toBe("TLSv1.3");
    expect(info.peerSpkiFingerprint).toBe(h.tlsMaterial!.fingerprint);
    expect(JSON.parse(info.body)).toEqual({
      protocol_version: 1,
      host_id: h.hostId,
      host_name: "Test Mac",
      desktop_version: "0.16.20",
      pairing_open: false,
      tls: true,
      tls_fingerprint: h.tlsMaterial!.fingerprint,
      addresses: { lan: ["192.168.1.25"], tailscale: ["100.64.0.9"] },
    });

    const plain = await createHarness({ tls: false });
    const plainInfo = await requestRaw({
      tls: false,
      port: plain.port,
      path: "/companion/v1/info",
    });
    expect(plainInfo.status).toBe(200);
    expect(JSON.parse(plainInfo.body)).toMatchObject({
      tls: false,
      tls_fingerprint: "",
    });
  });

  it("enforces Origin, Sec-Fetch-Site, Host DNS rebinding, unexposed routes, and forbidden /v0/* paths", async () => {
    const h = await createHarness({
      tls: false,
      customHost: "companion.home.arpa",
    });
    const paired = await pairOne(h);

    // Browser Origin rejected.
    const withOrigin = await requestRaw({
      tls: false,
      port: h.port,
      path: "/companion/v1/info",
      headers: { origin: "https://evil.example" },
    });
    expect(withOrigin.status).toBe(403);

    // Sec-Fetch-Site: cross-site rejected.
    const crossSite = await requestRaw({
      tls: false,
      port: h.port,
      path: "/companion/v1/info",
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);

    // Unexpected Host header rejected (DNS rebinding defense).
    const badHost = await requestRaw({
      tls: false,
      port: h.port,
      path: "/companion/v1/info",
      headers: { host: `rebind.attacker.evil:${h.port}` },
    });
    expect(badHost.status).toBe(403);

    // Allowed hosts: LAN IP, discovered Tailscale IP, matching machine Tailscale MagicDNS, local hostname, customHost.
    for (const host of [
      `192.168.1.25:${h.port}`,
      `100.64.0.9:${h.port}`,
      `test-mac.tail1234.ts.net:${h.port}`,
      `test-mac.local:${h.port}`,
      `companion.home.arpa:${h.port}`,
    ]) {
      const ok = await requestRaw({
        tls: false,
        port: h.port,
        path: "/companion/v1/info",
        headers: { host },
      });
      expect(ok.status, `host ${host} should be allowed`).toBe(200);
    }

    // Unowned CGNAT/Tailscale IPs and unrelated *.ts.net hosts are rejected (DNS rebinding hardening).
    for (const rejectedHost of [
      `100.64.99.99:${h.port}`,
      `[fd7a:115c:a1e0::99]:${h.port}`,
      `other-box.tail1234.ts.net:${h.port}`,
      `evil.ts.net:${h.port}`,
    ]) {
      const denied = await requestRaw({
        tls: false,
        port: h.port,
        path: "/companion/v1/info",
        headers: { host: rejectedHost },
      });
      expect(denied.status, `host ${rejectedHost} must be rejected`).toBe(403);
    }

    // Unexposed routes return 404.
    for (const unexposed of [
      "/",
      "/install/computer",
      "/v1/runner-gateway",
      "/api/agent/tasks",
      "/internal/health",
    ]) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        path: unexposed,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.status, `path ${unexposed} must return 404`).toBe(404);
    }

    // Forbidden /v0/* paths return 403.
    for (const forbidden of [
      "/v0/local/identity",
      "/v0/local/session",
      "/v0/auth/login",
      "/v0/auth/logout",
      "/v0/account/password",
      "/v0/local-computer-enrollments/enr_1/exchange",
      "/v0/tenants/t1/local-computer-enrollments",
    ]) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        method: "POST",
        path: forbidden,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.status, `path ${forbidden} must return 403`).toBe(403);
    }

    // Traversal attempts are rejected before proxying.
    const traversal = await requestRaw({
      tls: false,
      port: h.port,
      path: "/v0/rooms/../auth/login",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(traversal.status).toBe(400);
  });

  it("rate limits pairing attempts per IP and serves status, rotate, and unpair", async () => {
    const h = await createHarness({ tls: false, pairRateLimitMax: 3 });
    h.pairing.openPairingWindow();

    for (let i = 0; i < 3; i += 1) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        method: "POST",
        path: "/companion/v1/pair",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          pin: "000001",
          device_name: "Phone",
          platform: "ios",
        }),
      });
      expect(res.status).toBe(401);
      expect(JSON.parse(res.body)).toMatchObject({
        error: {
          code: "INVALID_CODE",
          details: {
            reason: "invalid_pin",
            remaining_attempts: 5 - (i + 1),
          },
        },
      });
    }
    const limited = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/companion/v1/pair",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pin: "000001",
        device_name: "Phone",
        platform: "ios",
      }),
    });
    expect(limited.status).toBe(429);
    expect(JSON.parse(limited.body)).toMatchObject({
      error: { code: "RATE_LIMITED" },
    });

    // Fresh harness for status, rotate, unpair.
    let clock = 1_700_000_000_000;
    const h2 = await createHarness({ tls: false, now: () => clock });
    const paired = await pairOne(h2);

    const status = await requestRaw({
      tls: false,
      port: h2.port,
      path: "/companion/v1/status",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(status.status).toBe(200);
    expect(JSON.parse(status.body)).toEqual({
      host_id: h2.hostId,
      host_name: "Test Mac",
      desktop_version: "0.16.20",
      computer_id: "comp_1",
      daemon_connection: "online",
      runtime_state: "ready",
      active_operations: 2,
      prevent_sleep: true,
      local_server_phase: "ready",
      local_models_degraded: false,
      server_url_mode: "local",
      device_id: paired.device_id,
      paired_devices_count: 1,
    });

    const rotated = await requestRaw({
      tls: false,
      port: h2.port,
      method: "POST",
      path: "/companion/v1/token/rotate",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(rotated.status).toBe(200);
    const { token: newToken } = JSON.parse(rotated.body) as { token: string };
    expect(newToken).not.toBe(paired.token);

    // Companion control-plane endpoints (/status, /token/rotate, /unpair)
    // immediately reject the rotated-out token with 401 while proxied /v0/*
    // data-plane requests remain accepted during the bounded grace window.
    const oldStatusDuringGrace = await requestRaw({
      tls: false,
      port: h2.port,
      path: "/companion/v1/status",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(oldStatusDuringGrace.status).toBe(401);

    const oldMeDuringGrace = await requestRaw({
      tls: false,
      port: h2.port,
      path: "/v0/me",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(oldMeDuringGrace.status).toBe(200);

    const oldRotateDuringGrace = await requestRaw({
      tls: false,
      port: h2.port,
      method: "POST",
      path: "/companion/v1/token/rotate",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(oldRotateDuringGrace.status).toBe(401);

    const oldUnpairDuringGrace = await requestRaw({
      tls: false,
      port: h2.port,
      method: "POST",
      path: "/companion/v1/unpair",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(oldUnpairDuringGrace.status).toBe(401);

    // After the grace TTL expires, even proxied /v0/* requests reject the old token with 401.
    clock += TOKEN_ROTATION_GRACE_MS;
    const oldMeAfterGrace = await requestRaw({
      tls: false,
      port: h2.port,
      path: "/v0/me",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(oldMeAfterGrace.status).toBe(401);

    // Unpair revokes the device cleanly.
    const unpair = await requestRaw({
      tls: false,
      port: h2.port,
      method: "POST",
      path: "/companion/v1/unpair",
      headers: { authorization: `Bearer ${newToken}` },
    });
    expect(unpair.status).toBe(200);
    expect(JSON.parse(unpair.body)).toEqual({ unpaired: true });

    const afterUnpair = await requestRaw({
      tls: false,
      port: h2.port,
      path: "/companion/v1/status",
      headers: { authorization: `Bearer ${newToken}` },
    });
    expect(afterUnpair.status).toBe(401);
  });

  it("proxies /v0/* with cookie injection, strips Set-Cookie, and captures POST /v0/session cookie refresh", async () => {
    const seenCookies: string[] = [];
    const h = await createHarness({
      tls: false,
      teamhubHandler: (req, res) => {
        seenCookies.push(req.headers.cookie ?? "");
        expect(req.headers.authorization).toBeUndefined();
        if (req.method === "POST" && req.url === "/v0/session") {
          res.writeHead(200, {
            "content-type": "application/json",
            "set-cookie":
              "teamhub_session=rotated_session_42; Path=/; HttpOnly; SameSite=Lax",
          });
          res.end(JSON.stringify({ renewed: true }));
          return;
        }
        res.writeHead(200, {
          "content-type": "application/json",
          "set-cookie": "teamhub_session=should_not_leak; Path=/; HttpOnly",
        });
        res.end(JSON.stringify({ ok: true }));
      },
    });
    const paired = await pairOne(h);

    // Client-supplied Cookie is stripped and replaced with the device's session cookie.
    const first = await requestRaw({
      tls: false,
      port: h.port,
      path: "/v0/me",
      headers: {
        authorization: `Bearer ${paired.token}`,
        cookie: "teamhub_session=spoofed",
      },
    });
    expect(first.status).toBe(200);
    expect(first.headers["set-cookie"]).toBeUndefined();
    expect(seenCookies[0]).toBe("teamhub_session=initial_session_cookie");

    // POST /v0/session refreshes stored cookie while stripping Set-Cookie from mobile response.
    const renew = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/v0/session",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(renew.status).toBe(200);
    expect(renew.headers["set-cookie"]).toBeUndefined();

    // Subsequent call sends the refreshed session cookie to TeamHub.
    const second = await requestRaw({
      tls: false,
      port: h.port,
      path: "/v0/me",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(second.status).toBe(200);
    expect(seenCookies[2]).toBe("teamhub_session=rotated_session_42");
  });

  it("streams /v0/events SSE without buffering and aborts immediately when the device is revoked", async () => {
    let upstreamClosed = false;
    let resolveUpstreamClosed!: () => void;
    const upstreamClosedPromise = new Promise<void>((resolve) => {
      resolveUpstreamClosed = resolve;
    });

    const h = await createHarness({
      tls: false,
      teamhubHandler: (req, res) => {
        if (req.url === "/v0/events") {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          res.flushHeaders();
          res.write("event: ping\ndata: hello\n\n");
          req.on("close", () => {
            upstreamClosed = true;
            resolveUpstreamClosed();
          });
          return;
        }
        res.writeHead(404);
        res.end();
      },
    });
    const paired = await pairOne(h);

    const sseDone = new Promise<{
      closed: boolean;
      received: string;
      header: string | string[] | undefined;
    }>((resolve) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: h.port,
          path: "/v0/events",
          headers: { authorization: `Bearer ${paired.token}` },
        },
        (res) => {
          let received = "";
          res.on("data", (chunk: Buffer) => {
            received += chunk.toString("utf8");
            if (received.includes("data: hello")) {
              // Live SSE connection should be tracked for this device.
              expect(
                h.gateway.activeConnectionsForDevice(paired.device_id).sse,
              ).toBe(1);
              // Revoking the device must tear down the SSE stream immediately.
              h.pairing.revokeDevice(paired.device_id);
            }
          });
          res.on("close", () =>
            resolve({
              closed: true,
              received,
              header: res.headers["x-accel-buffering"],
            }),
          );
          res.on("error", () =>
            resolve({
              closed: true,
              received,
              header: res.headers["x-accel-buffering"],
            }),
          );
        },
      );
      req.on("error", () => {
        // Socket destroy on revocation triggers ECONNRESET/aborted on client.
      });
      req.end();
    });

    const result = await sseDone;
    await upstreamClosedPromise;
    expect(result.closed).toBe(true);
    expect(result.received).toContain("data: hello");
    expect(result.header).toBe("no");
    expect(upstreamClosed).toBe(true);
    expect(h.gateway.activeConnectionsForDevice(paired.device_id).total).toBe(
      0,
    );
  });

  it("proxies WebSocket /document-collaboration/* upgrades and tears down sockets on revocation", async () => {
    let upstreamSocketClosed = false;
    let resolveUpstreamClosed!: () => void;
    const upstreamClosed = new Promise<void>((resolve) => {
      resolveUpstreamClosed = resolve;
    });

    const h = await createHarness({
      tls: false,
      docUpgrade: (req, socket) => {
        // Companion bearer token must not leak upstream.
        expect(req.headers.authorization).toBeUndefined();
        expect(req.url).toBe("/document-collaboration/doc_1?token=abc");
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
        );
        socket.on("data", (chunk: Buffer) => {
          socket.write(Buffer.from(`echo:${chunk.toString("utf8")}`));
        });
        // Node http.Server sockets have allowHalfOpen=true; finish closing on FIN.
        socket.on("end", () => socket.end());
        socket.on("close", () => {
          upstreamSocketClosed = true;
          resolveUpstreamClosed();
        });
      },
    });
    const paired = await pairOne(h);

    // Unauthenticated upgrade is rejected with 401.
    const unauthStatus = await new Promise<number>((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: h.port,
        path: "/document-collaboration/doc_1",
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      req.on("response", (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
    expect(unauthStatus).toBe(401);

    // Authenticated upgrade relays frames and tears down immediately upon device revocation.
    const echoed = await new Promise<string>((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: h.port,
        path: "/document-collaboration/doc_1?token=abc",
        agent: false,
        headers: {
          authorization: `Bearer ${paired.token}`,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      req.on("upgrade", (_res, socket) => {
        expect(h.gateway.activeConnectionsForDevice(paired.device_id).ws).toBe(
          1,
        );
        let received = "";
        socket.on("data", (chunk: Buffer) => {
          received += chunk.toString("utf8");
          if (received === "echo:ping-doc") {
            h.pairing.revokeDevice(paired.device_id);
          }
        });
        socket.once("close", () => resolve(received));
        socket.write("ping-doc");
      });
      req.on("error", reject);
      req.end();
    });

    await upstreamClosed;
    expect(echoed).toBe("echo:ping-doc");
    expect(upstreamSocketClosed).toBe(true);
    expect(h.gateway.activeConnectionsForDevice(paired.device_id).total).toBe(
      0,
    );
  });

  it("blocks encoded delimiter/case bypasses on forbidden /v0/* paths and safely proxies percent-encoded UTF-8 paths", async () => {
    const upstreamHits: string[] = [];
    const h = await createHarness({
      tls: false,
      teamhubHandler: (req, res) => {
        upstreamHits.push(`${req.method ?? "GET"} ${req.url ?? ""}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, received_url: req.url }));
      },
      docUpgrade: (req, socket) => {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
        );
        socket.end(req.url ?? "");
      },
    });
    const paired = await pairOne(h);

    // Encoded query/fragment delimiters must be rejected with 400 and never reach upstream.
    for (const bypassPath of [
      "/v0/local/identity%3f",
      "/v0/local/session%3f",
      "/v0/auth/login%3f",
      "/v0/auth/logout%3f",
      "/v0/account/password%3f",
      "/v0/tenants/t1/local-computer-enrollments%3f",
      "/v0/local/identity%23foo",
      "/v0/rooms/room_1%0d%0a",
    ]) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        method: "POST",
        path: bypassPath,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.status, `path ${bypassPath} must be rejected`).toBe(400);
    }

    // Upper/mixed-case forbidden paths must return 403 and never reach upstream.
    for (const casedPath of [
      "/v0/LOCAL/IDENTITY",
      "/v0/LOCAL/SESSION",
      "/v0/Auth/Login",
      "/v0/Tenants/t1/LOCAL-COMPUTER-ENROLLMENTS",
    ]) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        method: "POST",
        path: casedPath,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.status, `path ${casedPath} must return 403`).toBe(403);
    }
    expect(upstreamHits).toEqual([]);

    // Even an embedded space is forbidden inside a path segment.
    const spaced = await requestRaw({
      tls: false,
      port: h.port,
      path: "/v0/rooms/my%20room?limit=10",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(spaced.status).toBe(404);
    expect(upstreamHits).toEqual([]);

    const emoji = await requestRaw({
      tls: false,
      port: h.port,
      method: "PUT",
      path: "/v0/document-comments/c1/reactions/%F0%9F%91%8D",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(emoji.status).toBe(200);
    expect(JSON.parse(emoji.body)).toEqual({
      ok: true,
      received_url: "/v0/document-comments/c1/reactions/%F0%9F%91%8D",
    });

    // Valid encoded UTF-8 and query spaces survive a WebSocket upgrade.
    const wsReceived = await new Promise<string>((resolve, reject) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port: h.port,
        path: "/document-collaboration/doc%E2%9C%93?q=a%20b",
        agent: false,
        headers: {
          authorization: `Bearer ${paired.token}`,
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
          "sec-websocket-version": "13",
        },
      });
      req.on("upgrade", (_res, socket, head) => {
        let out = head.toString("utf8");
        socket.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
        });
        socket.once("end", () => resolve(out));
        socket.once("close", () => resolve(out));
      });
      req.on("error", reject);
      req.end();
    });
    expect(wsReceived).toBe("/document-collaboration/doc%E2%9C%93?q=a%20b");
  });

  it("sweeps expired pairing rate-limit buckets", async () => {
    const h = await createHarness({
      tls: false,
      pairRateLimitMax: 2,
      pairRateLimitWindowMs: 25,
    });
    h.pairing.openPairingWindow();

    await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/companion/v1/pair",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pin: "000001",
        device_name: "A",
        platform: "ios",
      }),
    });
    expect(h.gateway.pairRateBucketCount()).toBe(1);

    await new Promise((resolve) => setTimeout(resolve, 40));

    // After window expiry, a new request succeeds cleanly without stale accumulation.
    const fresh = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/companion/v1/pair",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        pin: "000001",
        device_name: "A",
        platform: "ios",
      }),
    });
    expect(fresh.status).toBe(401);
    expect(h.gateway.pairRateBucketCount()).toBe(1);
  });

  it("serves authenticated /companion/v1/health, /devices, and remote peer device revocation", async () => {
    let peerStreamClosed = false;
    let resolvePeerClosed!: () => void;
    const peerClosedPromise = new Promise<void>((resolve) => {
      resolvePeerClosed = resolve;
    });

    const h = await createHarness({
      tls: true,
      teamhubHandler: (req, res) => {
        if (
          req.url ===
          "/v0/tenants/tenant_1/local-computers/comp_1/system-telemetry/stream"
        ) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          res.flushHeaders();
          res.write('event: telemetry\ndata: {"online":true}\n\n');
          req.on("close", () => {
            peerStreamClosed = true;
            resolvePeerClosed();
          });
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      },
    });

    const phoneA = await pairOne(h);
    const phoneB = await pairOne(h);

    // Unauthenticated probes rejected with 401.
    for (const p of ["/companion/v1/health", "/companion/v1/devices"]) {
      const res = await requestRaw({ tls: true, port: h.port, path: p });
      expect(res.status, p).toBe(401);
    }

    // Wrong method rejected with 405.
    const healthPost = await requestRaw({
      tls: true,
      port: h.port,
      method: "POST",
      path: "/companion/v1/health",
      headers: { authorization: `Bearer ${phoneA.token}` },
    });
    expect(healthPost.status).toBe(405);

    // Authenticated health returns host telemetry and uptime over TLS 1.3.
    const health = await requestRaw({
      tls: true,
      port: h.port,
      path: "/companion/v1/health",
      headers: { authorization: `Bearer ${phoneA.token}` },
    });
    expect(health.status).toBe(200);
    expect(health.tlsProtocol).toBe("TLSv1.3");
    const healthBody = JSON.parse(health.body) as {
      ok: boolean;
      host_id: string;
      device_id: string;
      host_telemetry: { cpu_count: number; memory_total_bytes: number };
    };
    expect(healthBody.ok).toBe(true);
    expect(healthBody.host_id).toBe(h.hostId);
    expect(healthBody.device_id).toBe(phoneA.device_id);
    expect(healthBody.host_telemetry.cpu_count).toBeGreaterThan(0);
    expect(healthBody.host_telemetry.memory_total_bytes).toBeGreaterThan(0);

    // Device list omits sensitive token_hash & session_cookie and flags is_current accurately.
    const devRes = await requestRaw({
      tls: true,
      port: h.port,
      path: "/companion/v1/devices",
      headers: { authorization: `Bearer ${phoneA.token}` },
    });
    expect(devRes.status).toBe(200);
    expect(devRes.body).not.toContain("token_hash");
    expect(devRes.body).not.toContain("session_cookie");
    const devBody = JSON.parse(devRes.body) as {
      current_device_id: string;
      devices: { device_id: string; is_current: boolean }[];
    };
    expect(devBody.current_device_id).toBe(phoneA.device_id);
    expect(devBody.devices).toHaveLength(2);
    expect(
      devBody.devices.find((d) => d.device_id === phoneA.device_id)?.is_current,
    ).toBe(true);
    expect(
      devBody.devices.find((d) => d.device_id === phoneB.device_id)?.is_current,
    ).toBe(false);

    // Open a live system-telemetry SSE stream as phoneB, then have phoneA revoke phoneB remotely.
    const sseClosed = new Promise<string>((resolve) => {
      const req = https.request(
        {
          hostname: "127.0.0.1",
          port: h.port,
          path: "/v0/tenants/tenant_1/local-computers/comp_1/system-telemetry/stream",
          rejectUnauthorized: false,
          headers: { authorization: `Bearer ${phoneB.token}` },
        },
        (res) => {
          let received = "";
          res.on("data", (chunk: Buffer) => {
            received += chunk.toString("utf8");
            if (received.includes('"online":true')) {
              void requestRaw({
                tls: true,
                port: h.port,
                method: "POST",
                path: `/companion/v1/devices/${phoneB.device_id}/revoke`,
                headers: { authorization: `Bearer ${phoneA.token}` },
              });
            }
          });
          res.on("close", () => resolve(received));
          res.on("error", () => resolve(received));
        },
      );
      req.on("error", () => {});
      req.end();
    });

    const received = await sseClosed;
    await peerClosedPromise;
    expect(received).toContain('"online":true');
    expect(peerStreamClosed).toBe(true);

    // Revoked phoneB is rejected (401); phoneA stays valid (200); unknown revoke returns 404.
    const phoneBAfter = await requestRaw({
      tls: true,
      port: h.port,
      path: "/companion/v1/health",
      headers: { authorization: `Bearer ${phoneB.token}` },
    });
    expect(phoneBAfter.status).toBe(401);

    const phoneAAfter = await requestRaw({
      tls: true,
      port: h.port,
      path: "/companion/v1/health",
      headers: { authorization: `Bearer ${phoneA.token}` },
    });
    expect(phoneAAfter.status).toBe(200);

    const unknownRevoke = await requestRaw({
      tls: true,
      port: h.port,
      method: "POST",
      path: "/companion/v1/devices/dev_missing/revoke",
      headers: { authorization: `Bearer ${phoneA.token}` },
    });
    expect(unknownRevoke.status).toBe(404);
  });

  it("serves confined read-only /companion/v1/workspaces endpoints over TLS 1.3 and blocks escapes", async () => {
    const repo = path.join(tempDirectory(), "gw-ws");
    const outside = path.join(tempDirectory(), "gw-outside");
    mkdirSync(path.join(repo, "src"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(path.join(repo, "src", "app.ts"), "export const v = 1;\n");
    writeFileSync(path.join(repo, ".env"), "SECRET=super_secret_token\n");
    writeFileSync(path.join(outside, "leak.txt"), "OUTSIDE_SECRET\n");
    symlinkSync(path.join(outside, "leak.txt"), path.join(repo, "escape.txt"));

    const git = (args: readonly string[]): void => {
      execFileSync("git", [...args], {
        cwd: repo,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "GW Test",
          GIT_AUTHOR_EMAIL: "gw@linger.dev",
          GIT_COMMITTER_NAME: "GW Test",
          GIT_COMMITTER_EMAIL: "gw@linger.dev",
        },
        stdio: "ignore",
      });
    };
    git(["init", "-b", "main"]);
    git(["add", "src/app.ts"]);
    git(["commit", "-m", "chore: seed workspace"]);
    writeFileSync(path.join(repo, "src", "app.ts"), "export const v = 2;\n");

    const h = await createHarness({
      tls: true,
      workspaceRoots: [{ path: repo, name: "Gateway Repo" }],
    });
    const paired = await pairOne(h);

    // Unauthenticated workspace access rejected with 401.
    const unauth = await requestRaw({
      tls: true,
      port: h.port,
      path: "/companion/v1/workspaces",
    });
    expect(unauth.status).toBe(401);

    // Non-GET rejected with 405.
    const postWs = await requestRaw({
      tls: true,
      port: h.port,
      method: "POST",
      path: "/companion/v1/workspaces",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(postWs.status).toBe(405);

    // List workspaces returns configured repo with git metadata.
    const listRes = await requestRaw({
      tls: true,
      port: h.port,
      path: "/companion/v1/workspaces",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(listRes.status).toBe(200);
    const { workspaces } = JSON.parse(listRes.body) as {
      workspaces: {
        id: string;
        name: string;
        branch: string;
        dirty_count: number;
      }[];
    };
    expect(workspaces).toHaveLength(1);
    const wsId = workspaces[0]!.id;
    expect(workspaces[0]!.name).toBe("Gateway Repo");
    expect(workspaces[0]!.branch).toBe("main");
    expect(workspaces[0]!.dirty_count).toBeGreaterThanOrEqual(1);

    // Read tree & file cleanly.
    const treeRes = await requestRaw({
      tls: true,
      port: h.port,
      path: `/companion/v1/workspaces/${wsId}/tree?path=src`,
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(treeRes.status).toBe(200);
    expect(treeRes.body).toContain("app.ts");

    const fileRes = await requestRaw({
      tls: true,
      port: h.port,
      path: `/companion/v1/workspaces/${wsId}/file?path=src/app.ts`,
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(fileRes.status).toBe(200);
    expect(JSON.parse(fileRes.body)).toMatchObject({
      path: "src/app.ts",
      language: "typescript",
      is_binary: false,
      content: "export const v = 2;\n",
    });

    // Git inspection returns diff without leaking .env.
    const gitRes = await requestRaw({
      tls: true,
      port: h.port,
      path: `/companion/v1/workspaces/${wsId}/git`,
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(gitRes.status).toBe(200);
    const gitBody = JSON.parse(gitRes.body) as {
      diff: string;
      commits: { subject: string }[];
    };
    expect(gitBody.diff).toContain("export const v = 2;");
    expect(gitBody.diff).not.toContain("super_secret_token");
    expect(gitBody.commits[0]?.subject).toBe("chore: seed workspace");

    // Negative security probes: traversal, symlink escape, .env, .git/config.
    const traversal = await requestRaw({
      tls: true,
      port: h.port,
      path: `/companion/v1/workspaces/${wsId}/file?path=../gw-outside/leak.txt`,
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(traversal.status).toBe(400);

    const symlinkEscape = await requestRaw({
      tls: true,
      port: h.port,
      path: `/companion/v1/workspaces/${wsId}/file?path=escape.txt`,
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(symlinkEscape.status).toBe(403);
    expect(JSON.parse(symlinkEscape.body)).toMatchObject({
      error: { code: "PATH_OUTSIDE_WORKSPACE" },
    });

    const envBlocked = await requestRaw({
      tls: true,
      port: h.port,
      path: `/companion/v1/workspaces/${wsId}/file?path=.env`,
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(envBlocked.status).toBe(403);
    expect(JSON.parse(envBlocked.body)).toMatchObject({
      error: { code: "SENSITIVE_FILE_BLOCKED" },
    });

    const gitInternal = await requestRaw({
      tls: true,
      port: h.port,
      path: `/companion/v1/workspaces/${wsId}/file?path=.git/config`,
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(gitInternal.status).toBe(403);
    expect(JSON.parse(gitInternal.body)).toMatchObject({
      error: { code: "FORBIDDEN_PATH" },
    });
  });

  it("caps concurrent SSE streams per device/total and times out hung upstream headers (P1-2)", async () => {
    let hungUpstreamClosed = false;
    const h = await createHarness({
      tls: true,
      maxSsePerDevice: 2,
      maxSseTotal: 3,
      upstreamHeaderTimeoutMs: 120,
      teamhubHandler: (req, res) => {
        if (req.url === "/v0/rooms/hang_room") {
          req.on("close", () => {
            hungUpstreamClosed = true;
          });
          // Intentionally never write response headers.
          return;
        }
        if (
          req.url ===
          "/v0/tenants/tenant_1/local-computers/comp_1/system-telemetry/stream"
        ) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          res.flushHeaders();
          res.write('event: telemetry\ndata: {"online":true}\n\n');
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      },
    });

    const devA = await pairOne(h);
    const devB = await pairOne(h);

    const openSse = (token: string): Promise<http.ClientRequest> =>
      new Promise((resolve, reject) => {
        const req = https.request(
          {
            hostname: "127.0.0.1",
            port: h.port,
            path: "/v0/tenants/tenant_1/local-computers/comp_1/system-telemetry/stream",
            headers: {
              authorization: `Bearer ${token}`,
              accept: "text/event-stream",
            },
            rejectUnauthorized: false,
            agent: false,
          },
          (res) => {
            if (res.statusCode !== 200) {
              reject(new Error(`unexpected SSE status ${res.statusCode}`));
              return;
            }
            res.once("data", () => resolve(req));
          },
        );
        req.on("error", () => {
          // Ignore client-side destroy errors during teardown.
        });
        req.end();
      });

    // Open 2 concurrent SSE streams for devA (hits maxSsePerDevice=2).
    const sA1 = await openSse(devA.token);
    const sA2 = await openSse(devA.token);

    // 3rd SSE stream for devA rejected with 429 RATE_LIMITED.
    const overDeviceCap = await requestRaw({
      tls: true,
      port: h.port,
      path: "/v0/tenants/tenant_1/local-computers/comp_1/system-telemetry/stream",
      headers: {
        authorization: `Bearer ${devA.token}`,
        accept: "text/event-stream",
      },
    });
    expect(overDeviceCap.status).toBe(429);
    expect(JSON.parse(overDeviceCap.body)).toMatchObject({
      error: { code: "RATE_LIMITED" },
    });

    // 1 stream for devB succeeds (total SSE = 3 == maxSseTotal), 2nd for devB hits global cap 429.
    const sB1 = await openSse(devB.token);
    const overTotalCap = await requestRaw({
      tls: true,
      port: h.port,
      path: "/v0/tenants/tenant_1/local-computers/comp_1/system-telemetry/stream",
      headers: {
        authorization: `Bearer ${devB.token}`,
        accept: "text/event-stream",
      },
    });
    expect(overTotalCap.status).toBe(429);

    sA1.destroy();
    sA2.destroy();
    sB1.destroy();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(h.gateway.activeConnectionsForDevice(devA.device_id).sse).toBe(0);
    expect(h.gateway.activeConnectionsForDevice(devB.device_id).sse).toBe(0);

    // Hung upstream headers time out cleanly with 504 UPSTREAM_TIMEOUT and tear down upstream socket.
    const timedOut = await requestRaw({
      tls: true,
      port: h.port,
      path: "/v0/rooms/hang_room",
      headers: { authorization: `Bearer ${devA.token}` },
    });
    expect(timedOut.status).toBe(504);
    expect(JSON.parse(timedOut.body)).toMatchObject({
      error: { code: "UPSTREAM_TIMEOUT" },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(hungUpstreamClosed).toBe(true);
  });

  it("blocks conflicted .env combined diffs and herdr credential/OS directories over HTTPS workspace endpoints", async () => {
    const scratch = tempDirectory();
    const conflictRepo = path.join(scratch, "conflict-repo");
    const sshDir = path.join(scratch, ".ssh");
    const kubeDir = path.join(scratch, ".kube");
    const awsDir = path.join(scratch, ".aws");
    const gcloudDir = path.join(scratch, ".config", "gcloud");
    mkdirSync(conflictRepo, { recursive: true });
    mkdirSync(sshDir, { recursive: true });
    mkdirSync(kubeDir, { recursive: true });
    mkdirSync(awsDir, { recursive: true });
    mkdirSync(gcloudDir, { recursive: true });
    writeFileSync(
      path.join(sshDir, "prod_deploy"),
      "-----BEGIN OPENSSH PRIVATE KEY-----\nDEMO_SSH_SECRET\n",
    );
    writeFileSync(
      path.join(kubeDir, "config"),
      "clusters:\n- name: prod\n  token: DEMO_KUBE_SECRET\n",
    );

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Gateway Test",
      GIT_AUTHOR_EMAIL: "gw@linger.dev",
      GIT_COMMITTER_NAME: "Gateway Test",
      GIT_COMMITTER_EMAIL: "gw@linger.dev",
    };
    const git = (args: readonly string[]): void => {
      execFileSync("git", [...args], {
        cwd: conflictRepo,
        env: gitEnv,
        stdio: "ignore",
      });
    };
    git(["init", "-b", "main"]);
    writeFileSync(path.join(conflictRepo, ".env"), "STRIPE_KEY=BASE_VAL\n");
    writeFileSync(path.join(conflictRepo, "a_ok.ts"), "export const ok = 1;\n");
    git(["add", "-f", ".env", "a_ok.ts"]);
    git(["commit", "-m", "chore: base"]);
    git(["checkout", "-b", "feat"]);
    writeFileSync(
      path.join(conflictRepo, ".env"),
      "STRIPE_KEY=FEAT_LIVE_SECRET_999\n",
    );
    git(["add", "-f", ".env"]);
    git(["commit", "-m", "chore: feat"]);
    git(["checkout", "main"]);
    writeFileSync(
      path.join(conflictRepo, ".env"),
      "STRIPE_KEY=MAIN_LIVE_SECRET_777\n",
    );
    git(["add", "-f", ".env"]);
    git(["commit", "-m", "chore: main"]);
    try {
      git(["merge", "feat"]);
    } catch {
      // Expected merge conflict on .env.
    }
    writeFileSync(path.join(conflictRepo, "a_ok.ts"), "export const ok = 2;\n");

    const herdrServer = http.createServer((req, res) => {
      if (req.url?.startsWith("/herdr-core/terminals")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            terminals: [
              { address: "t1", machine: "local", cwd: sshDir },
              { address: "t2", machine: "local", cwd: kubeDir },
              { address: "t3", machine: "local", cwd: awsDir },
              { address: "t4", machine: "local", cwd: gcloudDir },
              { address: "t5", machine: "local", cwd: "/etc/ssl" },
              { address: "t6", machine: "local", cwd: conflictRepo },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) =>
      herdrServer.listen(0, "127.0.0.1", resolve),
    );
    const herdrPort = (herdrServer.address() as { port: number }).port;
    cleanups.push(
      () => new Promise<void>((resolve) => herdrServer.close(() => resolve())),
    );

    const stubBridge = {
      running: () => true,
      port: () => herdrPort,
      token: () => "herdr-test-token",
    } as unknown as HerdrCoreLocalBridge;

    const h = await createHarness({
      tls: true,
      getHerdrCoreBridge: () => stubBridge,
    });
    const paired = await pairOne(h);

    const listRes = await requestRaw({
      tls: true,
      port: h.port,
      path: "/companion/v1/workspaces",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(listRes.status).toBe(200);
    const listed = (
      JSON.parse(listRes.body) as {
        workspaces: { id: string; name: string }[];
      }
    ).workspaces;
    expect(listed.map((w) => w.name)).toEqual(["conflict-repo"]);

    const wsId = listed[0]!.id;
    const gitRes = await requestRaw({
      tls: true,
      port: h.port,
      path: `/companion/v1/workspaces/${wsId}/git`,
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(gitRes.status).toBe(200);
    const gitBody = JSON.parse(gitRes.body) as { diff: string };
    expect(gitBody.diff).toContain("export const ok = 2;");
    expect(gitBody.diff).not.toContain("MAIN_LIVE_SECRET_777");
    expect(gitBody.diff).not.toContain("FEAT_LIVE_SECRET_999");
    expect(gitBody.diff).not.toContain("BASE_VAL");
  });

  it("attests only the authenticated phone and its dedicated session", async () => {
    let seen: http.IncomingHttpHeaders = {};
    const h = await createHarness({
      tls: false,
      teamhubHandler: (req, res) => {
        seen = req.headers;
        res.end();
      },
    });
    const paired = await pairOne(h);
    const home = tempDirectory();
    const location = tempDirectory();
    const root = path.join(location, "instances", "desktop");
    const key = Buffer.alloc(32, 42);
    mkdirSync(path.join(home, "desktop"), { recursive: true });
    mkdirSync(root, { recursive: true });
    writeFileSync(
      path.join(home, "desktop", "local-server.json"),
      JSON.stringify({ home: location }),
      { mode: 0o600 },
    );
    writeFileSync(
      path.join(root, "local-identity.key"),
      key.toString("base64"),
      { mode: 0o600 },
    );
    writeFileSync(
      path.join(root, "instance.json"),
      JSON.stringify({
        source: { ports: { teamhub: Number(new URL(h.teamhubUrl).port) } },
      }),
      { mode: 0o600 },
    );
    vi.mocked(lingerHome).mockReturnValueOnce(home);
    const request = () =>
      requestRaw({
        tls: false,
        port: h.port,
        method: "PUT",
        path: "/v0/me/phone/push-preferences",
        headers: {
          authorization: `Bearer ${paired.token}`,
          "x-linger-companion-device-id": "untrusted",
          "x-linger-companion-signature": "untrusted",
        },
      });
    expect((await request()).status).toBe(200);
    expect(seen["x-linger-companion-device-id"]).toBe(paired.device_id);
    expect(seen["x-linger-companion-device-name"]).toBe("Test%20Phone");
    const timestamp = String(seen["x-linger-companion-timestamp"]);
    expect(timestamp).toMatch(/^\d+$/u);
    expect(seen["x-linger-companion-signature"]).toBe(
      createHmac("sha256", key)
        .update(
          `linger-companion-v1\n${timestamp}\nPUT\n/v0/me/phone/push-preferences\ninitial_session_cookie\n${paired.device_id}\nTest%20Phone\nios`,
        )
        .digest("hex"),
    );

    vi.spyOn(h.pairing, "getDeviceSession").mockReturnValue({
      session_mode: "delegated",
      session_cookie: "browser",
      updated_at: new Date().toISOString(),
    });
    expect((await request()).status).toBe(200);
    expect(seen["x-linger-companion-device-id"]).toBeUndefined();
    expect(seen["x-linger-companion-signature"]).toBeUndefined();
  });

  it("enforces strict /v0/* method+path allowlist and strips hop-by-hop and proxy-spoofing headers", async () => {
    const upstreamHits: string[] = [];
    let lastUpstreamHeaders: http.IncomingHttpHeaders = {};
    const h = await createHarness({
      tls: false,
      teamhubHandler: (req, res) => {
        upstreamHits.push(`${req.method ?? "GET"} ${req.url ?? ""}`);
        lastUpstreamHeaders = { ...req.headers };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      },
    });
    const paired = await pairOne(h);

    // Direct allowlist checks reject traversal and encoded slashes.
    expect(isAllowedV0Route("GET", "/v0/rooms/../me")).toBe(false);
    expect(isAllowedV0Route("GET", "/v0/rooms/a%2fb")).toBe(false);
    expect(isAllowedV0Route("GET", "/v0/rooms/a%5cb")).toBe(false);
    expect(isAllowedV0Route("GET", "/v0/me")).toBe(true);
    expect(isAllowedV0Route("DELETE", "/v0/me")).toBe(false);

    // High-risk control-plane endpoints must all be blocked with 403 and never reach TeamHub.
    const blockedRequests: readonly (readonly [string, string])[] = [
      ["PUT", "/v0/local/airgap"],
      ["PUT", "/v0/local/runtime-modules"],
      ["GET", "/v0/local/network-activity"],
      ["PUT", "/v0/account/email"],
      ["POST", "/v0/account/email"],
      ["GET", "/v0/me/phone-pairings"],
      ["POST", "/v0/me/phone-pairings"],
      ["POST", "/v0/me/phones/phone_1/approve"],
      ["GET", "/v0/mobile/relays"],
      ["POST", "/v0/mobile/relays"],
      ["DELETE", "/v0/mobile/relays/relay_1"],
      ["GET", "/v0/tenants/t1/mcp-servers"],
      ["POST", "/v0/tenants/t1/mcp-servers"],
      ["POST", "/v0/agents/ag_1/mcp-servers"],
      ["GET", "/v0/tenants/t1/external-channels"],
      ["PUT", "/v0/channels/wechat/config"],
      ["POST", "/v0/channels/wechat/pairing-code"],
      ["DELETE", "/v0/channels/pairings/pair_1"],
      ["GET", "/v0/tenants/t1/another-me/channels/wechat"],
      ["POST", "/v0/agents/ag_1/external-channels/bindings"],
      ["DELETE", "/v0/me"],
    ];

    for (const [method, blockedPath] of blockedRequests) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        method,
        path: blockedPath,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.status, `${method} ${blockedPath} must return 403`).toBe(403);
    }
    expect(upstreamHits).toEqual([]);

    // Allowlisted route strips Connection-nominated hop-by-hop headers, x-real-ip,
    // x-forwarded-*, forwarded, and x-linger-* headers before proxying upstream.
    const allowedRes = await requestRaw({
      tls: false,
      port: h.port,
      method: "GET",
      path: "/v0/me",
      headers: {
        authorization: `Bearer ${paired.token}`,
        connection: "x-hop-secret, x-second-hop",
        "x-hop-secret": "should-be-stripped",
        "x-second-hop": "also-stripped",
        "x-real-ip": "203.0.113.9",
        "x-forwarded-for": "203.0.113.9",
        "x-forwarded-host": "evil.example",
        "x-forwarded-proto": "https",
        "x-forwarded-port": "443",
        forwarded: "for=203.0.113.9;proto=https",
        "x-linger-phone-session": "true",
        "x-linger-privacy-decision": "pseudonymize_and_send",
        "x-request-id": "req-keep-me",
      },
    });
    expect(allowedRes.status).toBe(200);
    expect(upstreamHits).toEqual(["GET /v0/me"]);
    expect(lastUpstreamHeaders["x-hop-secret"]).toBeUndefined();
    expect(lastUpstreamHeaders["x-second-hop"]).toBeUndefined();
    expect(lastUpstreamHeaders["x-real-ip"]).toBeUndefined();
    expect(lastUpstreamHeaders["x-forwarded-for"]).toBe("127.0.0.1");
    expect(lastUpstreamHeaders["x-forwarded-host"]).toBeUndefined();
    expect(lastUpstreamHeaders["x-forwarded-proto"]).toBeUndefined();
    expect(lastUpstreamHeaders["x-forwarded-port"]).toBeUndefined();
    expect(lastUpstreamHeaders.forwarded).toBeUndefined();
    expect(lastUpstreamHeaders["x-linger-phone-session"]).toBeUndefined();
    expect(lastUpstreamHeaders["x-linger-privacy-decision"]).toBeUndefined();
    expect(lastUpstreamHeaders["x-request-id"]).toBe("req-keep-me");

    // Direct unit check on buildUpstreamHeaders for hop-by-hop headers.
    const built = buildUpstreamHeaders(
      {
        headers: {
          connection: "keep-alive, X-Custom-Hop",
          "keep-alive": "timeout=5",
          "x-custom-hop": "drop",
          "proxy-authorization": "Basic abc",
          "x-forwarded-prefix": "/admin",
          "x-linger-internal": "1",
          accept: "application/json",
        },
      } as unknown as http.IncomingMessage,
      "127.0.0.1:8080",
      { cookie: "teamhub_session=tok" },
    );
    expect(built.connection).toBeUndefined();
    expect(built["keep-alive"]).toBeUndefined();
    expect(built["x-custom-hop"]).toBeUndefined();
    expect(built["proxy-authorization"]).toBeUndefined();
    expect(built["x-forwarded-prefix"]).toBeUndefined();
    expect(built["x-linger-internal"]).toBeUndefined();
    expect(built.accept).toBe("application/json");
    expect(built.cookie).toBe("teamhub_session=tok");
  });

  it("allows legitimate mobile companion routes (local-models actions, local-speech, proactive rules, compute/workspace APIs) while rejecting invalid methods, traversal, and forbidden control-plane routes", async () => {
    const upstreamHits: string[] = [];
    const h = await createHarness({
      tls: false,
      teamhubHandler: (req, res) => {
        upstreamHits.push(`${req.method ?? "GET"} ${req.url ?? ""}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      },
    });
    const paired = await pairOne(h);

    // Positive allow checks for restored mobile companion routes.
    const allowedRequests: readonly (readonly [string, string])[] = [
      ["POST", "/v0/tenants/ten_1/local-computers/comp_1/local-models"],
      [
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/local-models/llama3.3-8b:Q4_K_M/actions",
      ],
      ["GET", "/v0/tenants/ten_1/local-computers/comp_1/local-speech"],
      ["POST", "/v0/tenants/ten_1/local-computers/comp_1/local-speech"],
      ["POST", "/v0/tenants/ten_1/local-computers/comp_1/local-speech/actions"],
      ["POST", "/v0/tenants/ten_1/local-computers/comp_1/model-source"],
      ["POST", "/v0/tenants/ten_1/local-computers/comp_1/model-source/test"],
      ["POST", "/v0/tenants/ten_1/local-computers/comp_1/model-source/models"],
      ["GET", "/v0/tenants/ten_1/local-computers/comp_1/permissions"],
      ["POST", "/v0/tenants/ten_1/local-computers/comp_1/permissions"],
      ["GET", "/v0/tenants/ten_1/local-computers/comp_1/app-grants"],
      ["DELETE", "/v0/tenants/ten_1/local-computers/comp_1/app-grants/ag_1"],
      ["GET", "/v0/tenants/ten_1/local-computers/comp_1/browser-connection"],
      ["PUT", "/v0/tenants/ten_1/local-computers/comp_1/browser-connection"],
      ["DELETE", "/v0/tenants/ten_1/local-computers/comp_1/browser-connection"],
      [
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/browser-connection/pairing",
      ],
      [
        "DELETE",
        "/v0/tenants/ten_1/local-computers/comp_1/browser-connection/pairing",
      ],
      ["POST", "/v0/tenants/ten_1/local-computers/comp_1/skill-scans"],
      ["PATCH", "/v0/tenants/ten_1/me/proactive-rules/rule_1"],
      ["DELETE", "/v0/tenants/ten_1/me/proactive-rules/rule_1"],
      ["PUT", "/v0/tenants/ten_1/me/proactive-rules/rule_1/pin"],
      ["PUT", "/v0/tenants/ten_1/me/proactive-rules/rule_1/mandate"],
      ["POST", "/v0/tenants/ten_1/me/proactive-rules/rule_1/promotion"],
      ["PUT", "/v0/rooms/room_1/members/act_1"],
      ["DELETE", "/v0/rooms/room_1/members/act_1"],
      ["POST", "/v0/rooms/room_1/messages/msg_1/forward"],
      ["POST", "/v0/rooms/room_1/history-shares/create"],
      ["GET", "/v0/work-items/wi_1/timeline"],
      ["POST", "/v0/work-items/wi_1/archive"],
      ["GET", "/v0/tenants/ten_1/me/document-tree"],
      ["GET", "/v0/tenants/ten_1/personal-wiki/graph"],
      ["GET", "/v0/tenants/ten_1/voice-media-policy"],
      ["POST", "/v0/voice-captures/vc_1/questions"],
      ["PUT", "/v0/tenants/ten_1/agents/ag_1/skill-bindings/skill.git"],
      [
        "GET",
        "/v0/tenants/ten_1/skill-manifests/skill.git/versions/1.0.0/content",
      ],
      ["GET", "/v0/tenants/ten_1/sidebar-organization"],
      ["PUT", "/v0/tenants/ten_1/sidebar-organization"],
    ];

    for (const [method, allowedPath] of allowedRequests) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        method,
        path: allowedPath,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.status, `${method} ${allowedPath} must return 200`).toBe(200);
    }
    expect(upstreamHits).toHaveLength(allowedRequests.length);
    upstreamHits.length = 0;

    // Negative HTTP method, extra segment, and high-risk control-plane denials -> 403.
    const deniedRequests: readonly (readonly [string, string])[] = [
      [
        "GET",
        "/v0/tenants/ten_1/local-computers/comp_1/local-models/qwen3-4b/actions",
      ],
      [
        "DELETE",
        "/v0/tenants/ten_1/local-computers/comp_1/local-models/qwen3-4b/actions",
      ],
      [
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/local-models/qwen3-4b/actions/extra",
      ],
      ["DELETE", "/v0/tenants/ten_1/local-computers/comp_1/local-models"],
      ["DELETE", "/v0/tenants/ten_1/local-computers/comp_1/local-speech"],
      ["GET", "/v0/tenants/ten_1/local-computers/comp_1/local-speech/actions"],
      [
        "DELETE",
        "/v0/tenants/ten_1/local-computers/comp_1/local-speech/actions",
      ],
      ["DELETE", "/v0/tenants/ten_1/local-computers/comp_1"],
      ["GET", "/v0/tenants/ten_1/me/proactive-rules/rule_1/promotion"],
      ["PUT", "/v0/voice-provider-keys/soniox"],
      ["POST", "/v0/documents/doc_1/collaboration-credentials"],
      ["POST", "/v0/tenants/ten_1/webhooks"],
      ["PUT", "/v0/tenants/ten_1/connectors/google-direct"],
      ["GET", "/v0/tenants/ten_1/local-computers/comp_1/antigravity-accounts"],
      ["POST", "/v0/tenants/ten_1/agents/import-package"],
      ["POST", "/v0/tenants/ten_1/agents/ag_1/export-package"],
      [
        "PUT",
        "/v0/tenants/ten_1/local-computers/comp_1/privacy-router/glossary",
      ],
      ["DELETE", "/v0/tenants/ten_1/sidebar-organization"],
      [
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/local-models/foo..bar/actions",
      ],
    ];

    for (const [method, deniedPath] of deniedRequests) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        method,
        path: deniedPath,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.status, `${method} ${deniedPath} must return 403`).toBe(403);
    }

    // Traversal, encoded slash/dot, and control-character probes on restored routes -> 400.
    const malformedRequests: readonly (readonly [string, string])[] = [
      [
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/local-models/../actions",
      ],
      [
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/local-models/%2e%2e/actions",
      ],
      [
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/local-models/a%2fb/actions",
      ],
      [
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/local-models/a%5cb/actions",
      ],
      ["GET", "/v0/tenants/ten_1/local-computers/comp_1/local-speech%00"],
      [
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/local-speech/actions%0d%0a",
      ],
    ];

    for (const [method, malformedPath] of malformedRequests) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        method,
        path: malformedPath,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.status, `${method} ${malformedPath} must return 400`).toBe(
        400,
      );
    }

    // Direct isAllowedV0Route checks for raw control chars & traversal.
    expect(
      isAllowedV0Route(
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/local-models/m1\n/actions",
      ),
    ).toBe(false);
    expect(
      isAllowedV0Route(
        "GET",
        "/v0/tenants/ten_1/local-computers/comp_1/local-speech\x00",
      ),
    ).toBe(false);
    expect(
      isAllowedV0Route(
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/local-models/foo..bar/actions",
      ),
    ).toBe(false);
    expect(upstreamHits).toEqual([]);
  });

  it("proxies allowlisted Top 3 /v1/voice-companion/* and /v0/* routes with binary audio Range support while blocking non-allowlisted /v1/* with 404", async () => {
    const fullWav = Buffer.from([
      0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45,
      0x00, 0x7f, 0x80, 0xff, 0xde, 0xad, 0xbe, 0xef,
    ]);
    const upstreamHits: string[] = [];
    let seenRangeHeader: string | undefined;

    const h = await createHarness({
      tls: false,
      teamhubHandler: (req, res) => {
        upstreamHits.push(`${req.method ?? "GET"} ${req.url ?? ""}`);
        if (
          req.method === "GET" &&
          req.url === "/v1/voice-companion/briefings/brief_1/chapters/0/audio"
        ) {
          seenRangeHeader =
            typeof req.headers.range === "string"
              ? req.headers.range
              : undefined;
          if (seenRangeHeader === "bytes=8-15") {
            const slice = fullWav.subarray(8, 16);
            res.writeHead(206, {
              "content-type": "audio/wav",
              "accept-ranges": "bytes",
              "content-range": `bytes 8-15/${fullWav.length}`,
              "content-length": String(slice.length),
            });
            res.end(slice);
            return;
          }
          res.writeHead(200, {
            "content-type": "audio/wav",
            "accept-ranges": "bytes",
            "content-length": String(fullWav.length),
          });
          res.end(fullWav);
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      },
    });
    const paired = await pairOne(h);

    // Every allowlisted Top 3 mobile route proxies cleanly.
    const allowedTop3: readonly (readonly [string, string])[] = [
      ["GET", "/v1/voice-companion/briefings/latest?includeAudio=false"],
      ["POST", "/v1/voice-companion/briefings/generate"],
      ["POST", "/v1/voice-companion/briefings/brief_1/playback"],
      ["POST", "/v1/voice-companion/audio/transcribe"],
      ["GET", "/v0/tenants/ten_1/voice-companion/briefing-context"],
      ["POST", "/v0/tenants/ten_1/voice-companion/barge-in"],
      ["GET", "/v0/tenants/ten_1/studio/snapshot"],
      ["GET", "/v0/tenants/ten_1/studio/timelapse"],
      ["PUT", "/v0/me/phone/live-activity-grant"],
      ["DELETE", "/v0/me/phone/live-activity-grant?token_kind=push_to_start"],
      ["POST", "/v0/tenants/ten_1/quick-ask"],
      ["GET", "/v0/tenants/ten_1/local-computers/comp_1/privacy-router"],
      [
        "PATCH",
        "/v0/tenants/ten_1/local-computers/comp_1/privacy-router/policy",
      ],
      [
        "POST",
        "/v0/tenants/ten_1/local-computers/comp_1/privacy-router/decisions/dec_1",
      ],
      ["GET", "/v0/tenants/ten_1/pinned-widgets"],
      ["POST", "/v0/tenants/ten_1/pinned-widgets"],
      ["PATCH", "/v0/tenants/ten_1/pinned-widgets/pw_1"],
      ["DELETE", "/v0/tenants/ten_1/pinned-widgets/pw_1"],
      ["POST", "/v0/tenants/ten_1/agents/package-preview-chat"],
      ["GET", "/v0/tenants/ten_1/life-alchemy/overview"],
      ["POST", "/v0/tenants/ten_1/life-alchemy/tickets/generate"],
      ["PATCH", "/v0/tenants/ten_1/life-alchemy/tickets/lt_1"],
      ["POST", "/v0/tenants/ten_1/life-alchemy/flashback/action"],
      ["POST", "/v0/tenants/ten_1/life-alchemy/undercurrents/lue_1/action"],
      ["GET", "/v0/local-arena/guard"],
      ["POST", "/v0/local-arena/debates"],
      ["POST", "/v0/rooms/room_1/jury-verdicts"],
    ];

    for (const [method, allowedPath] of allowedTop3) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        method,
        path: allowedPath,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.status, `${method} ${allowedPath} must return 200`).toBe(200);
    }

    // Binary WAV audio chapter stream preserves exact bytes, 206 Partial Content, and Range headers.
    const fullAudioRes = await requestRaw({
      tls: false,
      port: h.port,
      method: "GET",
      path: "/v1/voice-companion/briefings/brief_1/chapters/0/audio",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(fullAudioRes.status).toBe(200);
    expect(fullAudioRes.headers["content-type"]).toBe("audio/wav");
    expect(fullAudioRes.headers["accept-ranges"]).toBe("bytes");
    expect(fullAudioRes.rawBody.equals(fullWav)).toBe(true);

    const partialAudioRes = await requestRaw({
      tls: false,
      port: h.port,
      method: "GET",
      path: "/v1/voice-companion/briefings/brief_1/chapters/0/audio",
      headers: {
        authorization: `Bearer ${paired.token}`,
        range: "bytes=8-15",
      },
    });
    expect(partialAudioRes.status).toBe(206);
    expect(seenRangeHeader).toBe("bytes=8-15");
    expect(partialAudioRes.headers["content-type"]).toBe("audio/wav");
    expect(partialAudioRes.headers["accept-ranges"]).toBe("bytes");
    expect(partialAudioRes.headers["content-range"]).toBe("bytes 8-15/20");
    expect(partialAudioRes.rawBody.equals(fullWav.subarray(8, 16))).toBe(true);

    upstreamHits.length = 0;

    // Non-allowlisted /v1/* routes (including DJ speak, voices, meeting coach, wrong methods) must return 404.
    const blockedV1: readonly (readonly [string, string])[] = [
      ["POST", "/v1/voice-companion/dj/speak"],
      ["GET", "/v1/voice-companion/voices"],
      ["POST", "/v1/voice-companion/voices"],
      ["PUT", "/v1/voice-companion/voices/assignments/host"],
      ["GET", "/v1/voice-companion/meeting-coach/state"],
      ["POST", "/v1/voice-companion/meeting-coach/mode"],
      ["POST", "/v1/voice-companion/meeting-coach/cards/c1/pin"],
      ["DELETE", "/v1/voice-companion/briefings/brief_1/chapters/0/audio"],
      ["GET", "/v1/voice-companion/briefings/foo..bar/chapters/0/audio"],
      ["GET", "/v1/runner-gateway"],
      ["POST", "/v1/unknown/endpoint"],
    ];
    for (const [method, blockedPath] of blockedV1) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        method,
        path: blockedPath,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.status, `${method} ${blockedPath} must return 404`).toBe(404);
    }

    // Desktop-only and sensitive /v0/* routes must remain blocked with 403.
    const blockedV0: readonly (readonly [string, string])[] = [
      ["POST", "/v0/me/desktop/handoff-state"],
      ["POST", "/v0/tenants/ten_1/agents/ag_1/export-package"],
      ["POST", "/v0/tenants/ten_1/agents/import-package"],
      [
        "PUT",
        "/v0/tenants/ten_1/local-computers/comp_1/privacy-router/glossary",
      ],
      [
        "DELETE",
        "/v0/tenants/ten_1/local-computers/comp_1/privacy-router/sessions/s1/vault",
      ],
      [
        "PATCH",
        "/v0/tenants/ten_1/local-computers/comp_1/privacy-router/routing/chat",
      ],
      [
        "PUT",
        "/v0/tenants/ten_1/local-computers/comp_1/privacy-router/savings/reference-model",
      ],
      ["GET", "/v0/local-arena/debates"],
      ["POST", "/v0/local-arena/guard"],
      ["GET", "/v0/rooms/room_1/jury-verdicts"],
      ["POST", "/v0/rooms/room_1/jury-verdicts/extra"],
      ["POST", "/v0/local-arena/battles"],
      ["POST", "/v0/local-arena/battles/battle_1/vote"],
      ["GET", "/v0/local-arena/scoreboard"],
      ["GET", "/v0/local-arena/self-refine/proposals"],
      ["POST", "/v0/local-arena/self-refine/run"],
      ["GET", "/v0/local-benchmarks/leaderboard"],
      ["GET", "/v0/local-computers/comp_1/compute-mesh"],
    ];
    for (const [method, blockedPath] of blockedV0) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        method,
        path: blockedPath,
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(res.status, `${method} ${blockedPath} must return 403`).toBe(403);
    }
    expect(upstreamHits).toEqual([]);
  });

  it("cleans up upstream WS upgrade and #connections when client disconnects before 101 or upstream handshake times out", async () => {
    let resolveUpstreamReceived!: () => void;
    let upstreamReceived = new Promise<void>((resolve) => {
      resolveUpstreamReceived = resolve;
    });
    let resolveUpstreamClosed!: () => void;
    let upstreamClosed = new Promise<void>((resolve) => {
      resolveUpstreamClosed = resolve;
    });
    let upstreamWasClosed = false;

    const h = await createHarness({
      tls: false,
      wsHandshakeTimeoutMs: 150,
      docUpgrade: (_req, socket) => {
        // Intentionally hold the upgrade without sending HTTP 101.
        resolveUpstreamReceived();
        socket.once("end", () => {
          if (!socket.destroyed) socket.destroy();
        });
        socket.once("close", () => {
          upstreamWasClosed = true;
          resolveUpstreamClosed();
        });
      },
    });
    const paired = await pairOne(h);

    // Case 1: Client initiates WS upgrade then cleanly closes TCP socket before 101 arrives.
    const clientSock = net.connect(h.port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      clientSock.once("connect", resolve);
      clientSock.once("error", reject);
    });
    clientSock.write(
      [
        "GET /document-collaboration/doc-1 HTTP/1.1",
        `Host: 127.0.0.1:${h.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        `Authorization: Bearer ${paired.token}`,
        "",
        "",
      ].join("\r\n"),
    );

    await upstreamReceived;
    expect(h.gateway.activeConnectionsCount()).toBe(1);
    expect(h.gateway.activeConnectionsForDevice(paired.device_id).ws).toBe(1);

    // Clean FIN / destroy before 101 must destroy upstreamReq and clear #connections.
    clientSock.end();
    clientSock.destroy();
    await Promise.race([
      upstreamClosed,
      new Promise((_resolve, reject) =>
        setTimeout(() => reject(new Error("upstream socket leaked")), 1_000),
      ),
    ]);
    expect(upstreamWasClosed).toBe(true);
    expect(h.gateway.activeConnectionsCount()).toBe(0);
    expect(h.gateway.activeConnectionsForDevice(paired.device_id).total).toBe(
      0,
    );

    // Case 2: Hung upstream WS handshake times out with 504 and clears #connections.
    upstreamWasClosed = false;
    upstreamReceived = new Promise<void>((resolve) => {
      resolveUpstreamReceived = resolve;
    });
    upstreamClosed = new Promise<void>((resolve) => {
      resolveUpstreamClosed = resolve;
    });

    const timeoutSock = net.connect(h.port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      timeoutSock.once("connect", resolve);
      timeoutSock.once("error", reject);
    });
    const responseChunks: Buffer[] = [];
    const timeoutDone = new Promise<string>((resolve) => {
      timeoutSock.on("data", (c) =>
        responseChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)),
      );
      timeoutSock.once("close", () =>
        resolve(Buffer.concat(responseChunks).toString("utf8")),
      );
    });
    timeoutSock.write(
      [
        "GET /document-collaboration/doc-hang HTTP/1.1",
        `Host: 127.0.0.1:${h.port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
        "Sec-WebSocket-Version: 13",
        `Authorization: Bearer ${paired.token}`,
        "",
        "",
      ].join("\r\n"),
    );

    await upstreamReceived;
    const rawReply = await timeoutDone;
    await upstreamClosed;
    expect(rawReply).toContain("504 Gateway Timeout");
    expect(upstreamWasClosed).toBe(true);
    expect(h.gateway.activeConnectionsCount()).toBe(0);
  });

  it("settles readJsonBody promptly on aborted/closed streams, oversized bodies, and read timeouts without listener leaks", async () => {
    const createMockReq = (headers: Record<string, string> = {}) => {
      const ee = new EventEmitter();
      const pause = vi.fn();
      const req = Object.assign(ee, {
        headers,
        aborted: false,
        destroyed: false,
        pause,
      });
      return req as unknown as IncomingMessage &
        EventEmitter & { pause: ReturnType<typeof vi.fn> };
    };

    // 1. Aborted stream settles immediately and cleans up all listeners.
    const abortedReq = createMockReq();
    const abortedPromise = readJsonBody(abortedReq, 1024, 5_000);
    abortedReq.emit("data", Buffer.from('{"partial":'));
    abortedReq.emit("aborted");
    const abortedResult = await abortedPromise;
    expect(abortedResult).toMatchObject({ ok: false, status: 400 });
    expect(abortedReq.listenerCount("data")).toBe(0);
    expect(abortedReq.listenerCount("end")).toBe(0);
    expect(abortedReq.listenerCount("error")).toBe(0);
    expect(abortedReq.listenerCount("aborted")).toBe(0);
    expect(abortedReq.listenerCount("close")).toBe(0);

    // 2. Closed stream before end settles immediately and cleans up all listeners.
    const closedReq = createMockReq();
    const closedPromise = readJsonBody(closedReq, 1024, 5_000);
    closedReq.emit("close");
    const closedResult = await closedPromise;
    expect(closedResult).toMatchObject({ ok: false, status: 400 });
    expect(closedReq.listenerCount("close")).toBe(0);

    // 3. Oversized chunk pauses stream, removes all listeners, and rejects with 413.
    const bigReq = createMockReq();
    const bigPromise = readJsonBody(bigReq, 16, 5_000);
    bigReq.emit("data", Buffer.alloc(32, 0x41));
    const bigResult = await bigPromise;
    expect(bigResult).toMatchObject({
      ok: false,
      status: 413,
      closeConnection: true,
    });
    expect(bigReq.pause).toHaveBeenCalledTimes(1);
    expect(bigReq.listenerCount("data")).toBe(0);

    // 4. Slow/stalled body times out with 408 and cleans up listeners.
    const slowReq = createMockReq();
    const slowPromise = readJsonBody(slowReq, 1024, 50);
    slowReq.emit("data", Buffer.from("{"));
    const slowResult = await slowPromise;
    expect(slowResult).toMatchObject({
      ok: false,
      status: 408,
      code: "REQUEST_TIMEOUT",
      closeConnection: true,
    });
    expect(slowReq.pause).toHaveBeenCalledTimes(1);
    expect(slowReq.listenerCount("data")).toBe(0);

    // 5. End-to-end live gateway rejects stalled and oversized POST bodies cleanly and recovers after mid-body client abort.
    const h = await createHarness({
      tls: false,
      bodyReadTimeoutMs: 120,
      pairRateLimitMax: 20,
    });

    // Aborted mid-body POST must settle cleanly on the server.
    const abortSock = net.connect(h.port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      abortSock.once("connect", resolve);
      abortSock.once("error", reject);
    });
    abortSock.write(
      [
        "POST /companion/v1/pair HTTP/1.1",
        `Host: 127.0.0.1:${h.port}`,
        "Content-Type: application/json",
        "Content-Length: 100",
        "",
        '{"incomplete":',
      ].join("\r\n"),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    abortSock.destroy();

    // Oversized POST body gets 413 with Connection: close.
    const oversized = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/companion/v1/pair",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(20_000) }),
    });
    expect(oversized.status).toBe(413);
    expect(oversized.headers.connection).toBe("close");

    // Oversized POST with Expect: 100-continue is rejected immediately with 413
    // and never receives 100 Continue.
    const expectSock = net.connect(h.port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      expectSock.once("connect", resolve);
      expectSock.once("error", reject);
    });
    const expectChunks: Buffer[] = [];
    const expectClosed = new Promise<string>((resolve) => {
      expectSock.on("data", (chunk) =>
        expectChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      );
      expectSock.once("close", () =>
        resolve(Buffer.concat(expectChunks).toString("utf8")),
      );
    });
    expectSock.write(
      [
        "POST /companion/v1/pair HTTP/1.1",
        `Host: 127.0.0.1:${h.port}`,
        "Content-Type: application/json",
        "Expect: 100-continue",
        `Content-Length: ${1024 * 1024 + 1024}`,
        "",
        "",
      ].join("\r\n"),
    );
    const expectResponse = await expectClosed;
    expect(expectResponse).not.toContain("100 Continue");
    expect(expectResponse).toContain("413");
    expect(expectResponse.toLowerCase()).toContain("connection: close");

    // Normal-sized POST with Expect: 100-continue still receives 100 Continue and reaches pairing.
    const validExpectSock = net.connect(h.port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      validExpectSock.once("connect", resolve);
      validExpectSock.once("error", reject);
    });
    const validExpectBody = JSON.stringify({ code: "invalid-pair-code" });
    const validExpectResponse = await new Promise<string>((resolve) => {
      let buf = "";
      let bodySent = false;
      validExpectSock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!bodySent && buf.includes("100 Continue")) {
          bodySent = true;
          validExpectSock.write(validExpectBody);
        }
        if (buf.includes("PAIRING_CLOSED") || buf.includes("INVALID_CODE")) {
          validExpectSock.end();
        }
      });
      validExpectSock.once("close", () => resolve(buf));
      validExpectSock.write(
        [
          "POST /companion/v1/pair HTTP/1.1",
          `Host: 127.0.0.1:${h.port}`,
          "Content-Type: application/json",
          "Expect: 100-continue",
          "Connection: close",
          `Content-Length: ${Buffer.byteLength(validExpectBody)}`,
          "",
          "",
        ].join("\r\n"),
      );
    });
    expect(validExpectResponse).toContain("100 Continue");
    expect(validExpectResponse).toMatch(/403|401|400/);

    // Stalled POST body exceeding bodyReadTimeoutMs returns 408 REQUEST_TIMEOUT and closes socket.
    const stalledSock = net.connect(h.port, "127.0.0.1");
    await new Promise<void>((resolve, reject) => {
      stalledSock.once("connect", resolve);
      stalledSock.once("error", reject);
    });
    const stalledChunks: Buffer[] = [];
    const stalledClosed = new Promise<string>((resolve) => {
      stalledSock.on("data", (chunk) =>
        stalledChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)),
      );
      stalledSock.once("close", () =>
        resolve(Buffer.concat(stalledChunks).toString("utf8")),
      );
    });
    stalledSock.write(
      [
        "POST /companion/v1/pair HTTP/1.1",
        `Host: 127.0.0.1:${h.port}`,
        "Content-Type: application/json",
        "Content-Length: 50",
        "",
        '{"token":"slow',
      ].join("\r\n"),
    );
    const stalledResponse = await stalledClosed;
    expect(stalledResponse).toContain("408");
    expect(stalledResponse).toContain("REQUEST_TIMEOUT");
  });

  it("applies longer per-route upstream header timeouts for /jury debates (120s) and package-preview-chat (35s)", async () => {
    expect(
      resolveUpstreamHeaderTimeoutMs("POST", "/v0/local-arena/debates"),
    ).toBe(JURY_DEBATE_UPSTREAM_HEADER_TIMEOUT_MS);
    expect(
      resolveUpstreamHeaderTimeoutMs(
        "POST",
        "/v0/tenants/ten_1/agents/package-preview-chat",
      ),
    ).toBe(PACKAGE_PREVIEW_UPSTREAM_HEADER_TIMEOUT_MS);
    expect(resolveUpstreamHeaderTimeoutMs("GET", "/v0/local-arena/guard")).toBe(
      DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS,
    );
    expect(
      resolveUpstreamHeaderTimeoutMs("GET", "/v0/local-arena/debates"),
    ).toBe(DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS);
    expect(
      resolveUpstreamHeaderTimeoutMs(
        "POST",
        "/v0/tenants/ten_1/agents/package-preview-chat/extra",
      ),
    ).toBe(DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS);
    expect(resolveUpstreamHeaderTimeoutMs("GET", "/v0/rooms/room_1")).toBe(
      DEFAULT_UPSTREAM_HEADER_TIMEOUT_MS,
    );
    expect(
      resolveUpstreamHeaderTimeoutMs("POST", "/v0/local-arena/debates", {
        upstreamHeaderTimeoutMs: 0,
      }),
    ).toBe(0);
    expect(
      resolveUpstreamHeaderTimeoutMs("POST", "/v0/local-arena/debates", {
        upstreamHeaderTimeoutMs: 500,
      }),
    ).toBe(500);

    const timers: NodeJS.Timeout[] = [];
    const h = await createHarness({
      tls: false,
      upstreamHeaderTimeoutMs: 60,
      routeUpstreamHeaderTimeouts: [
        {
          method: "POST",
          pattern: "/v0/local-arena/debates",
          timeoutMs: 350,
        },
        {
          method: "POST",
          pattern: "/v0/tenants/:/agents/package-preview-chat",
          timeoutMs: 300,
        },
      ],
      teamhubHandler: (req, res) => {
        const delayMs =
          req.url === "/v0/local-arena/debates?hang=1" ? 600 : 140;
        const timer = setTimeout(() => {
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, url: req.url }));
        }, delayMs);
        timer.unref();
        timers.push(timer);
      },
    });
    const paired = await pairOne(h);

    try {
      const slowDefault = await requestRaw({
        tls: false,
        port: h.port,
        method: "GET",
        path: "/v0/rooms/room_slow",
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(slowDefault.status).toBe(504);
      expect(slowDefault.body).toContain("UPSTREAM_TIMEOUT");

      const slowDebate = await requestRaw({
        tls: false,
        port: h.port,
        method: "POST",
        path: "/v0/local-arena/debates",
        headers: { authorization: `Bearer ${paired.token}` },
        body: "{}",
      });
      expect(slowDebate.status).toBe(200);

      const slowPreview = await requestRaw({
        tls: false,
        port: h.port,
        method: "POST",
        path: "/v0/tenants/ten_1/agents/package-preview-chat",
        headers: { authorization: `Bearer ${paired.token}` },
        body: "{}",
      });
      expect(slowPreview.status).toBe(200);

      const hungDebate = await requestRaw({
        tls: false,
        port: h.port,
        method: "POST",
        path: "/v0/local-arena/debates?hang=1",
        headers: { authorization: `Bearer ${paired.token}` },
        body: "{}",
      });
      expect(hungDebate.status).toBe(504);
      expect(hungDebate.body).toContain("UPSTREAM_TIMEOUT");
    } finally {
      for (const timer of timers) clearTimeout(timer);
    }
  });

  it("prevents spurious 401s on concurrent in-flight SSE and HTTP requests across 40 token rotations", async () => {
    const sseResponses = new Set<ServerResponse>();
    let persistentUpstreamRes: ServerResponse | undefined;
    const openSse = (port: number, token: string, query = "") =>
      new Promise<{
        readonly status: number;
        readonly firstChunk: string;
        readonly nextChunk: () => Promise<string>;
        readonly closed: Promise<void>;
        readonly close: () => void;
      }>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            method: "GET",
            path: `/v0/events${query}`,
            headers: {
              accept: "text/event-stream",
              authorization: `Bearer ${token}`,
            },
            agent: false,
          },
          (res) => {
            const status = res.statusCode ?? 0;
            const closed = new Promise<void>((resolveClose) => {
              res.once("end", resolveClose);
              res.once("close", resolveClose);
              res.once("error", () => resolveClose());
            });
            if (status !== 200) {
              const chunks: Buffer[] = [];
              res.on("data", (c: Buffer) => chunks.push(c));
              res.on("end", () =>
                resolve({
                  status,
                  firstChunk: Buffer.concat(chunks).toString("utf8"),
                  nextChunk: () => Promise.resolve(""),
                  closed,
                  close: () => req.destroy(),
                }),
              );
              return;
            }
            res.once("data", (chunk: Buffer) => {
              resolve({
                status,
                firstChunk: chunk.toString("utf8"),
                nextChunk: () =>
                  new Promise<string>((resolveNext, rejectNext) => {
                    const onData = (c: Buffer) => {
                      res.off("close", onClose);
                      res.off("error", onErr);
                      resolveNext(c.toString("utf8"));
                    };
                    const onClose = () => {
                      res.off("data", onData);
                      res.off("error", onErr);
                      resolveNext("");
                    };
                    const onErr = (err: Error) => {
                      res.off("data", onData);
                      res.off("close", onClose);
                      rejectNext(err);
                    };
                    res.once("data", onData);
                    res.once("close", onClose);
                    res.once("error", onErr);
                  }),
                closed,
                close: () => {
                  res.destroy();
                  req.destroy();
                },
              });
            });
          },
        );
        req.on("error", reject);
        req.end();
      });

    const h = await createHarness({
      tls: false,
      teamhubHandler: (req, res) => {
        if (req.url?.startsWith("/v0/events")) {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
          });
          res.write("event: ready\ndata: {}\n\n");
          if (req.url === "/v0/events?stream=persistent") {
            persistentUpstreamRes = res;
          }
          sseResponses.add(res);
          res.on("close", () => sseResponses.delete(res));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      },
    });
    cleanups.push(async () => {
      for (const r of sseResponses) r.end();
      sseResponses.clear();
    });

    const paired = await pairOne(h);
    let currentToken = paired.token;

    // An already-open SSE stream must stay alive and deliver events across all
    // token rotations, then disconnect immediately when the device is revoked.
    const persistentSse = await openSse(
      h.port,
      currentToken,
      "?stream=persistent",
    );
    expect(persistentSse.status).toBe(200);
    expect(persistentSse.firstChunk).toContain("event: ready");
    expect(persistentUpstreamRes).toBeDefined();

    const iterations = 40;
    let spurious401Count = 0;

    try {
      for (let i = 0; i < iterations; i += 1) {
        const oldToken = currentToken;
        const [rotRes, sseRes, meRes, tenantsRes] = await Promise.all([
          requestRaw({
            tls: false,
            port: h.port,
            method: "POST",
            path: "/companion/v1/token/rotate",
            headers: { authorization: `Bearer ${oldToken}` },
          }),
          openSse(h.port, oldToken),
          requestRaw({
            tls: false,
            port: h.port,
            path: "/v0/me",
            headers: { authorization: `Bearer ${oldToken}` },
          }),
          requestRaw({
            tls: false,
            port: h.port,
            path: "/v0/tenants",
            headers: { authorization: `Bearer ${oldToken}` },
          }),
        ]);
        sseRes.close();

        expect(rotRes.status).toBe(200);
        const { token: nextToken } = JSON.parse(rotRes.body) as {
          token: string;
        };
        currentToken = nextToken;

        if (
          sseRes.status === 401 ||
          meRes.status === 401 ||
          tenantsRes.status === 401
        ) {
          spurious401Count += 1;
        }
        expect(sseRes.status).toBe(200);
        expect(meRes.status).toBe(200);
        expect(tenantsRes.status).toBe(200);

        // Smooth transition: new token works immediately, and an out-of-order
        // racing old-token request arriving right after still succeeds inside grace.
        const newTokenRes = await requestRaw({
          tls: false,
          port: h.port,
          path: "/v0/me",
          headers: { authorization: `Bearer ${nextToken}` },
        });
        expect(newTokenRes.status).toBe(200);

        const lateOldTokenSse = await openSse(h.port, oldToken);
        lateOldTokenSse.close();
        expect(lateOldTokenSse.status).toBe(200);
      }

      expect(spurious401Count).toBe(0);
      await vi.waitFor(() => {
        expect(h.gateway.activeConnectionsForDevice(paired.device_id).sse).toBe(
          1,
        );
      });

      // Deliver a marked event on the original pre-rotation socket after all 40
      // rotations to prove the original stream stayed open and functional.
      const nextEventPromise = persistentSse.nextChunk();
      persistentUpstreamRes!.write(
        'event: ping\ndata: {"marker":"post-40-rotations-alive"}\n\n',
      );
      expect(await nextEventPromise).toContain("post-40-rotations-alive");

      // Revoking the device disconnects that original pre-rotation SSE socket immediately.
      const unpairRes = await requestRaw({
        tls: false,
        port: h.port,
        method: "POST",
        path: "/companion/v1/unpair",
        headers: { authorization: `Bearer ${currentToken}` },
      });
      expect(unpairRes.status).toBe(200);
      await persistentSse.closed;
      expect(h.gateway.activeConnectionsForDevice(paired.device_id).sse).toBe(
        0,
      );
    } finally {
      persistentSse.close();
    }
  });

  it("enforces fail-closed 401 security controls for rotation grace across HTTP, SSE, unpair, revoke, expiry, second rotate, and restart", async () => {
    const sseResponses = new Set<ServerResponse>();
    const teamhubHandler = (req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/v0/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write("event: ready\ndata: {}\n\n");
        sseResponses.add(res);
        res.on("close", () => sseResponses.delete(res));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    };
    const sseStatus = (port: number, token: string) =>
      new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            method: "GET",
            path: "/v0/events",
            headers: {
              accept: "text/event-stream",
              authorization: `Bearer ${token}`,
            },
            agent: false,
          },
          (res) => {
            const code = res.statusCode ?? 0;
            res.destroy();
            req.destroy();
            resolve(code);
          },
        );
        req.on("error", reject);
        req.end();
      });

    cleanups.push(async () => {
      for (const r of sseResponses) r.end();
      sseResponses.clear();
    });

    let clock = 1_700_000_000_000;
    const h = await createHarness({
      tls: false,
      now: () => clock,
      teamhubHandler,
    });

    const devA = await pairOne(h);
    const devB = await pairOne(h);

    // Rotate A: T1 -> T2.
    const rot1 = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/companion/v1/token/rotate",
      headers: { authorization: `Bearer ${devA.token}` },
    });
    expect(rot1.status).toBe(200);
    const tokenA1 = devA.token;
    const tokenA2 = (JSON.parse(rot1.body) as { token: string }).token;

    // Negative control 1: grace token is rejected on Companion control-plane
    // endpoints (/status, /health, /devices, /token/rotate, /unpair, /revoke).
    expect(
      (
        await requestRaw({
          tls: false,
          port: h.port,
          path: "/companion/v1/status",
          headers: { authorization: `Bearer ${tokenA1}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await requestRaw({
          tls: false,
          port: h.port,
          path: "/companion/v1/health",
          headers: { authorization: `Bearer ${tokenA1}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await requestRaw({
          tls: false,
          port: h.port,
          method: "POST",
          path: "/companion/v1/token/rotate",
          headers: { authorization: `Bearer ${tokenA1}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await requestRaw({
          tls: false,
          port: h.port,
          method: "POST",
          path: "/companion/v1/unpair",
          headers: { authorization: `Bearer ${tokenA1}` },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await requestRaw({
          tls: false,
          port: h.port,
          method: "POST",
          path: `/companion/v1/devices/${devB.device_id}/revoke`,
          headers: { authorization: `Bearer ${tokenA1}` },
        })
      ).status,
    ).toBe(401);

    // Negative control 2: second rotation (T2 -> T3) immediately invalidates T-2 (tokenA1) on both HTTP and SSE.
    const rot2 = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/companion/v1/token/rotate",
      headers: { authorization: `Bearer ${tokenA2}` },
    });
    expect(rot2.status).toBe(200);
    const tokenA3 = (JSON.parse(rot2.body) as { token: string }).token;

    expect(
      (
        await requestRaw({
          tls: false,
          port: h.port,
          path: "/v0/me",
          headers: { authorization: `Bearer ${tokenA1}` },
        })
      ).status,
    ).toBe(401);
    expect(await sseStatus(h.port, tokenA1)).toBe(401);
    expect(await sseStatus(h.port, tokenA2)).toBe(200);
    expect(await sseStatus(h.port, tokenA3)).toBe(200);

    // Negative control 3: unknown token always returns 401 during active grace.
    expect(
      await sseStatus(h.port, "lmc_completely_unknown_token_1234567890"),
    ).toBe(401);

    // Negative control 4: expired grace window yields 401 for T2 while T3 stays valid.
    clock += TOKEN_ROTATION_GRACE_MS;
    expect(
      (
        await requestRaw({
          tls: false,
          port: h.port,
          path: "/v0/me",
          headers: { authorization: `Bearer ${tokenA2}` },
        })
      ).status,
    ).toBe(401);
    expect(await sseStatus(h.port, tokenA2)).toBe(401);
    expect(await sseStatus(h.port, tokenA3)).toBe(200);

    // Negative control 5: unpair/revoke immediately yields 401 for BOTH current AND grace tokens.
    const rot3 = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/companion/v1/token/rotate",
      headers: { authorization: `Bearer ${tokenA3}` },
    });
    const tokenA4 = (JSON.parse(rot3.body) as { token: string }).token;
    // Both T3 (grace) and T4 (active) work right before unpair.
    expect(await sseStatus(h.port, tokenA3)).toBe(200);
    expect(await sseStatus(h.port, tokenA4)).toBe(200);

    const unpairRes = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/companion/v1/unpair",
      headers: { authorization: `Bearer ${tokenA4}` },
    });
    expect(unpairRes.status).toBe(200);
    expect(await sseStatus(h.port, tokenA4)).toBe(401);
    expect(await sseStatus(h.port, tokenA3)).toBe(401);
    expect(
      (
        await requestRaw({
          tls: false,
          port: h.port,
          path: "/v0/me",
          headers: { authorization: `Bearer ${tokenA3}` },
        })
      ).status,
    ).toBe(401);

    // Device B remains isolated and unaffected by A's unpair; rotate B then restart gateway.
    const rotB = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/companion/v1/token/rotate",
      headers: { authorization: `Bearer ${devB.token}` },
    });
    expect(rotB.status).toBe(200);
    const tokenB2 = (JSON.parse(rotB.body) as { token: string }).token;

    // Negative control 6: restarting/reloading from the same companion directory
    // never revives revoked device A tokens OR device B's previous grace token.
    const restarted = await createHarness({
      tls: false,
      dir: h.dir,
      now: () => clock,
      teamhubHandler,
    });
    expect(await sseStatus(restarted.port, tokenA3)).toBe(401);
    expect(await sseStatus(restarted.port, tokenA4)).toBe(401);
    expect(await sseStatus(restarted.port, devB.token)).toBe(401);
    expect(await sseStatus(restarted.port, tokenB2)).toBe(200);
  });

  it("rejects rotated-out tokens with 401 on control-plane routes, privileged writes, /v1/*, Herdr, LiveKit, and WS upgrades without reaching upstream delegates", async () => {
    let teamhubMutatingHits = 0;
    let herdrHttpHits = 0;
    let herdrUpgradeHits = 0;
    let docUpgradeHits = 0;
    let livekitHttpHits = 0;
    let livekitUpgradeHits = 0;

    const livekitUpstream = await startUpstreamServer(
      (_req, res) => {
        livekitHttpHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      },
      (_req, socket) => {
        livekitUpgradeHits += 1;
        socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n");
      },
    );
    cleanups.push(livekitUpstream.close);

    const fakeHerdrBridge = {
      running: () => true,
      handleDelegatedHttpRequest: async (
        _req: IncomingMessage,
        res: ServerResponse,
      ) => {
        herdrHttpHits += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      },
      handleDelegatedUpgrade: (_req: IncomingMessage, socket: net.Socket) => {
        herdrUpgradeHits += 1;
        socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n");
      },
    } as unknown as HerdrCoreLocalBridge;

    const h = await createHarness({
      tls: false,
      getHerdrCoreBridge: () => fakeHerdrBridge,
      getLiveKitUpstreamUrl: () => livekitUpstream.url,
      workspaceRoots: [{ path: tempDirectory(), name: "repo" }],
      teamhubHandler: (req, res) => {
        if (req.method !== "GET" || req.url?.startsWith("/v1/")) {
          teamhubMutatingHits += 1;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      },
      docUpgrade: (_req, socket) => {
        docUpgradeHits += 1;
        socket.end("HTTP/1.1 101 Switching Protocols\r\n\r\n");
      },
    });

    const devA = await pairOne(h);
    const devB = await pairOne(h);
    const rot = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/companion/v1/token/rotate",
      headers: { authorization: `Bearer ${devA.token}` },
    });
    expect(rot.status).toBe(200);
    const oldToken = devA.token;
    const newToken = (JSON.parse(rot.body) as { token: string }).token;

    const rawUpgradeStatus = (upgradePath: string, token: string) =>
      new Promise<number>((resolve, reject) => {
        const socket = net.connect(h.port, "127.0.0.1", () => {
          socket.write(
            [
              `GET ${upgradePath} HTTP/1.1`,
              `Host: 127.0.0.1:${h.port}`,
              "Connection: Upgrade",
              "Upgrade: websocket",
              "Sec-WebSocket-Version: 13",
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
              `Authorization: Bearer ${token}`,
              "",
              "",
            ].join("\r\n"),
          );
        });
        let buf = "";
        socket.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const firstLine = buf.split("\r\n", 1)[0] ?? "";
          const match = /^HTTP\/1\.1\s+(\d{3})/u.exec(firstLine);
          if (match) {
            socket.destroy();
            resolve(Number(match[1]));
          }
        });
        socket.on("error", reject);
      });

    const assertAllDisallowedRejected = async (): Promise<void> => {
      const disallowedHttp: readonly {
        readonly method: string;
        readonly path: string;
        readonly body?: string;
      }[] = [
        { method: "GET", path: "/companion/v1/status" },
        { method: "GET", path: "/companion/v1/health" },
        { method: "GET", path: "/companion/v1/devices" },
        { method: "GET", path: "/companion/v1/workspaces" },
        { method: "POST", path: "/companion/v1/token/rotate" },
        { method: "POST", path: "/companion/v1/unpair" },
        {
          method: "POST",
          path: `/companion/v1/devices/${devB.device_id}/revoke`,
        },
        { method: "POST", path: "/v0/rooms/room_1/messages", body: "{}" },
        { method: "DELETE", path: "/v0/rooms/room_1" },
        { method: "POST", path: "/v0/session" },
        {
          method: "POST",
          path: "/v0/voice-sessions/vs_1/connection-credentials",
          body: "{}",
        },
        {
          method: "PUT",
          path: "/v1/tenants/ten_1/restart-resume-settings",
          body: "{}",
        },
        {
          method: "GET",
          path: "/v1/tenants/ten_1/restart-resume-settings",
        },
        { method: "GET", path: "/companion/v1/herdr-core/status" },
        {
          method: "POST",
          path: "/companion/v1/herdr-core/actions",
          body: "{}",
        },
        { method: "GET", path: "/companion/v1/livekit-rtc/rtc/validate" },
      ];

      for (const reqSpec of disallowedHttp) {
        const res = await requestRaw({
          tls: false,
          port: h.port,
          method: reqSpec.method,
          path: reqSpec.path,
          headers: {
            authorization: `Bearer ${oldToken}`,
            ...(reqSpec.body ? { "content-type": "application/json" } : {}),
          },
          ...(reqSpec.body ? { body: reqSpec.body } : {}),
        });
        expect(res.status, `${reqSpec.method} ${reqSpec.path}`).toBe(401);
      }

      expect(
        await rawUpgradeStatus("/companion/v1/herdr-core/attach", oldToken),
      ).toBe(401);
      expect(
        await rawUpgradeStatus("/companion/v1/livekit-rtc/rtc", oldToken),
      ).toBe(401);
      expect(
        await rawUpgradeStatus("/document-collaboration/doc-1", oldToken),
      ).toBe(401);
    };

    // Phase 1: immediately after rotation (before newToken has ever been used).
    await assertAllDisallowedRejected();

    // Read-only /v0/* GET still works during grace, and newToken works everywhere.
    expect(
      (
        await requestRaw({
          tls: false,
          port: h.port,
          path: "/v0/me",
          headers: { authorization: `Bearer ${oldToken}` },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await requestRaw({
          tls: false,
          port: h.port,
          path: "/companion/v1/devices",
          headers: { authorization: `Bearer ${newToken}` },
        })
      ).status,
    ).toBe(200);

    // Phase 2: after newToken has been used, disallowed old-token operations remain 401.
    await assertAllDisallowedRejected();

    expect(teamhubMutatingHits).toBe(0);
    expect(herdrHttpHits).toBe(0);
    expect(herdrUpgradeHits).toBe(0);
    expect(docUpgradeHits).toBe(0);
    expect(livekitHttpHits).toBe(0);
    expect(livekitUpgradeHits).toBe(0);
  });

  it("tracks delegated Herdr HTTP/SSE streams and terminates them immediately on unpair, single revoke, and revokeAll while isolating peer devices", async () => {
    const activeStreams = new Map<string, ServerResponse>();
    const fakeHerdrBridge = {
      running: () => true,
      handleDelegatedHttpRequest: async (
        _req: IncomingMessage,
        res: ServerResponse,
        _subPath: string,
        search: string,
      ) => {
        const streamKey = new URLSearchParams(search).get("id") ?? "default";
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        res.write(`event: ready\ndata: ${streamKey}\n\n`);
        activeStreams.set(streamKey, res);
        await new Promise<void>((resolve) => {
          res.once("close", () => {
            activeStreams.delete(streamKey);
            resolve();
          });
          res.once("error", () => {
            activeStreams.delete(streamKey);
            resolve();
          });
        });
      },
      handleDelegatedUpgrade: vi.fn(),
    } as unknown as HerdrCoreLocalBridge;

    const openHerdrSse = (port: number, token: string, streamKey: string) =>
      new Promise<{
        readonly status: number;
        readonly received: string[];
        readonly closed: Promise<void>;
        readonly close: () => void;
      }>((resolve, reject) => {
        const received: string[] = [];
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port,
            method: "GET",
            path: `/companion/v1/herdr-core/events?id=${encodeURIComponent(streamKey)}`,
            headers: {
              accept: "text/event-stream",
              authorization: `Bearer ${token}`,
            },
            agent: false,
          },
          (res) => {
            const status = res.statusCode ?? 0;
            const closed = new Promise<void>((resolveClose) => {
              res.once("end", resolveClose);
              res.once("close", resolveClose);
              res.once("error", () => resolveClose());
            });
            let resolved = false;
            res.on("data", (chunk: Buffer) => {
              received.push(chunk.toString("utf8"));
              if (!resolved) {
                resolved = true;
                resolve({
                  status,
                  received,
                  closed,
                  close: () => {
                    res.destroy();
                    req.destroy();
                  },
                });
              }
            });
          },
        );
        req.on("error", reject);
        req.end();
      });

    const h = await createHarness({
      tls: false,
      getHerdrCoreBridge: () => fakeHerdrBridge,
    });
    cleanups.push(async () => {
      for (const stream of activeStreams.values()) {
        if (!stream.destroyed) stream.destroy();
      }
      activeStreams.clear();
    });

    // Path 1: self-unpair closes Device A's Herdr SSE stream immediately while Device B stays alive.
    const devA = await pairOne(h);
    const devB = await pairOne(h);
    const streamA = await openHerdrSse(h.port, devA.token, "stream-a");
    const streamB = await openHerdrSse(h.port, devB.token, "stream-b");
    expect(streamA.status).toBe(200);
    expect(streamB.status).toBe(200);
    expect(h.gateway.activeConnectionsForDevice(devA.device_id).sse).toBe(1);
    expect(h.gateway.activeConnectionsForDevice(devB.device_id).sse).toBe(1);

    const unpairA = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: "/companion/v1/unpair",
      headers: { authorization: `Bearer ${devA.token}` },
    });
    expect(unpairA.status).toBe(200);
    await streamA.closed;
    expect(h.gateway.activeConnectionsForDevice(devA.device_id).total).toBe(0);

    // Emit post-removal events; Device A must never receive it while Device B does.
    activeStreams.get("stream-a")?.write("event: leak\ndata: after-unpair\n\n");
    activeStreams
      .get("stream-b")
      ?.write("event: ok\ndata: peer-still-alive\n\n");
    await vi.waitFor(() => {
      expect(streamB.received.join("")).toContain("peer-still-alive");
    });
    expect(streamA.received.join("")).not.toContain("after-unpair");

    // Path 2: single peer revoke closes Device C's Herdr SSE stream immediately while Device B stays alive.
    const devC = await pairOne(h);
    const streamC = await openHerdrSse(h.port, devC.token, "stream-c");
    expect(streamC.status).toBe(200);

    const revokeC = await requestRaw({
      tls: false,
      port: h.port,
      method: "POST",
      path: `/companion/v1/devices/${devC.device_id}/revoke`,
      headers: { authorization: `Bearer ${devB.token}` },
    });
    expect(revokeC.status).toBe(200);
    await streamC.closed;
    expect(h.gateway.activeConnectionsForDevice(devC.device_id).total).toBe(0);

    activeStreams.get("stream-c")?.write("event: leak\ndata: after-revoke\n\n");
    activeStreams
      .get("stream-b")
      ?.write("event: ok\ndata: peer-still-alive-2\n\n");
    await vi.waitFor(() => {
      expect(streamB.received.join("")).toContain("peer-still-alive-2");
    });
    expect(streamC.received.join("")).not.toContain("after-revoke");

    // Path 3: revokeAllDevices closes BOTH remaining devices' Herdr SSE streams immediately.
    const devD = await pairOne(h);
    const streamD = await openHerdrSse(h.port, devD.token, "stream-d");
    expect(streamD.status).toBe(200);

    expect(h.pairing.revokeAllDevices()).toBe(2);
    await Promise.all([streamB.closed, streamD.closed]);
    expect(h.gateway.activeConnectionsCount()).toBe(0);

    activeStreams
      .get("stream-b")
      ?.write("event: leak\ndata: after-revoke-all\n\n");
    activeStreams
      .get("stream-d")
      ?.write("event: leak\ndata: after-revoke-all\n\n");
    expect(streamB.received.join("")).not.toContain("after-revoke-all");
    expect(streamD.received.join("")).not.toContain("after-revoke-all");

    streamA.close();
    streamB.close();
    streamC.close();
    streamD.close();
  });

  it("sanitizes query secrets and raw error messages across request_error, ws_upgrade_error, ws_proxy_error, and proxy_error logs", async () => {
    const capturedLogs: {
      readonly level: string;
      readonly event: string;
      readonly fields: Record<string, unknown>;
    }[] = [];
    const capturingLog: Logger = {
      info: (event, fields = {}) =>
        capturedLogs.push({ level: "info", event, fields }),
      warn: (event, fields = {}) =>
        capturedLogs.push({ level: "warn", event, fields }),
      error: (event, fields = {}) =>
        capturedLogs.push({ level: "error", event, fields }),
    };

    const rawMsgMarker = "secret-msg-marker-xyz";
    const fakeHerdrBridge = {
      running: () => true,
      handleDelegatedHttpRequest: async () => {
        throw Object.assign(new Error(`herdr http boom ${rawMsgMarker}`), {
          code: "E_HERDR_HTTP",
        });
      },
      handleDelegatedUpgrade: () => {
        throw Object.assign(new Error(`herdr upgrade boom ${rawMsgMarker}`), {
          code: "E_HERDR_UPGRADE",
        });
      },
    } as unknown as HerdrCoreLocalBridge;

    const closedServer = net.createServer();
    const failingUpstreamPort = await new Promise<number>((resolve) => {
      closedServer.listen(0, "127.0.0.1", () => {
        const port = (closedServer.address() as AddressInfo).port;
        closedServer.close(() => resolve(port));
      });
    });

    const h = await createHarness({
      tls: false,
      log: capturingLog,
      getHerdrCoreBridge: () => fakeHerdrBridge,
      teamhubUrlOverride: `http://127.0.0.1:${failingUpstreamPort}`,
      documentRuntimeUrlOverride: `http://127.0.0.1:${failingUpstreamPort}`,
    });
    const paired = await pairOne(h);

    const sendUpgrade = (port: number, upgradeUrl: string, token: string) =>
      new Promise<string>((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(
            [
              `GET ${upgradeUrl} HTTP/1.1`,
              `Host: 127.0.0.1:${port}`,
              "Connection: Upgrade",
              "Upgrade: websocket",
              "Sec-WebSocket-Version: 13",
              "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
              `Authorization: Bearer ${token}`,
              "",
              "",
            ].join("\r\n"),
          );
        });
        let raw = "";
        socket.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
        });
        socket.once("close", () => resolve(raw));
        socket.once("error", reject);
      });

    // 1. companion.request_error
    const reqErrRes = await requestRaw({
      tls: false,
      port: h.port,
      path: "/companion/v1/herdr-core/status?token=dummy-secret-tok&access_token=dummy-rtc-tok",
      headers: { authorization: `Bearer ${paired.token}` },
    });
    expect(reqErrRes.status).toBe(500);

    // 2. companion.ws_upgrade_error
    const wsUpgradeErrRes = await sendUpgrade(
      h.port,
      "/companion/v1/herdr-core/attach?token=dummy-secret-tok&access_token=dummy-rtc-tok",
      paired.token,
    );
    expect(wsUpgradeErrRes).toContain("400 Bad Request");

    // Intercept upstream requests to failingUpstreamPort so we inject a raw
    // error message marker into both companion.ws_proxy_error and companion.proxy_error.
    const realHttpRequest = http.request.bind(http);
    const httpSpy = vi
      .spyOn(http, "request")
      .mockImplementation((...args: Parameters<typeof http.request>) => {
        const first = args[0];
        const targetPort =
          first && typeof first === "object" && "port" in first
            ? Number((first as http.RequestOptions).port)
            : undefined;
        if (targetPort === failingUpstreamPort) {
          const fakeUpstreamReq = new PassThrough();
          process.nextTick(() => {
            fakeUpstreamReq.emit(
              "error",
              Object.assign(new Error(`upstream boom ${rawMsgMarker}`), {
                code: "E_UPSTREAM_FAIL",
              }),
            );
          });
          return fakeUpstreamReq as unknown as http.ClientRequest;
        }
        return realHttpRequest(...args);
      });

    try {
      // 3. companion.ws_proxy_error
      const wsProxyErrRes = await sendUpgrade(
        h.port,
        "/document-collaboration/doc-2?token=dummy-secret-tok&access_token=dummy-rtc-tok",
        paired.token,
      );
      expect(wsProxyErrRes).toContain("502 Bad Gateway");

      // 4. companion.proxy_error
      const httpProxyErrRes = await requestRaw({
        tls: false,
        port: h.port,
        path: "/v0/me?token=dummy-secret-tok&access_token=dummy-rtc-tok",
        headers: { authorization: `Bearer ${paired.token}` },
      });
      expect(httpProxyErrRes.status).toBe(502);
    } finally {
      httpSpy.mockRestore();
    }

    const expectedEvents: readonly {
      readonly event: string;
      readonly path: string;
      readonly errorCode: string;
    }[] = [
      {
        event: "companion.request_error",
        path: "/companion/v1/herdr-core/status",
        errorCode: "E_HERDR_HTTP",
      },
      {
        event: "companion.ws_upgrade_error",
        path: "/companion/v1/herdr-core/attach",
        errorCode: "E_HERDR_UPGRADE",
      },
      {
        event: "companion.ws_proxy_error",
        path: "/document-collaboration/doc-2",
        errorCode: "E_UPSTREAM_FAIL",
      },
      {
        event: "companion.proxy_error",
        path: "/v0/me",
        errorCode: "E_UPSTREAM_FAIL",
      },
    ];

    for (const expected of expectedEvents) {
      const entry = capturedLogs.find((item) => item.event === expected.event);
      expect(entry, expected.event).toBeDefined();
      expect(entry?.fields.path).toBe(expected.path);
      expect(entry?.fields.error_code).toBe(expected.errorCode);
      expect(entry?.fields.error).toBeUndefined();
    }

    const serializedLogs = JSON.stringify(capturedLogs);
    expect(serializedLogs).not.toContain("dummy-secret-tok");
    expect(serializedLogs).not.toContain("dummy-rtc-tok");
    expect(serializedLogs).not.toContain(rawMsgMarker);
  });

  it("permits configured manual virtual LAN hosts on Host validation, exposes only auto-discovered vpn addresses in unauthenticated /companion/v1/info, and rejects unconfigured hosts", async () => {
    const h = await createHarness({
      tls: false,
      getAddresses: () => ({
        lan: ["192.168.1.25"],
        tailscale: ["100.64.0.9", "mac-mini.tail123.ts.net"],
        autoTailscale: ["100.64.0.9"],
        vpn: ["10.126.126.2", "10.126.126.9", "studio.easytier.local"],
        autoVpn: ["10.126.126.2"],
        allIps: [
          "127.0.0.1",
          "::1",
          "192.168.1.25",
          "100.64.0.9",
          "10.126.126.2",
        ],
      }),
      getManualVirtualNetHosts: () => [
        "10.126.126.9",
        "studio.easytier.local",
        "mac-mini.tail123.ts.net",
      ],
    });

    for (const allowedHost of [
      `10.126.126.9:${h.port}`,
      `studio.easytier.local:${h.port}`,
    ]) {
      const res = await requestRaw({
        tls: false,
        port: h.port,
        path: "/companion/v1/info",
        headers: { host: allowedHost },
      });
      expect(res.status, `manual host ${allowedHost} should pass`).toBe(200);
      expect(JSON.parse(res.body).addresses).toEqual({
        lan: ["192.168.1.25"],
        tailscale: ["100.64.0.9"],
        vpn: ["10.126.126.2"],
      });
      expect(res.body).not.toContain("10.126.126.9");
      expect(res.body).not.toContain("studio.easytier.local");
      expect(res.body).not.toContain("mac-mini.tail123.ts.net");
    }

    // When ONLY manual virtual LAN hosts exist (no auto-discovered VPN interface),
    // unauthenticated /companion/v1/info omits vpn completely without leaking manual entries.
    const manualOnly = await createHarness({
      tls: false,
      getAddresses: () => ({
        lan: ["192.168.1.25"],
        tailscale: ["100.64.0.9"],
        vpn: ["10.126.126.9", "studio.easytier.local"],
        allIps: ["127.0.0.1", "::1", "192.168.1.25", "100.64.0.9"],
      }),
      getManualVirtualNetHosts: () => ["10.126.126.9", "studio.easytier.local"],
    });
    const manualOnlyRes = await requestRaw({
      tls: false,
      port: manualOnly.port,
      path: "/companion/v1/info",
      headers: { host: `studio.easytier.local:${manualOnly.port}` },
    });
    expect(manualOnlyRes.status).toBe(200);
    expect(JSON.parse(manualOnlyRes.body).addresses).toEqual({
      lan: ["192.168.1.25"],
      tailscale: ["100.64.0.9"],
    });
    expect(manualOnlyRes.body).not.toContain("studio.easytier.local");
    expect(manualOnlyRes.body).not.toContain("10.126.126.9");

    for (const rejectedHost of [
      `unconfigured.easytier.local:${h.port}`,
      `192.168.99.99:${h.port}`,
      `10.126.126.88:${h.port}`,
    ]) {
      const denied = await requestRaw({
        tls: false,
        port: h.port,
        path: "/companion/v1/info",
        headers: { host: rejectedHost },
      });
      expect(denied.status, `host ${rejectedHost} must be rejected`).toBe(403);
      expect(JSON.parse(denied.body)).toMatchObject({
        error: { code: "INVALID_HOST" },
      });
    }
  });
});
