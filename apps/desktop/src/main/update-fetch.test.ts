import { randomBytes } from "node:crypto";
import dns from "node:dns";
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
  createSafeDirectLookup,
  createUpdateTransportFetch,
  isRestrictedResolvedIp,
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
        const response = await updateFetch(new URL(`${url}/package`), {
          allowLocal: true,
        });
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
    const response = await updateFetch(new URL(`${releases}/download/x`), {
      allowLocal: true,
    });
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
    const response = await updateFetch(new URL(`${url}/package`), {
      allowLocal: true,
    });
    await expect(slowRead(response)).rejects.toThrow();
  });

  it("returns other statuses without a body", async () => {
    const url = await serve((_request, response) => {
      response.writeHead(404);
      response.end("missing");
    });
    const response = await updateFetch(new URL(`${url}/manifest.json`), {
      allowLocal: true,
    });
    expect(response.status).toBe(404);
    expect(response.ok).toBe(false);
    expect(response.body).toBeNull();
  });

  it("gives up on a redirect loop", async () => {
    const url = await serve((_request, response) => {
      response.writeHead(302, { location: "/again" });
      response.end();
    });
    await expect(
      updateFetch(new URL(`${url}/package`), { allowLocal: true }),
    ).rejects.toThrow("/package redirected too many times");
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
    await expect(
      updateFetch(new URL(`${credRedirect}/pkg`), { allowLocal: true }),
    ).rejects.toThrow("Refusing update URL with embedded credentials");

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
      allowLocal: true,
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
    const okRes = await updateFetch(new URL(`${url}/manifest.json`), {
      allowLocal: true,
    });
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
      allowLocal: true,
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
        allowLocal: true,
      }),
    ).rejects.toThrow("Invalid update request header range");

    const stalled = await serve((_req, _res) => {
      // Intentionally hang without writing headers.
    });
    await expect(
      updateFetch(new URL(`${stalled}/hang`), {
        idleTimeoutMs: 60,
        allowLocal: true,
      }),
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
      allowLocal: true,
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
      allowLocal: true,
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
      allowLocal: true,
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
      allowLocal: true,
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
      allowLocal: true,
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
      allowLocal: true,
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

  it("verifies HTTPS proxy TLS identity against proxy host (not target headers.host) and verifies IP-literal proxy/tunnel targets against their IP", async () => {
    const fakeCert = {} as tls.DetailedPeerCertificate;

    // 1. Domain HTTPS proxy for CONNECT uses proxy host as TLS servername, not target host.
    const connectOptsSeen: https.RequestOptions[] = [];
    const httpsRequestSpy = vi.spyOn(https, "request").mockImplementation(((
      options: https.RequestOptions,
    ) => {
      connectOptsSeen.push(options);
      const req = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn(),
        destroy: vi.fn(),
        end: () => {
          queueMicrotask(() => {
            req.emit("error", new Error("stop-after-inspect"));
          });
        },
      });
      return req;
    }) as never);
    try {
      await expect(
        updateFetch(new URL("https://releases.example.com/pkg"), {
          env: { HTTPS_PROXY: "https://proxy.corp.example:8443" },
        }),
      ).rejects.toThrow("stop-after-inspect");
      expect(connectOptsSeen).toHaveLength(1);
      expect(connectOptsSeen[0]).toMatchObject({
        host: "proxy.corp.example",
        port: 8443,
        method: "CONNECT",
        path: "releases.example.com:443",
        servername: "proxy.corp.example",
        rejectUnauthorized: true,
      });
      expect(
        (connectOptsSeen[0]?.headers as Record<string, string>)?.host,
      ).toBe("releases.example.com:443");

      // 2. IP-literal HTTPS proxy for CONNECT suppresses target SNI and checks proxy IP identity.
      connectOptsSeen.length = 0;
      await expect(
        updateFetch(new URL("https://releases.example.com/pkg"), {
          env: { HTTPS_PROXY: "https://198.51.100.10:8443" },
        }),
      ).rejects.toThrow("stop-after-inspect");
      expect(connectOptsSeen).toHaveLength(1);
      expect(connectOptsSeen[0]?.servername).toBe("");
      expect(typeof connectOptsSeen[0]?.checkServerIdentity).toBe("function");
      const checkIdentitySpy = vi
        .spyOn(tls, "checkServerIdentity")
        .mockReturnValue(undefined);
      try {
        connectOptsSeen[0]!.checkServerIdentity!("localhost", fakeCert);
        expect(checkIdentitySpy).toHaveBeenCalledWith(
          "198.51.100.10",
          fakeCert,
        );
      } finally {
        checkIdentitySpy.mockRestore();
      }
    } finally {
      httpsRequestSpy.mockRestore();
    }

    // 3. HTTP target forwarded over HTTPS proxy uses proxy host as TLS servername
    // and checks proxy IP literal identity when proxy host is an IP.
    const getOptsSeen: https.RequestOptions[] = [];
    const httpsGetSpy = vi.spyOn(https, "get").mockImplementation(((
      options: https.RequestOptions,
      cb: (res: http.IncomingMessage) => void,
    ) => {
      getOptsSeen.push(options);
      const req = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn(),
        destroy: vi.fn(),
      });
      const res = Object.assign(Readable.from([Buffer.from("proxied-http")]), {
        statusCode: 200,
        statusMessage: "OK",
        headers: { "content-type": "text/plain" },
      }) as unknown as http.IncomingMessage;
      queueMicrotask(() => cb(res));
      return req;
    }) as never);
    try {
      const domainProxyRes = await updateFetch(
        new URL("http://downloads.example.com/pkg"),
        {
          env: { HTTP_PROXY: "https://proxy.corp.example:8443" },
        },
      );
      expect(await domainProxyRes.text()).toBe("proxied-http");
      expect(getOptsSeen[0]).toMatchObject({
        host: "proxy.corp.example",
        port: 8443,
        path: "http://downloads.example.com/pkg",
        servername: "proxy.corp.example",
        rejectUnauthorized: true,
      });
      expect((getOptsSeen[0]?.headers as Record<string, string>)?.host).toBe(
        "downloads.example.com",
      );

      getOptsSeen.length = 0;
      const ipv6ProxyRes = await updateFetch(
        new URL("http://downloads.example.com/pkg"),
        {
          env: { HTTP_PROXY: "https://[2001:db8::10]:8443" },
        },
      );
      expect(await ipv6ProxyRes.text()).toBe("proxied-http");
      expect(getOptsSeen[0]?.servername).toBe("");
      expect(typeof getOptsSeen[0]?.checkServerIdentity).toBe("function");
      const checkIdentitySpy = vi
        .spyOn(tls, "checkServerIdentity")
        .mockReturnValue(undefined);
      try {
        getOptsSeen[0]!.checkServerIdentity!("localhost", fakeCert);
        expect(checkIdentitySpy).toHaveBeenCalledWith("2001:db8::10", fakeCert);
      } finally {
        checkIdentitySpy.mockRestore();
      }
    } finally {
      httpsGetSpy.mockRestore();
    }

    // 4. Tunneled IP-literal HTTPS targets verify certificate against target IP, not "localhost".
    const ipTunnelProxy = http.createServer();
    ipTunnelProxy.on("connect", (_req, clientSocket) => {
      const sock = clientSocket as net.Socket;
      openSockets.add(sock);
      sock.once("close", () => openSockets.delete(sock));
      sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      sock.once("data", () => {
        sock.end(
          "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
        );
      });
    });
    servers.push(ipTunnelProxy);
    await new Promise<void>((resolve) =>
      ipTunnelProxy.listen(0, "127.0.0.1", resolve),
    );
    const ipProxyPort = (ipTunnelProxy.address() as AddressInfo).port;

    for (const [targetUrl, expectedIdentity] of [
      ["https://93.184.216.34/pkg", "93.184.216.34"],
      ["https://[2001:db8::20]/pkg", "2001:db8::20"],
    ] as const) {
      const tlsOptsSeen: tls.ConnectionOptions[] = [];
      const tlsSpy = vi.spyOn(tls, "connect").mockImplementation(((
        options: tls.ConnectionOptions,
      ) => {
        tlsOptsSeen.push(options);
        return options.socket as tls.TLSSocket;
      }) as never);
      const checkIdentitySpy = vi
        .spyOn(tls, "checkServerIdentity")
        .mockReturnValue(undefined);
      try {
        const res = await updateFetch(new URL(targetUrl), {
          env: { HTTPS_PROXY: `http://127.0.0.1:${ipProxyPort}` },
        });
        expect(await res.text()).toBe("ok");
        expect(tlsOptsSeen).toHaveLength(1);
        expect(tlsOptsSeen[0]?.servername).toBeUndefined();
        expect(tlsOptsSeen[0]?.rejectUnauthorized).toBe(true);
        expect(typeof tlsOptsSeen[0]?.checkServerIdentity).toBe("function");
        tlsOptsSeen[0]!.checkServerIdentity!("localhost", fakeCert);
        expect(checkIdentitySpy).toHaveBeenCalledWith(
          expectedIdentity,
          fakeCert,
        );
      } finally {
        checkIdentitySpy.mockRestore();
        tlsSpy.mockRestore();
      }
    }
  });

  it("blocks direct connections whose DNS resolves to private/loopback/metadata IPs while allowing public IPs and explicit local sources", async () => {
    // 1. Restricted IP classification covers IPv4, IPv6, and IPv4-mapped/NAT64 forms.
    for (const restrictedIp of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "::1",
      "fe80::1",
      "fc00::1",
      "::ffff:127.0.0.1",
      "::ffff:10.0.0.1",
      "0:0:0:0:0:ffff:7f00:1",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::7f00:1",
      "64:ff9b:1::a9fe:a9fe",
      "64:ff9b:1::10.0.0.1",
      "2002:7f00:1::1",
      "2002:a9fe:a9fe::1",
      "2002:0a00:0001::1",
      "2002:c0a8:0101::1",
      "fec0::1",
      "feff::1",
      "100::1",
      "2001::1",
      "192.0.2.1",
      "198.18.0.1",
      "198.51.100.1",
      "203.0.113.1",
    ]) {
      expect(isRestrictedResolvedIp(restrictedIp)).toBe(true);
    }
    for (const publicIp of [
      "93.184.216.34",
      "1.1.1.1",
      "2606:4700:4700::1111",
      "2001:4860:4860::8888",
    ]) {
      expect(isRestrictedResolvedIp(publicIp)).toBe(false);
    }

    // 2. Custom safe lookup rejects restricted addresses (including mixed lists) and supports both all:true and single-address callbacks.
    for (const blockedIp of [
      "127.0.0.1",
      "10.0.0.1",
      "169.254.169.254",
      "::ffff:127.0.0.1",
      "64:ff9b:1::7f00:1",
      "2002:a9fe:a9fe::1",
      "fec0::1",
      "198.18.0.1",
    ]) {
      const family = blockedIp.includes(":") ? 6 : 4;
      const safeLookup = createSafeDirectLookup(((_host, _opts, cb) => {
        (
          cb as (
            err: NodeJS.ErrnoException | null,
            res: dns.LookupAddress[],
          ) => void
        )(null, [
          { address: "93.184.216.34", family: 4 },
          { address: blockedIp, family },
        ]);
      }) as typeof dns.lookup);
      await expect(
        new Promise((resolve, reject) => {
          safeLookup("rebind.example.test", { all: true }, (err, res) => {
            if (err) reject(err);
            else resolve(res);
          });
        }),
      ).rejects.toThrow(
        "Refusing direct update connection to restricted IP address",
      );
    }

    const publicLookup = createSafeDirectLookup(((_host, _opts, cb) => {
      (
        cb as (
          err: NodeJS.ErrnoException | null,
          res: dns.LookupAddress[],
        ) => void
      )(null, [{ address: "93.184.216.34", family: 4 }]);
    }) as typeof dns.lookup);
    const allResult = await new Promise<unknown>((resolve, reject) => {
      publicLookup("releases.example.com", { all: true }, (err, res) => {
        if (err) reject(err);
        else resolve(res);
      });
    });
    expect(allResult).toEqual([{ address: "93.184.216.34", family: 4 }]);
    const singleResult = await new Promise<[unknown, unknown]>(
      (resolve, reject) => {
        publicLookup("releases.example.com", {}, (err, address, family) => {
          if (err) reject(err);
          else resolve([address, family]);
        });
      },
    );
    expect(singleResult).toEqual(["93.184.216.34", 4]);

    // 3. End-to-end direct updateFetch rejects DNS rebinding to private/loopback/metadata IPs.
    for (const [blockedIp, family] of [
      ["127.0.0.1", 4],
      ["10.0.0.1", 4],
      ["169.254.169.254", 4],
      ["::ffff:127.0.0.1", 6],
    ] as const) {
      const dnsSpy = vi.spyOn(dns, "lookup").mockImplementation(((
        _host: string,
        _opts: unknown,
        cb: unknown,
      ) => {
        const callback = (typeof _opts === "function" ? _opts : cb) as (
          err: NodeJS.ErrnoException | null,
          res: dns.LookupAddress[],
        ) => void;
        queueMicrotask(() => callback(null, [{ address: blockedIp, family }]));
      }) as never);
      try {
        await expect(
          updateFetch(new URL("https://rebind.example.test/manifest.json")),
        ).rejects.toThrow(
          "Refusing direct update connection to restricted IP address",
        );
      } finally {
        dnsSpy.mockRestore();
      }
    }

    // 4. Redirect from public HTTPS origin to an attacker domain resolving to
    // cloud metadata IP is blocked by the injected direct lookup.
    const originalHttpsGet = https.get.bind(https);
    let redirectHopCalls = 0;
    const redirectHttpsSpy = vi.spyOn(https, "get").mockImplementation(((
      first: unknown,
      second: unknown,
      third: unknown,
    ) => {
      redirectHopCalls += 1;
      if (redirectHopCalls === 1) {
        const req = Object.assign(new EventEmitter(), {
          setTimeout: vi.fn(),
          destroy: vi.fn(),
        });
        const res = Object.assign(new EventEmitter(), {
          statusCode: 302,
          headers: { location: "https://rebind-redirect.example.test/meta" },
          destroy: vi.fn(),
        });
        queueMicrotask(() => (third as (r: unknown) => void)(res));
        return req;
      }
      return originalHttpsGet(first as never, second as never, third as never);
    }) as never);
    const redirectDnsSpy = vi.spyOn(dns, "lookup").mockImplementation(((
      _host: string,
      _opts: unknown,
      cb: unknown,
    ) => {
      const callback = (typeof _opts === "function" ? _opts : cb) as (
        err: NodeJS.ErrnoException | null,
        res: dns.LookupAddress[],
      ) => void;
      queueMicrotask(() =>
        callback(null, [{ address: "169.254.169.254", family: 4 }]),
      );
    }) as never);
    try {
      await expect(
        updateFetch(new URL("https://releases.example.com/start")),
      ).rejects.toThrow(
        "Refusing direct update connection to restricted IP address",
      );
      expect(redirectHopCalls).toBe(2);
    } finally {
      redirectDnsSpy.mockRestore();
      redirectHttpsSpy.mockRestore();
    }

    // 5. Explicit allowLocal: true still permits a domain resolving to the local test server.
    const localServer = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("local-ok");
    });
    const localPort = new URL(localServer).port;
    const localDnsSpy = vi.spyOn(dns, "lookup").mockImplementation(((
      _host: string,
      opts: unknown,
      cb: unknown,
    ) => {
      const callback = (typeof opts === "function" ? opts : cb) as (
        err: NodeJS.ErrnoException | null,
        res: string | dns.LookupAddress[],
        family?: number,
      ) => void;
      const wantAll =
        typeof opts === "object" && opts !== null && "all" in opts && opts.all;
      queueMicrotask(() => {
        if (wantAll) {
          callback(null, [{ address: "127.0.0.1", family: 4 }]);
        } else {
          callback(null, "127.0.0.1", 4);
        }
      });
    }) as never);
    try {
      await expect(
        updateFetch(new URL(`http://dev-feed.example.test:${localPort}/pkg`)),
      ).rejects.toThrow(
        "Refusing direct update connection to restricted IP address",
      );
      const allowed = await updateFetch(
        new URL(`http://dev-feed.example.test:${localPort}/pkg`),
        { allowLocal: true },
      );
      expect(allowed.status).toBe(200);
      expect(await allowed.text()).toBe("local-ok");
    } finally {
      localDnsSpy.mockRestore();
    }
  });

  it("forwards Range and If-Range headers across redirects and preserves 206 response headers", async () => {
    const body = Buffer.from("0123456789abcdef");
    let seenRange: string | undefined;
    let seenIfRange: string | undefined;
    const storage = await serve((request, response) => {
      seenRange = request.headers.range;
      const ifRange = request.headers["if-range"];
      seenIfRange = Array.isArray(ifRange) ? ifRange[0] : ifRange;
      const slice = body.subarray(6);
      response.writeHead(206, {
        "content-length": slice.length,
        "content-range": `bytes 6-${body.length - 1}/${body.length}`,
        etag: '"etag-v1"',
      });
      response.end(slice);
    });
    const releases = await serve((_request, response) => {
      response.writeHead(302, { location: `${storage}/pkg.tar.gz` });
      response.end();
    });

    const response = await updateFetch(new URL(`${releases}/download/pkg`), {
      headers: { range: "bytes=6-", "if-range": '"etag-v1"' },
      allowLocal: true,
    });
    expect(seenRange).toBe("bytes=6-");
    expect(seenIfRange).toBe('"etag-v1"');
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 6-15/16");
    expect(response.headers.get("etag")).toBe('"etag-v1"');
    expect(Buffer.from(await response.arrayBuffer()).toString("utf8")).toBe(
      "6789abcdef",
    );
  });

  it("aborts in-flight header waits and body streams when AbortSignal fires", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(
      updateFetch(new URL("http://127.0.0.1:1/never"), {
        signal: preAborted.signal,
      }),
    ).rejects.toThrow();

    let headerRequestClosed = false;
    let markRequestReceived!: () => void;
    const requestReceived = new Promise<void>((resolve) => {
      markRequestReceived = resolve;
    });
    const headerUrl = await serve((request) => {
      request.once("close", () => {
        headerRequestClosed = true;
      });
      markRequestReceived();
    });
    const headerAbort = new AbortController();
    const pendingHeaders = updateFetch(new URL(`${headerUrl}/hang`), {
      signal: headerAbort.signal,
      allowLocal: true,
    });
    await requestReceived;
    headerAbort.abort();
    await expect(pendingHeaders).rejects.toThrow();
    await vi.waitFor(() => expect(headerRequestClosed).toBe(true));

    let markBodyStarted!: () => void;
    const bodyStarted = new Promise<void>((resolve) => {
      markBodyStarted = resolve;
    });
    const bodyUrl = await serve((_request, response) => {
      response.writeHead(200, { "content-length": 1_000_000 });
      response.write(Buffer.alloc(1024, 1), () => markBodyStarted());
    });
    const bodyAbort = new AbortController();
    const response = await updateFetch(new URL(`${bodyUrl}/stream`), {
      signal: bodyAbort.signal,
      allowLocal: true,
    });
    await bodyStarted;
    const reading = slowRead(response);
    bodyAbort.abort();
    await expect(reading).rejects.toThrow();
  });
});
