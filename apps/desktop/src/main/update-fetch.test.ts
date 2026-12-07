import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import tls from "node:tls";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_UPDATE_IDLE_TIMEOUT_MS,
  createUpdateTransportFetch,
  updateFetch,
  type UpdateFetchResponseInfo,
} from "./update-fetch.js";

const servers: (http.Server | net.Server)[] = [];
const openSockets = new Set<net.Socket>();
const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;
const savedProxyEnv = new Map<string, string | undefined>();

const serve = async (handler: http.RequestListener): Promise<string> => {
  const server = http.createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

// Like the updater's download: a sink slower than the network, so the body
// is paused by backpressure when the server closes the connection.
const slowRead = async (response: Response): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  await pipeline(
    Readable.fromWeb(response.body as never),
    new Writable({
      highWaterMark: 1,
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(chunk);
        setTimeout(callback, 1);
      },
    }),
  );
  return Buffer.concat(chunks);
};

beforeEach(() => {
  savedProxyEnv.clear();
  for (const key of PROXY_ENV_KEYS) {
    savedProxyEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  vi.stubGlobal("fetch", () => {
    throw new Error("updateFetch must not use the global fetch");
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const [key, value] of savedProxyEnv.entries()) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedProxyEnv.clear();
  for (const sock of openSockets) sock.destroy();
  openSockets.clear();
  for (const server of servers.splice(0)) {
    if ("closeAllConnections" in server) {
      server.closeAllConnections();
    }
    await new Promise((resolve) => server.close(resolve));
  }
});

describe("updateFetch", () => {
  it("reads a whole body the server closes right after sending while the reader lags", async () => {
    // The undici in Electron's Node threw an uncaught assert(!this.paused)
    // here, from the socket's 'end' event.
    for (const size of [200_000, 1_000_000]) {
      const body = randomBytes(size);
      const url = await serve((_request, response) => {
        response.writeHead(200, {
          "content-length": size,
          connection: "close",
        });
        response.end(body);
      });
      for (let i = 0; i < 3; i++) {
        const response = await updateFetch(new URL(`${url}/package`));
        expect(response.status).toBe(200);
        expect((await slowRead(response)).equals(body)).toBe(true);
      }
    }
  });

  it("follows redirects to another host, as GitHub sends release files", async () => {
    const assets = await serve((request, response) => {
      if (request.url === "/asset") {
        response.writeHead(302, { location: "/signed/asset" });
        response.end();
        return;
      }
      response.end(`served ${request.url}`);
    });
    const releases = await serve((_request, response) => {
      response.writeHead(302, { location: `${assets}/asset` });
      response.end("redirecting");
    });
    const response = await updateFetch(new URL(`${releases}/download/x`));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("served /signed/asset");
  });

  it("fails the body, not the process, when the connection drops mid-body", async () => {
    const url = await serve((_request, response) => {
      response.writeHead(200, {
        "content-length": 1_000_000,
        connection: "close",
      });
      response.write(randomBytes(100_000), () => response.socket?.destroy());
    });
    const response = await updateFetch(new URL(`${url}/package`));
    await expect(slowRead(response)).rejects.toThrow();
  });

  it("returns other statuses without a body", async () => {
    const url = await serve((_request, response) => {
      response.writeHead(404);
      response.end("missing");
    });
    const response = await updateFetch(new URL(`${url}/manifest.json`));
    expect(response.status).toBe(404);
    expect(response.ok).toBe(false);
    expect(response.body).toBeNull();
  });

  it("gives up on a redirect loop", async () => {
    const url = await serve((_request, response) => {
      response.writeHead(302, { location: "/again" });
      response.end();
    });
    await expect(updateFetch(new URL(`${url}/package`))).rejects.toThrow(
      "/package redirected too many times",
    );
  });

  it("refuses protocols other than http and https", async () => {
    await expect(updateFetch(new URL("file:///etc/hosts"))).rejects.toThrow(
      "Unsupported protocol file:",
    );
  });

  it("refuses HTTPS downgrade redirects, embedded credentials, and honors AbortSignal", async () => {
    await expect(
      updateFetch(new URL("https://user:pass@releases.example.com/app.tar.gz")),
    ).rejects.toThrow("Refusing update URL with embedded credentials");

    // Redirect from an HTTP server to a credentialed URL is also blocked.
    const credRedirect = await serve((_req, res) => {
      res.writeHead(302, {
        location: "https://user:secret@releases.example.com/pkg",
      });
      res.end();
    });
    await expect(updateFetch(new URL(`${credRedirect}/pkg`))).rejects.toThrow(
      "Refusing update URL with embedded credentials",
    );

    // HTTPS -> HTTP downgrade redirect is refused.
    const httpsSpy = vi.spyOn(https, "get").mockImplementation(((
      _url: unknown,
      _opts: unknown,
      cb: unknown,
    ) => {
      const req = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      });
      const res = Object.assign(new EventEmitter(), {
        statusCode: 302,
        headers: { location: "http://127.0.0.1:9999/downgrade" },
        destroy: vi.fn(),
      });
      queueMicrotask(() => (cb as (r: unknown) => void)(res));
      return req;
    }) as never);
    try {
      await expect(
        updateFetch(new URL("https://releases.example.com/manifest.json")),
      ).rejects.toThrow("Refusing HTTPS downgrade redirect to http:");
    } finally {
      httpsSpy.mockRestore();
    }

    // AbortSignal aborts an in-flight stalled request cleanly.
    const stalled = await serve((_req, _res) => {
      // Intentionally never respond.
    });
    const controller = new AbortController();
    const pending = updateFetch(new URL(`${stalled}/stalled`), {
      signal: controller.signal,
    });
    controller.abort(new Error("stop update"));
    await expect(pending).rejects.toThrow(/stop update|Aborted/);
  });

  it("forwards content-length headers and blocks SSRF redirects from public HTTPS origins to private/loopback hosts", async () => {
    const url = await serve((_req, res) => {
      res.writeHead(200, {
        "content-length": "5",
        "content-type": "application/json",
      });
      res.end("hello");
    });
    const okRes = await updateFetch(new URL(`${url}/manifest.json`));
    expect(okRes.headers.get("content-length")).toBe("5");
    expect(okRes.headers.get("content-type")).toBe("application/json");
    expect(await okRes.text()).toBe("hello");

    for (const restrictedTarget of [
      "https://127.0.0.1:8443/secret",
      "https://169.254.169.254/latest/meta-data/",
      "https://[::ffff:127.0.0.1]/secret",
    ]) {
      const httpsSpy = vi.spyOn(https, "get").mockImplementation(((
        _url: unknown,
        _opts: unknown,
        cb: unknown,
      ) => {
        const req = Object.assign(new EventEmitter(), {
          setTimeout: vi.fn(),
          destroy: vi.fn(),
        });
        const res = Object.assign(new EventEmitter(), {
          statusCode: 302,
          headers: { location: restrictedTarget },
          destroy: vi.fn(),
        });
        queueMicrotask(() => (cb as (r: unknown) => void)(res));
        return req;
      }) as never);
      try {
        await expect(
          updateFetch(new URL("https://releases.example.com/manifest.json")),
        ).rejects.toThrow("Refusing update redirect to restricted host");
      } finally {
        httpsSpy.mockRestore();
      }
    }
  });

  it("forwards allowlisted Range headers across redirects, copies content-range/accept-ranges, and enforces idleTimeoutMs", async () => {
    expect(DEFAULT_UPDATE_IDLE_TIMEOUT_MS).toBe(90_000);
    const seenRanges: (string | undefined)[] = [];
    const seenAuth: (string | undefined)[] = [];
    const payload = Buffer.from("0123456789abcdef");
    const target = await serve((req, res) => {
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/asset" });
        res.end();
        return;
      }
      seenRanges.push(req.headers.range);
      seenAuth.push(req.headers.authorization);
      if (req.headers.range === "bytes=6-") {
        const slice = payload.subarray(6);
        res.writeHead(206, {
          "accept-ranges": "bytes",
          "content-range": `bytes 6-${payload.length - 1}/${payload.length}`,
          "content-length": String(slice.length),
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, { "content-length": String(payload.length) });
      res.end(payload);
    });

    const partial = await updateFetch(new URL(`${target}/redirect`), {
      headers: {
        Range: "bytes=6-",
        Authorization: "Bearer must-not-forward",
      },
    });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("accept-ranges")).toBe("bytes");
    expect(partial.headers.get("content-range")).toBe("bytes 6-15/16");
    expect(await partial.text()).toBe("6789abcdef");
    expect(seenRanges).toEqual(["bytes=6-"]);
    expect(seenAuth).toEqual([undefined]);

    await expect(
      updateFetch(new URL(`${target}/asset`), {
        headers: { range: "bytes=0-\r\nX-Injected: 1" },
      }),
    ).rejects.toThrow("Invalid update request header range");

    const stalled = await serve((_req, _res) => {
      // Intentionally hang without writing headers.
    });
    await expect(
      updateFetch(new URL(`${stalled}/hang`), { idleTimeoutMs: 60 }),
    ).rejects.toThrow("/hang timed out");
  });

  it("routes HTTP via env proxy with NO_PROXY bypass, tunnels HTTPS via HTTP CONNECT, and falls back from dead proxy to DIRECT", async () => {
    const proxiedPaths: string[] = [];
    const proxyAuths: (string | undefined)[] = [];
    const httpTarget = await serve((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`direct:${req.url}`);
    });
    const proxyServer = http.createServer((req, res) => {
      proxiedPaths.push(req.url ?? "");
      proxyAuths.push(req.headers["proxy-authorization"]);
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`via-proxy:${req.url}`);
    });
    const connectAuthorities: string[] = [];
    const connectAuths: (string | undefined)[] = [];
    proxyServer.on("connect", (req, clientSocket) => {
      const sock = clientSocket as net.Socket;
      openSockets.add(sock);
      sock.once("close", () => openSockets.delete(sock));
      connectAuthorities.push(req.url ?? "");
      connectAuths.push(req.headers["proxy-authorization"]);
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      sock.once("data", (raw) => {
        const text = raw.toString("utf8");
        const body = text.startsWith("GET /pkg")
          ? "tunneled-https-body"
          : "unexpected";
        sock.end(
          `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`,
        );
      });
    });
    servers.push(proxyServer);
    await new Promise<void>((resolve) =>
      proxyServer.listen(0, "127.0.0.1", resolve),
    );
    const proxyPort = (proxyServer.address() as AddressInfo).port;

    // 1. Explicit HTTP_PROXY with Basic auth.
    const proxied = await updateFetch(new URL(`${httpTarget}/release`), {
      env: { HTTP_PROXY: `http://alice:s3cr3t@127.0.0.1:${proxyPort}` },
    });
    expect(await proxied.text()).toBe(`via-proxy:${httpTarget}/release`);
    expect(proxiedPaths).toEqual([`${httpTarget}/release`]);
    expect(proxyAuths).toEqual([
      `Basic ${Buffer.from("alice:s3cr3t").toString("base64")}`,
    ]);

    // 2. NO_PROXY bypass goes direct.
    const bypassed = await updateFetch(new URL(`${httpTarget}/bypass`), {
      env: {
        HTTP_PROXY: `http://127.0.0.1:${proxyPort}`,
        NO_PROXY: "example.com, 127.0.0.1",
      },
    });
    expect(await bypassed.text()).toBe("direct:/bypass");

    // 3. HTTPS CONNECT tunnel sends target authority & verifies TLS options.
    const tlsOptionsSeen: Array<{
      servername?: string;
      rejectUnauthorized?: boolean;
    }> = [];
    const tlsSpy = vi.spyOn(tls, "connect").mockImplementation(((
      options: tls.ConnectionOptions,
    ) => {
      tlsOptionsSeen.push({
        servername: options.servername,
        rejectUnauthorized: options.rejectUnauthorized,
      });
      return options.socket as tls.TLSSocket;
    }) as never);
    try {
      const tunneled = await updateFetch(
        new URL("https://releases.example.com/pkg"),
        {
          env: { HTTPS_PROXY: `http://bob:pw@127.0.0.1:${proxyPort}` },
        },
      );
      expect(tunneled.status).toBe(200);
      expect(await tunneled.text()).toBe("tunneled-https-body");
      expect(connectAuthorities).toEqual(["releases.example.com:443"]);
      expect(connectAuths).toEqual([
        `Basic ${Buffer.from("bob:pw").toString("base64")}`,
      ]);
      expect(tlsOptionsSeen).toEqual([
        { servername: "releases.example.com", rejectUnauthorized: true },
      ]);
    } finally {
      tlsSpy.mockRestore();
    }

    // 4. PAC chain falls back to DIRECT when first proxy refuses connection.
    const deadServer = net.createServer();
    await new Promise<void>((resolve) =>
      deadServer.listen(0, "127.0.0.1", resolve),
    );
    const deadPort = (deadServer.address() as AddressInfo).port;
    await new Promise<void>((resolve) => deadServer.close(() => resolve()));
    const fallback = await updateFetch(new URL(`${httpTarget}/fallback`), {
      resolveProxy: async () => `PROXY 127.0.0.1:${deadPort}; DIRECT`,
    });
    expect(await fallback.text()).toBe("direct:/fallback");
  });

  it("re-resolves proxy on every redirect hop and still refuses SSRF redirects behind a proxy", async () => {
    const resolvedUrls: string[] = [];
    const finalServer = await serve((req, res) => {
      res.writeHead(200);
      res.end(`final:${req.url}`);
    });
    const hopServer = await serve((_req, res) => {
      res.writeHead(302, { location: `${finalServer}/bin` });
      res.end();
    });
    const hopRes = await updateFetch(new URL(`${hopServer}/start`), {
      resolveProxy: async (rawUrl) => {
        resolvedUrls.push(rawUrl);
        return "DIRECT";
      },
    });
    expect(await hopRes.text()).toBe("final:/bin");
    expect(resolvedUrls).toEqual([`${hopServer}/start`, `${finalServer}/bin`]);

    // Proxy serving a 302 from public HTTPS origin to loopback target is blocked.
    const ssrfProxy = http.createServer();
    ssrfProxy.on("connect", (_req, clientSocket) => {
      const sock = clientSocket as net.Socket;
      openSockets.add(sock);
      sock.once("close", () => openSockets.delete(sock));
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      sock.once("data", () => {
        sock.end(
          "HTTP/1.1 302 Found\r\nLocation: https://127.0.0.1:8443/internal\r\nConnection: close\r\n\r\n",
        );
      });
    });
    servers.push(ssrfProxy);
    await new Promise<void>((resolve) =>
      ssrfProxy.listen(0, "127.0.0.1", resolve),
    );
    const ssrfProxyPort = (ssrfProxy.address() as AddressInfo).port;
    const tlsSpy = vi
      .spyOn(tls, "connect")
      .mockImplementation(
        ((options: tls.ConnectionOptions) =>
          options.socket as tls.TLSSocket) as never,
      );
    try {
      await expect(
        updateFetch(new URL("https://releases.example.com/start"), {
          resolveProxy: async () => `PROXY 127.0.0.1:${ssrfProxyPort}`,
        }),
      ).rejects.toThrow("Refusing update redirect to restricted host");
    } finally {
      tlsSpy.mockRestore();
    }
  });

  it("tunnels requests over RFC 1928 SOCKS5 CONNECT", async () => {
    const target = await serve((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`socks-ok:${req.url}`);
    });
    const targetUrl = new URL(`${target}/payload`);
    const seenCommands: number[] = [];
    let relayedBytes = 0;

    const socksServer = net.createServer((client) => {
      openSockets.add(client);
      client.once("close", () => openSockets.delete(client));
      let stage: "greeting" | "request" | "piped" = "greeting";
      let buf = Buffer.alloc(0);
      client.on("data", (chunk: Buffer) => {
        if (stage === "piped") {
          relayedBytes += chunk.length;
          return;
        }
        buf = Buffer.concat([buf, chunk]);
        if (stage === "greeting" && buf.length >= 3) {
          expect(buf[0]).toBe(0x05);
          expect(buf[1]).toBe(0x01);
          expect(buf[2]).toBe(0x00);
          buf = buf.subarray(3);
          stage = "request";
          client.write(Buffer.from([0x05, 0x00]));
        }
        if (stage === "request" && buf.length >= 10) {
          expect(buf[0]).toBe(0x05);
          seenCommands.push(buf[1]!);
          const atyp = buf[3];
          expect(atyp).toBe(0x01);
          const host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          const port = buf.readUInt16BE(8);
          const extra = buf.subarray(10);
          stage = "piped";
          const upstream = net.connect({ host, port }, () => {
            openSockets.add(upstream);
            upstream.once("close", () => openSockets.delete(upstream));
            client.write(
              Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]),
            );
            if (extra.length > 0) {
              relayedBytes += extra.length;
              upstream.write(extra);
            }
            client.pipe(upstream);
            upstream.pipe(client);
          });
          upstream.on("error", () => client.destroy());
          client.on("error", () => upstream.destroy());
        }
      });
    });
    servers.push(socksServer);
    await new Promise<void>((resolve) =>
      socksServer.listen(0, "127.0.0.1", resolve),
    );
    const socksPort = (socksServer.address() as AddressInfo).port;

    const response = await updateFetch(targetUrl, {
      resolveProxy: async () => `SOCKS5 127.0.0.1:${socksPort}`,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("socks-ok:/payload");
    expect(seenCommands).toEqual([0x01]);
    expect(relayedBytes).toBeGreaterThan(0);
  });

  it("createUpdateTransportFetch returns manual 3xx responses, reports response metadata, and applies login-shell proxy", async () => {
    const targetUrl = await serve((request, response) => {
      if (request.url === "/manifest") {
        response.writeHead(302, {
          location: "/release-assets/manifest.json",
        });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    const proxyRequests: string[] = [];
    const proxyUrl = await serve((request, response) => {
      proxyRequests.push(request.url ?? "");
      const forwarded = new URL(request.url ?? "");
      const upstream = http.request(
        {
          hostname: forwarded.hostname,
          port: forwarded.port,
          path: `${forwarded.pathname}${forwarded.search}`,
          method: request.method,
          headers: request.headers,
        },
        (upstreamResponse) => {
          response.writeHead(
            upstreamResponse.statusCode ?? 502,
            upstreamResponse.headers,
          );
          upstreamResponse.pipe(response);
        },
      );
      request.pipe(upstream);
    });

    const observed: UpdateFetchResponseInfo[] = [];
    const transportFetch = createUpdateTransportFetch({
      loginShellEnv: Promise.resolve({ HTTP_PROXY: proxyUrl }),
      resolveProxy: async () => "DIRECT",
      onResponse: (info) => observed.push(info),
    });

    const redirectResponse = await transportFetch(`${targetUrl}/manifest`, {
      redirect: "manual",
    });
    expect(redirectResponse.status).toBe(302);
    expect(redirectResponse.headers.get("location")).toBe(
      "/release-assets/manifest.json",
    );
    expect(proxyRequests).toEqual([`${targetUrl}/manifest`]);
    expect(observed).toEqual([
      {
        url: `${targetUrl}/manifest`,
        finalUrl: `${targetUrl}/manifest`,
        status: 302,
        redirectCount: 0,
      },
    ]);

    const finalResponse = await transportFetch(
      `${targetUrl}/release-assets/manifest.json`,
      { redirect: "manual" },
    );
    expect(finalResponse.status).toBe(200);
    expect(await finalResponse.json()).toEqual({ ok: true });
    expect(observed.at(-1)).toEqual({
      url: `${targetUrl}/release-assets/manifest.json`,
      finalUrl: `${targetUrl}/release-assets/manifest.json`,
      status: 200,
      redirectCount: 0,
    });
  });
});
