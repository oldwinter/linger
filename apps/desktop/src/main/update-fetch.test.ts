import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { updateFetch } from "./update-fetch.js";

const servers: http.Server[] = [];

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
  vi.stubGlobal("fetch", () => {
    throw new Error("updateFetch must not use the global fetch");
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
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
});
