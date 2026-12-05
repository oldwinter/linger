import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import {
  connect as connectTcp,
  createServer as createTcpServer,
  type AddressInfo,
  type Socket,
} from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { serviceCredential, type JsonLogger } from "@linger/service-kit/node";
import WebSocket, { WebSocketServer } from "ws";
import { startHttpHost, type HttpHost } from "../http-host.js";
import {
  proxyVoiceBridge,
  VOICE_BRIDGE_PATH,
  type ProxyVoiceBridgeOptions,
} from "./bridge-proxy.js";
import { proxyVoiceCompanionRequest } from "./companion-proxy.js";
import { sanitizeErrorForLog } from "./sanitize-error.js";
import { startVoiceService, VOICE_DRAIN_MS } from "./service.js";

const INTERNAL_CREDENTIAL = "node-services-internal-secret-token";
const WORKER_TOKEN = "per-process-worker-secret-token";

const closers: Array<() => Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

async function startProxyHost(
  overrides: Partial<ProxyVoiceBridgeOptions> & {
    target: ProxyVoiceBridgeOptions["target"];
  },
) {
  const host: HttpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
  const sockets = overrides.sockets ?? new Set<{ terminate(): void }>();
  const log = vi.fn();
  const logger: JsonLogger = overrides.logger ?? { log, child: vi.fn() };
  host.mountUpgrade(
    VOICE_BRIDGE_PATH,
    proxyVoiceBridge({
      credential: INTERNAL_CREDENTIAL,
      ...overrides,
      logger,
      sockets,
    }),
  );
  host.finishStartup();
  closers.push(async () => {
    for (const socket of [...sockets]) socket.terminate();
    host.server.closeAllConnections();
    await host.close();
  });
  return { host, sockets, log };
}

function openBridgeSocket(
  host: HttpHost,
  headers: Record<string, string> = {
    authorization: `Bearer ${INTERNAL_CREDENTIAL}`,
  },
): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${host.port}${VOICE_BRIDGE_PATH}`, {
    headers,
  });
  return new Promise<WebSocket>((resolve, reject) => {
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}

describe("sanitizeErrorForLog", () => {
  it("redacts bearer credentials and explicit secrets", () => {
    const err = new Error(
      `upstream failed with Authorization: Bearer ${WORKER_TOKEN} and key=${INTERNAL_CREDENTIAL}`,
    );
    const sanitized = sanitizeErrorForLog(err, [
      WORKER_TOKEN,
      INTERNAL_CREDENTIAL,
    ]);
    const serialized = JSON.stringify(sanitized);
    expect(serialized).not.toContain(WORKER_TOKEN);
    expect(serialized).not.toContain(INTERNAL_CREDENTIAL);
    expect(serialized).toContain("[REDACTED]");
  });
});

describe("proxyVoiceBridge stability and resource cleanup", () => {
  it("times out a hanging upstream handshake, returns 502, cleans up sockets, and redacts logs", async () => {
    const stalledSockets: Socket[] = [];
    const stalledUpstream = createTcpServer((socket) => {
      stalledSockets.push(socket);
    });
    await new Promise<void>((resolve) =>
      stalledUpstream.listen(0, "127.0.0.1", resolve),
    );
    closers.push(async () => {
      for (const s of stalledSockets) s.destroy();
      await new Promise<void>((resolve) =>
        stalledUpstream.close(() => resolve()),
      );
    });
    const upstreamPort = (stalledUpstream.address() as AddressInfo).port;
    const { host, sockets, log } = await startProxyHost({
      target: () => ({ port: upstreamPort, token: WORKER_TOKEN }),
      connectTimeoutMs: 120,
    });

    await expect(openBridgeSocket(host)).rejects.toThrow(/502/);
    await vi.waitFor(() => expect(sockets.size).toBe(0));
    const serializedLogs = JSON.stringify(log.mock.calls);
    expect(serializedLogs).not.toContain(WORKER_TOKEN);
    expect(serializedLogs).not.toContain(INTERNAL_CREDENTIAL);
  });

  it("aborts pending upstream connection when downstream drops before upstream opens", async () => {
    let upstreamClosed = false;
    let upstreamSeen = false;
    const stalledSockets: Socket[] = [];
    const stalledUpstream = createTcpServer((socket) => {
      stalledSockets.push(socket);
      upstreamSeen = true;
      // Drain incoming bytes so Node delivers FIN/RST close events promptly.
      socket.resume();
      socket.on("close", () => {
        upstreamClosed = true;
      });
    });
    await new Promise<void>((resolve) =>
      stalledUpstream.listen(0, "127.0.0.1", resolve),
    );
    closers.push(async () => {
      for (const s of stalledSockets) s.destroy();
      await new Promise<void>((resolve) =>
        stalledUpstream.close(() => resolve()),
      );
    });
    const upstreamPort = (stalledUpstream.address() as AddressInfo).port;
    const { host, sockets } = await startProxyHost({
      target: () => ({ port: upstreamPort, token: WORKER_TOKEN }),
      connectTimeoutMs: 5_000,
    });

    const rawClient = connectTcp(host.port, "127.0.0.1");
    await new Promise<void>((resolve) => rawClient.once("connect", resolve));
    rawClient.write(
      `GET ${VOICE_BRIDGE_PATH} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${host.port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `Authorization: Bearer ${INTERNAL_CREDENTIAL}\r\n\r\n`,
    );

    await vi.waitFor(() => expect(upstreamSeen).toBe(true));
    expect(sockets.size).toBe(1);
    rawClient.destroy();

    await vi.waitFor(() => {
      expect(upstreamClosed).toBe(true);
      expect(sockets.size).toBe(0);
    });
  });

  it("terminates pending connecting upgrades when service stops via sockets set", async () => {
    let upstreamClosed = false;
    let upstreamSeen = false;
    const stalledSockets: Socket[] = [];
    const stalledUpstream = createTcpServer((socket) => {
      stalledSockets.push(socket);
      upstreamSeen = true;
      socket.resume();
      socket.on("close", () => {
        upstreamClosed = true;
      });
    });
    await new Promise<void>((resolve) =>
      stalledUpstream.listen(0, "127.0.0.1", resolve),
    );
    closers.push(async () => {
      for (const s of stalledSockets) s.destroy();
      await new Promise<void>((resolve) =>
        stalledUpstream.close(() => resolve()),
      );
    });
    const upstreamPort = (stalledUpstream.address() as AddressInfo).port;
    const { host, sockets } = await startProxyHost({
      target: () => ({ port: upstreamPort, token: WORKER_TOKEN }),
      connectTimeoutMs: 5_000,
    });

    let clientClosed = false;
    const rawClient = connectTcp(host.port, "127.0.0.1");
    rawClient.resume();
    rawClient.on("close", () => {
      clientClosed = true;
    });
    await new Promise<void>((resolve) => rawClient.once("connect", resolve));
    rawClient.write(
      `GET ${VOICE_BRIDGE_PATH} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${host.port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `Authorization: Bearer ${INTERNAL_CREDENTIAL}\r\n\r\n`,
    );

    await vi.waitFor(() => expect(upstreamSeen).toBe(true));
    for (const handle of [...sockets]) handle.terminate();

    await vi.waitFor(() => {
      expect(upstreamClosed).toBe(true);
      expect(clientClosed).toBe(true);
      expect(sockets.size).toBe(0);
    });
  });

  it("closes opened upstream when client upgrade headers are malformed (no upstream leak)", async () => {
    let upstreamClosed = false;
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    wss.on("connection", (ws) => {
      ws.on("close", () => {
        upstreamClosed = true;
      });
    });
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) client.terminate();
          wss.close(() => resolve());
        }),
    );
    const upstreamPort = (wss.address() as AddressInfo).port;
    const { host, sockets } = await startProxyHost({
      target: () => ({ port: upstreamPort, token: WORKER_TOKEN }),
    });

    // Missing Sec-WebSocket-Key causes ws.handleUpgrade to respond 400 and
    // destroy the client socket without invoking the upgrade callback.
    const rawClient = connectTcp(host.port, "127.0.0.1");
    let response = "";
    rawClient.on("data", (chunk) => {
      response += chunk.toString("utf8");
    });
    await new Promise<void>((resolve) => rawClient.once("connect", resolve));
    rawClient.write(
      `GET ${VOICE_BRIDGE_PATH} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${host.port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `Authorization: Bearer ${INTERNAL_CREDENTIAL}\r\n\r\n`,
    );

    await vi.waitFor(() => {
      expect(response).toContain("400");
      expect(upstreamClosed).toBe(true);
      expect(sockets.size).toBe(0);
    });
    rawClient.destroy();
  });

  it("tears down relay when outbound backpressure exceeds maxBufferedBytes", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    let upstreamClosed = false;
    wss.on("connection", (ws) => {
      ws.on("close", () => {
        upstreamClosed = true;
      });
    });
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) client.terminate();
          wss.close(() => resolve());
        }),
    );
    const upstreamPort = (wss.address() as AddressInfo).port;
    const { host, sockets, log } = await startProxyHost({
      target: () => ({ port: upstreamPort, token: WORKER_TOKEN }),
      maxBufferedBytes: 128,
      closeGraceMs: 100,
    });

    const client = await openBridgeSocket(host);
    let clientClosed = false;
    client.on("close", () => {
      clientClosed = true;
    });
    // Send a 512-byte frame that exceeds the 128-byte backpressure cap.
    client.send(Buffer.alloc(512, 1));

    await vi.waitFor(() => {
      expect(clientClosed).toBe(true);
      expect(upstreamClosed).toBe(true);
      expect(sockets.size).toBe(0);
    });
    expect(log).toHaveBeenCalledWith(
      "warn",
      "voice.bridge_backpressure_exceeded",
      expect.objectContaining({ maxBufferedBytes: 128 }),
    );
  });

  it("force-terminates a peer that ignores WebSocket close handshake after closeGraceMs", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    let upstreamSocket: WebSocket | undefined;
    wss.on("connection", (ws) => {
      upstreamSocket = ws;
    });
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) client.terminate();
          wss.close(() => resolve());
        }),
    );
    const upstreamPort = (wss.address() as AddressInfo).port;
    const { host, sockets } = await startProxyHost({
      target: () => ({ port: upstreamPort, token: WORKER_TOKEN }),
      closeGraceMs: 80,
    });

    // Complete a raw WebSocket handshake, then read incoming frames without
    // ever replying to the server's WebSocket Close frame.
    const rawClient = connectTcp(host.port, "127.0.0.1");
    closers.push(async () => {
      rawClient.destroy();
    });
    let handshake = "";
    let clientClosed = false;
    rawClient.on("data", (chunk) => {
      if (!handshake.includes("\r\n\r\n")) {
        handshake += chunk.toString("utf8");
      }
      // Deliberately do not send a Close frame back.
    });
    rawClient.on("close", () => {
      clientClosed = true;
    });
    await new Promise<void>((resolve) => rawClient.once("connect", resolve));
    rawClient.write(
      `GET ${VOICE_BRIDGE_PATH} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${host.port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `Authorization: Bearer ${INTERNAL_CREDENTIAL}\r\n\r\n`,
    );
    await vi.waitFor(() => {
      expect(handshake).toContain("101 Switching Protocols");
      expect(upstreamSocket).toBeDefined();
    });

    const closedAt = Date.now();
    upstreamSocket!.close(1000);
    await vi.waitFor(() => expect(sockets.size).toBe(0));
    await vi.waitFor(
      () => {
        expect(clientClosed).toBe(true);
      },
      { timeout: 1_500 },
    );
    // Proxy waited for closeGraceMs before forcefully tearing down the peer.
    expect(Date.now() - closedAt).toBeGreaterThanOrEqual(50);
  });
});

describe("proxyVoiceCompanionRequest hardening", () => {
  it("enforces upstream timeout, returns 504, and redacts worker tokens from logs", async () => {
    const log = vi.fn();
    const logger: JsonLogger = { log, child: vi.fn() };
    const hangingServer = createHttpServer(() => {
      // Intentionally keep the request open until client aborts.
    });
    await new Promise<void>((resolve) =>
      hangingServer.listen(0, "127.0.0.1", resolve),
    );
    closers.push(async () => {
      hangingServer.closeAllConnections();
      await new Promise<void>((resolve) =>
        hangingServer.close(() => resolve()),
      );
    });
    const { port } = hangingServer.address() as AddressInfo;

    const response = await proxyVoiceCompanionRequest({
      request: new Request("http://127.0.0.1:4319/v1/voice-companion/voices", {
        headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
      }),
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port, token: WORKER_TOKEN }),
      logger,
      upstreamTimeoutMs: 80,
    });

    expect(response.status).toBe(504);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VOICE_COMPANION_UPSTREAM_TIMEOUT");
    const serialized = JSON.stringify(log.mock.calls);
    expect(serialized).not.toContain(WORKER_TOKEN);
    expect(serialized).not.toContain(INTERNAL_CREDENTIAL);
  });

  it("enforces maxBodyBytes for both Content-Length and streamed bodies", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const logger: JsonLogger = { log: vi.fn(), child: vi.fn() };

    const declaredTooLarge = await proxyVoiceCompanionRequest({
      request: new Request("http://127.0.0.1:4319/v1/voice-companion/voices", {
        method: "POST",
        headers: {
          authorization: `Bearer ${INTERNAL_CREDENTIAL}`,
          "content-length": "4096",
        },
        body: "a".repeat(64),
      }),
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port: 41_000, token: WORKER_TOKEN }),
      logger,
      fetchImpl,
      maxBodyBytes: 128,
    });
    expect(declaredTooLarge.status).toBe(413);

    const streamedTooLarge = await proxyVoiceCompanionRequest({
      request: new Request("http://127.0.0.1:4319/v1/voice-companion/voices", {
        method: "POST",
        headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
        body: "x".repeat(256),
      }),
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port: 41_000, token: WORKER_TOKEN }),
      logger,
      fetchImpl,
      maxBodyBytes: 128,
    });
    expect(streamedTooLarge.status).toBe(413);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects non-prefix or origin-escaping paths and disables automatic redirects", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (_input, init) => {
      expect(init?.redirect).toBe("manual");
      return new Response("ok", { status: 200 });
    });
    const logger: JsonLogger = { log: vi.fn(), child: vi.fn() };

    for (const badUrl of [
      "http://127.0.0.1:4319//evil.example/v1/voice-companion/voices",
      "http://127.0.0.1:4319/v1/other",
    ]) {
      const res = await proxyVoiceCompanionRequest({
        request: new Request(badUrl, {
          headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
        }),
        credential: INTERNAL_CREDENTIAL,
        target: () => ({ port: 41_000, token: WORKER_TOKEN }),
        logger,
        fetchImpl,
      });
      expect([400, 404]).toContain(res.status);
    }
    expect(fetchImpl).not.toHaveBeenCalled();

    const ok = await proxyVoiceCompanionRequest({
      request: new Request("http://127.0.0.1:4319/v1/voice-companion/voices", {
        headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
      }),
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port: 41_000, token: WORKER_TOKEN }),
      logger,
      fetchImpl,
    });
    expect(ok.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("handles failing request body streams with 400 and redacts secrets in upstream errors", async () => {
    const log = vi.fn();
    const logger: JsonLogger = { log, child: vi.fn() };

    const brokenStream = new ReadableStream({
      start(controller) {
        controller.error(new Error(`stream broke with ${WORKER_TOKEN}`));
      },
    });
    const badBodyReq = new Request(
      "http://127.0.0.1:4319/v1/voice-companion/voices",
      {
        method: "POST",
        headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
        body: brokenStream,
        duplex: "half",
      } as RequestInit,
    );
    const bodyErrRes = await proxyVoiceCompanionRequest({
      request: badBodyReq,
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port: 41_000, token: WORKER_TOKEN }),
      logger,
    });
    expect(bodyErrRes.status).toBe(400);

    const fetchErrRes = await proxyVoiceCompanionRequest({
      request: new Request("http://127.0.0.1:4319/v1/voice-companion/voices", {
        headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
      }),
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port: 41_000, token: WORKER_TOKEN }),
      logger,
      fetchImpl: async () => {
        throw new Error(`connect failed Bearer ${WORKER_TOKEN}`);
      },
    });
    expect(fetchErrRes.status).toBe(502);
    const serialized = JSON.stringify(log.mock.calls);
    expect(serialized).not.toContain(WORKER_TOKEN);
    expect(serialized).not.toContain(INTERNAL_CREDENTIAL);
  });
});

describe("startVoiceService drain and stop resilience", () => {
  it("handles oversized provider-keys response, throwing child.kill, and concurrent stop()", async () => {
    vi.useFakeTimers();
    const env = {
      LINGER_SECRET_SEED: "voice-proxy-test-seed-0123456789abcdef",
      TEAMHUB_BASE_URL: "http://teamhub.test",
    };
    let responseBody = JSON.stringify({ xai_api_key: "xai-secret-value" });
    const fetchImpl = vi.fn(async (_url: URL | string, init?: RequestInit) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(
        `Bearer ${serviceCredential("voice-runtime", env)}`,
      );
      expect(init?.redirect).toBe("manual");
      return new Response(responseBody, { status: 200 });
    });

    class FakeChild extends EventEmitter {
      kill = vi.fn(() => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      });
    }
    const children: FakeChild[] = [];
    const unmount = vi.fn();
    const unmountBridge = vi.fn();
    const log = vi.fn();
    let nextPort = 42_000;

    const service = await startVoiceService({
      logger: { log, child: vi.fn() },
      http: {
        url: "http://127.0.0.1:4319",
        mount: () => unmount,
        mountUpgrade: () => unmountBridge,
      } as unknown as HttpHost,
      environment: env,
      fetch: fetchImpl as unknown as typeof fetch,
      installModels: async () => undefined,
      probeWorker: async () => true,
      allocatePort: async () => nextPort++,
      spawnWorker: () => {
        const child = new FakeChild();
        children.push(child);
        return child as unknown as ChildProcess;
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(children.length).toBeGreaterThanOrEqual(2);

    // Oversized response must be rejected cleanly without stopping running workers.
    responseBody = JSON.stringify({ pad: "a".repeat(80 * 1024) });
    expect(await service.reconcile()).toBe(false);

    // Trigger stop() twice concurrently; throwing child.kill must not reject or leak drain timer.
    const stop1 = service.stop();
    const stop2 = service.stop();
    for (const child of children) child.emit("exit", 0, null);
    await Promise.all([stop1, stop2]);

    expect(unmount).toHaveBeenCalledOnce();
    expect(unmountBridge).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(VOICE_DRAIN_MS + 1_000);
    expect(JSON.stringify(log.mock.calls)).not.toContain("xai-secret-value");
  });
});
