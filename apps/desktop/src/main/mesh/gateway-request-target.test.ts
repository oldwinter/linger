import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { TailscaleMeshGateway } from "./gateway.js";
import { MeshInviteManager } from "./invite.js";

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
});

describe("TailscaleMeshGateway RFC 9112 request target hardening (#1762)", () => {
  it("rejects absolute-form and non-origin-form HTTP and WebSocket request targets before proxying", async () => {
    let upstreamHits = 0;
    const upstream = http.createServer((_req, res) => {
      upstreamHits += 1;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ upstream_reached: true }));
    });
    upstream.on("upgrade", (_req, socket) => {
      upstreamHits += 1;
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
      invites: new MeshInviteManager(),
      mintSession: async () => undefined,
    });
    const port = await gateway.start();
    cleanups.push(() => gateway.stop());

    const sendRawSocket = (rawRequest: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(rawRequest);
        });
        socket.on("data", (chunk) =>
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
        );
        socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        socket.on("close", () =>
          resolve(Buffer.concat(chunks).toString("utf8")),
        );
        socket.on("error", reject);
      });

    // Absolute-form HTTP requests targeting /v0/local/* and protocol-relative targets must fail closed with 400.
    for (const rawReq of [
      `POST http://127.0.0.1:${port}/v0/local/identity HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}`,
      `GET http://127.0.0.1:${port}/v0/local/airgap HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      `GET //127.0.0.1/v0/local/identity HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      `OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
    ]) {
      const response = await sendRawSocket(rawReq);
      expect(response, rawReq).toMatch(/^HTTP\/1\.1 400 /u);
      expect(response, rawReq).toContain("INVALID_REQUEST_TARGET");
    }

    // Origin-form /v0/local/* must still be rejected with 403 MESH_PATH_FORBIDDEN.
    const originLocal = await sendRawSocket(
      `POST /v0/local/identity HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\nContent-Length: 2\r\n\r\n{}`,
    );
    expect(originLocal).toMatch(/^HTTP\/1\.1 403 /u);
    expect(originLocal).toContain("MESH_PATH_FORBIDDEN");

    // Absolute-form, protocol-relative, and origin-form /v0/local/* WebSocket upgrades must all fail closed.
    for (const upgradeReq of [
      `GET http://127.0.0.1:${port}/v0/local/airgap HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
      `GET //127.0.0.1/v0/local/airgap HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
      `GET /v0/local/airgap HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    ]) {
      const response = await sendRawSocket(upgradeReq);
      expect(response, upgradeReq).toMatch(/^HTTP\/1\.1 (?:400|403) /u);
    }

    expect(upstreamHits).toBe(0);
  });

  it("blocks percent-encoded delimiter, double-encoded, and dot-segment bypasses of /v0/local/* (#2605)", async () => {
    const upstreamPaths: string[] = [];
    const upstream = http.createServer((req, res) => {
      upstreamPaths.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    upstream.on("upgrade", (req, socket) => {
      upstreamPaths.push(`UPGRADE:${req.url ?? ""}`);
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
      invites: new MeshInviteManager(),
      mintSession: async () => undefined,
    });
    const port = await gateway.start();
    cleanups.push(() => gateway.stop());

    const sendRawSocket = (rawRequest: string): Promise<string> =>
      new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        const socket = net.connect(port, "127.0.0.1", () => {
          socket.write(rawRequest);
        });
        socket.on("data", (chunk) =>
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk),
        );
        socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        socket.on("close", () =>
          resolve(Buffer.concat(chunks).toString("utf8")),
        );
        socket.on("error", reject);
      });

    for (const bypassPath of [
      "/v0/local/account",
      "/V0/LOCAL/account",
      "/a%23/../v0/local/account",
      "/a%3f/../v0/local/account",
      "/a%2F..%2Fv0/local/account",
      "/v0%2flocal/account",
      "/v0%5clocal/account",
      "/%2e%2e/v0/local/account",
      "/a%2523/../v0/local/account",
      "/a%253f/../v0/local/account",
      "/%760/local/account",
      "/%25760/local/account",
      "/%2525252525760/local/account",
      "/foo/../v0/local/account",
      "/v0/./local/account",
      "/v0//local/account",
      "/v0/local%ZZ",
    ]) {
      const response = await sendRawSocket(
        `GET ${bypassPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
      expect(response, bypassPath).toMatch(/^HTTP\/1\.1 403 /u);
      expect(response, bypassPath).toContain("MESH_PATH_FORBIDDEN");
    }

    for (const upgradeBypass of [
      "/a%23/../v0/local/airgap",
      "/a%3f/../v0/local/airgap",
      "/%25760/local/airgap",
    ]) {
      const response = await sendRawSocket(
        `GET ${upgradeBypass} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
      );
      expect(response, upgradeBypass).toMatch(/^HTTP\/1\.1 403 /u);
    }

    expect(upstreamPaths).toEqual([]);

    // Legitimate non-local routes (including encoded characters in query params and spaces/literal % in paths) continue working.
    for (const safePath of [
      "/v0/rooms/room-1?next=/v0/local/account&filter=a%2Fb%3Fc%23d",
      "/v0/files/100%25%20done.txt",
      "/v0/local-arena/debates",
    ]) {
      const response = await sendRawSocket(
        `GET ${safePath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
      );
      expect(response, safePath).toMatch(/^HTTP\/1\.1 200 /u);
    }
    expect(upstreamPaths).toHaveLength(3);
  });
});
