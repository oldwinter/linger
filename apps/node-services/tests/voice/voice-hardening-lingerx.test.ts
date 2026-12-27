import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { connect as connectTcp, type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import { gzipSync } from "node:zlib";

import {
  createJsonLogger,
  serviceCredential,
  type JsonLogger,
} from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import {
  startHttpHost,
  type HttpHost,
  type HttpRoute,
} from "../../src/http-host.js";
import { CompanionLocalTtsUnavailableError } from "../../src/companion-local-tts.js";
import {
  proxyVoiceBridge,
  VOICE_BRIDGE_PATH,
  type ProxyVoiceBridgeOptions,
} from "../../src/voice/bridge-proxy.js";
import {
  buildCompanionLocalAsrRelayUrl,
  CompanionLocalAsrUnavailableError,
  handleCompanionLocalAsrRequest,
} from "../../src/voice/companion-asr-relay.js";
import { proxyVoiceCompanionRequest } from "../../src/voice/companion-proxy.js";
import {
  COMPANION_LOCAL_TTS_PATH,
  handleCompanionLocalTtsRequest,
} from "../../src/voice/companion-tts-relay.js";
import { readVoiceConfig } from "../../src/voice/config.js";
import {
  nonRetryableVoiceWorkerErrorCode,
  resolveVoiceRuntime,
} from "../../src/voice/runtime-probe.js";
import { sanitizeErrorForLog } from "../../src/voice/sanitize-error.js";
import {
  resolveCompanionLocalLlmEnv,
  startVoiceService,
  type VoiceWorker,
  type VoiceWorkerSpawn,
} from "../../src/voice/service.js";

const INTERNAL_CREDENTIAL = "node-services-internal-hardening-secret";
const WORKER_TOKEN = "per-process-worker-hardening-token";

const closers: Array<() => Promise<void>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeLogger(sink?: string[]) {
  const log = vi.fn((level: string, event: string, fields?: unknown) => {
    sink?.push(JSON.stringify({ level, event, fields }));
  });
  const logger = createJsonLogger({
    service: "voice-hardening-test",
    write: (line) => {
      sink?.push(line);
    },
  });
  return {
    log,
    logger: {
      log,
      child: () => logger,
    } as unknown as JsonLogger,
  };
}

async function listenHttpServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  closers.push(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  return { server, port: addr.port };
}

async function startBridgeProxyHost(
  overrides: Partial<ProxyVoiceBridgeOptions> & {
    target: ProxyVoiceBridgeOptions["target"];
  },
) {
  const host: HttpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
  const sockets = overrides.sockets ?? new Set<{ terminate(): void }>();
  const { log, logger } = makeLogger();
  host.mountUpgrade(
    VOICE_BRIDGE_PATH,
    proxyVoiceBridge({
      credential: INTERNAL_CREDENTIAL,
      ...overrides,
      logger: overrides.logger ?? logger,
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

function makeMultipartAsrRequest(options: {
  readonly token?: string;
  readonly wavBytes?: Buffer;
  readonly signal?: AbortSignal;
  readonly contentType?: string;
  readonly rawBody?: BodyInit;
  readonly language?: string;
}): Request {
  const token = options.token ?? "asr-cap-token-0123456789";
  const url = buildCompanionLocalAsrRelayUrl("http://127.0.0.1:4319", token);
  if (options.rawBody !== undefined) {
    const headers = new Headers();
    if (options.contentType) headers.set("content-type", options.contentType);
    return new Request(url, {
      method: "POST",
      headers,
      body: options.rawBody,
      signal: options.signal,
      ...(options.rawBody instanceof ReadableStream ? { duplex: "half" } : {}),
    });
  }
  const form = new FormData();
  form.append(
    "file",
    new Blob(
      [new Uint8Array(options.wavBytes ?? Buffer.from("RIFFxxxxWAVE"))],
      {
        type: "audio/wav",
      },
    ),
    "clip.wav",
  );
  form.append("model", "default");
  if (options.language) form.append("language", options.language);
  return new Request(url, {
    method: "POST",
    body: form,
    signal: options.signal,
  });
}

function makeTtsRequest(
  body: unknown,
  options: {
    readonly token?: string;
    readonly signal?: AbortSignal;
    readonly rawBody?: BodyInit;
  } = {},
): Request {
  const headers = new Headers({
    authorization: `Bearer ${options.token ?? "tts-secret-token-0123456789"}`,
    "content-type": "application/json",
  });
  const payload =
    options.rawBody !== undefined
      ? options.rawBody
      : typeof body === "string" || body instanceof Uint8Array
        ? body
        : JSON.stringify(body);
  return new Request(`http://127.0.0.1:4319${COMPANION_LOCAL_TTS_PATH}`, {
    method: "POST",
    headers,
    body: payload,
    signal: options.signal,
    ...(payload instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);
}

describe("Voice Bridge proxy hardening", () => {
  it("rejects obs-text and duplicate x-linger-phone-id headers with 400 without crashing upgrade handler", async () => {
    let upstreamConnections = 0;
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    wss.on("connection", () => {
      upstreamConnections += 1;
    });
    closers.push(
      () =>
        new Promise<void>((resolve) => {
          for (const client of wss.clients) client.terminate();
          wss.close(() => resolve());
        }),
    );
    const upstreamPort = (wss.address() as AddressInfo).port;
    const { host, sockets } = await startBridgeProxyHost({
      target: () => ({ port: upstreamPort, token: WORKER_TOKEN }),
    });

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on("uncaughtException", onUncaught);

    try {
      // Node llhttp accepts obs-text byte 0x80 in incoming header values,
      // which causes outgoing ws ClientRequest to throw ERR_INVALID_CHAR if forwarded raw.
      const rawClient = connectTcp(host.port, "127.0.0.1");
      closers.push(async () => {
        rawClient.destroy();
      });
      let responseText = "";
      rawClient.on("data", (chunk) => {
        responseText += chunk.toString("latin1");
      });
      await new Promise<void>((resolve) => rawClient.once("connect", resolve));
      const badHeaderReq = Buffer.concat([
        Buffer.from(
          `GET ${VOICE_BRIDGE_PATH} HTTP/1.1\r\n` +
            `Host: 127.0.0.1:${host.port}\r\n` +
            `Upgrade: websocket\r\n` +
            `Connection: Upgrade\r\n` +
            `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
            `Sec-WebSocket-Version: 13\r\n` +
            `Authorization: Bearer ${INTERNAL_CREDENTIAL}\r\n` +
            `X-Linger-Phone-Id: phone_`,
          "ascii",
        ),
        Buffer.from([0x80]),
        Buffer.from("bad\r\n\r\n", "ascii"),
      ]);
      rawClient.write(badHeaderReq);

      await vi.waitFor(() => {
        expect(responseText).toContain("400");
      });
      expect(uncaught).toEqual([]);
      expect(upstreamConnections).toBe(0);
      expect(sockets.size).toBe(0);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  it("handles invalid target port gracefully with 502 instead of throwing synchronously", async () => {
    const { host, sockets } = await startBridgeProxyHost({
      target: () => ({ port: 99_999, token: WORKER_TOKEN }),
    });
    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on("uncaughtException", onUncaught);

    try {
      const rawClient = connectTcp(host.port, "127.0.0.1");
      closers.push(async () => {
        rawClient.destroy();
      });
      let responseText = "";
      rawClient.on("data", (chunk) => {
        responseText += chunk.toString("utf8");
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
        expect(responseText).toContain("502");
      });
      expect(uncaught).toEqual([]);
      expect(sockets.size).toBe(0);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });

  it("terminates upstream immediately when handleUpgrade rejects even if downstream socket stalls before close", async () => {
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
    const sockets = new Set<{ terminate(): void }>();
    const { logger } = makeLogger();
    const handler = proxyVoiceBridge({
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port: upstreamPort, token: WORKER_TOKEN }),
      logger,
      sockets,
    });

    // Simulate a downstream Duplex socket whose end() does not synchronously
    // finish/destroy (backpressured client TCP socket).
    class SlowFinishSocket extends Duplex {
      written = "";
      override _read() {}
      override _write(
        chunk: Buffer,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void,
      ) {
        this.written += chunk.toString("utf8");
        // Deliberately delay callback so socket.destroyed remains false and
        // ws abortHandshake's 'finish' listener does not fire immediately.
        setTimeout(() => callback(), 2_000).unref();
      }
    }
    const stalledSocket = new SlowFinishSocket();
    const fakeReq = {
      method: "GET",
      url: VOICE_BRIDGE_PATH,
      headers: {
        authorization: `Bearer ${INTERNAL_CREDENTIAL}`,
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-version": "99",
      },
    } as unknown as http.IncomingMessage;

    handler(fakeReq, stalledSocket, Buffer.alloc(0));

    await vi.waitFor(
      () => {
        expect(upstreamClosed).toBe(true);
        expect(sockets.size).toBe(0);
      },
      { timeout: 800 },
    );
    expect(stalledSocket.written).toContain("400");
    stalledSocket.destroy();
  });

  it("attaches error protection when rejecting on a broken raw socket without throwing uncaught EPIPE", async () => {
    const sockets = new Set<{ terminate(): void }>();
    const { logger } = makeLogger();
    const handler = proxyVoiceBridge({
      credential: INTERNAL_CREDENTIAL,
      target: () => undefined,
      logger,
      sockets,
    });

    class BrokenSocket extends Duplex {
      override _read() {}
      override _write(
        _chunk: Buffer,
        _encoding: BufferEncoding,
        callback: (error?: Error | null) => void,
      ) {
        callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      }
    }

    const uncaught: Error[] = [];
    const onUncaught = (err: Error) => {
      uncaught.push(err);
    };
    process.on("uncaughtException", onUncaught);

    try {
      const broken = new BrokenSocket();
      const fakeReq = {
        method: "GET",
        url: VOICE_BRIDGE_PATH,
        headers: {},
      } as unknown as http.IncomingMessage;

      handler(fakeReq, broken, Buffer.alloc(0));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  });
});

describe("Voice Companion HTTP proxy hardening", () => {
  it("blocks encoded path traversal, backslash, and NUL paths before forwarding worker credentials", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const { logger } = makeLogger();

    for (const badUrl of [
      "http://127.0.0.1:4319/v1/voice-companion/voices/%2e%2e%2f%2e%2e%2fsecret",
      "http://127.0.0.1:4319/v1/voice-companion/voices/..%2f..%2fhealth",
      "http://127.0.0.1:4319/v1/voice-companion/voices/%5c..%5csecret",
      "http://127.0.0.1:4319/v1/voice-companion/voices/clip%00.wav",
      "http://127.0.0.1:4319/v1/voice-companion//voices",
    ]) {
      const res = await proxyVoiceCompanionRequest({
        request: new Request(badUrl, {
          headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
        }),
        credential: INTERNAL_CREDENTIAL,
        target: () => ({ port: 41_100, token: WORKER_TOKEN }),
        logger,
        fetchImpl,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("INVALID_REQUEST_URL");
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("blocks upstream 3xx redirects with 502 and cancels the upstream response body", async () => {
    let bodyCancelled = false;
    const { logger } = makeLogger();
    const stream = new ReadableStream({
      cancel() {
        bodyCancelled = true;
      },
    });
    const res = await proxyVoiceCompanionRequest({
      request: new Request("http://127.0.0.1:4319/v1/voice-companion/voices", {
        headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
      }),
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port: 41_100, token: WORKER_TOKEN }),
      logger,
      fetchImpl: async () =>
        new Response(stream, {
          status: 302,
          headers: { location: "https://evil.example/steal" },
        }),
    });

    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VOICE_COMPANION_UPSTREAM_REDIRECT");
    expect(bodyCancelled).toBe(true);
  });

  it("does not corrupt responses when upstream sends Content-Encoding gzip with compressed Content-Length", async () => {
    const payload = JSON.stringify({
      ok: true,
      voices: Array.from({ length: 40 }, (_, i) => `voice-profile-${i}`),
    });
    const gzipped = gzipSync(Buffer.from(payload, "utf8"));
    let seenAcceptEncoding: string | undefined;

    const { port } = await listenHttpServer((req, res) => {
      seenAcceptEncoding =
        typeof req.headers["accept-encoding"] === "string"
          ? req.headers["accept-encoding"]
          : undefined;
      // Force gzip response even when client asks for identity to prove proxy
      // never forwards a mismatched compressed Content-Length after fetch decompresses.
      res.writeHead(200, {
        "content-type": "application/json",
        "content-encoding": "gzip",
        "content-length": String(gzipped.byteLength),
      });
      res.end(gzipped);
    });

    const host = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const { logger } = makeLogger();
    host.mount({
      prefixes: ["/v1/voice-companion"],
      fetch: (request) =>
        proxyVoiceCompanionRequest({
          request,
          credential: INTERNAL_CREDENTIAL,
          target: () => ({ port, token: WORKER_TOKEN }),
          logger,
        }),
    });
    host.finishStartup();
    closers.push(async () => {
      host.server.closeAllConnections();
      await host.close();
    });

    const clientRes = await fetch(`${host.url}/v1/voice-companion/voices`, {
      headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
    });
    expect(clientRes.status).toBe(200);
    expect(seenAcceptEncoding).toBe("identity");
    expect(await clientRes.text()).toBe(payload);
  });

  it("handles null-body 204 responses and invalid upstreamTimeoutMs without throwing", async () => {
    const { logger } = makeLogger();
    let cancelled = false;
    const fakeResponse = {
      status: 204,
      type: "basic",
      headers: new Headers(),
      body: new ReadableStream({
        cancel() {
          cancelled = true;
        },
      }),
    } as unknown as Response;

    const res = await proxyVoiceCompanionRequest({
      request: new Request(
        "http://127.0.0.1:4319/v1/voice-companion/voices/1",
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
        },
      ),
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port: 41_100, token: WORKER_TOKEN }),
      logger,
      upstreamTimeoutMs: Number.NaN,
      fetchImpl: async () => fakeResponse,
    });
    expect(res.status).toBe(204);
    expect(cancelled).toBe(true);
  });

  it("cancels stalled request body reads and in-flight upstream requests cleanly with 499 on client abort", async () => {
    const { log, logger } = makeLogger();

    // 1. Stalled request body stream aborted via request.signal must not hang.
    let bodyCancelled = false;
    const stalledBody = new ReadableStream<Uint8Array>({
      cancel() {
        bodyCancelled = true;
      },
    });
    const fetchSpy = vi.fn<typeof fetch>();
    const bodyAbort = new AbortController();
    const bodyPromise = proxyVoiceCompanionRequest({
      request: new Request("http://127.0.0.1:4319/v1/voice-companion/voices", {
        method: "POST",
        headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
        body: stalledBody,
        signal: bodyAbort.signal,
        duplex: "half",
      } as RequestInit),
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port: 41_100, token: WORKER_TOKEN }),
      logger,
      fetchImpl: fetchSpy,
    });
    setTimeout(() => bodyAbort.abort(), 30);
    const bodyRes = await bodyPromise;
    expect(bodyRes.status).toBe(499);
    expect(bodyCancelled).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();

    // 2. Client abort while waiting on slow loopback upstream returns 499 with no warn log.
    let upstreamAborted = false;
    const { port } = await listenHttpServer((req) => {
      req.on("close", () => {
        upstreamAborted = true;
      });
    });
    const fetchAbort = new AbortController();
    const fetchPromise = proxyVoiceCompanionRequest({
      request: new Request("http://127.0.0.1:4319/v1/voice-companion/voices", {
        headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
        signal: fetchAbort.signal,
      }),
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port, token: WORKER_TOKEN }),
      logger,
      upstreamTimeoutMs: 10_000,
    });
    setTimeout(() => fetchAbort.abort(), 40);
    const fetchRes = await fetchPromise;
    expect(fetchRes.status).toBe(499);
    await vi.waitFor(() => expect(upstreamAborted).toBe(true));
    expect(log).not.toHaveBeenCalled();
  });
});

describe("Companion local ASR relay hardening", () => {
  it("returns 502 instead of throwing uncaught when upstream resets TCP mid-body after 200 headers", async () => {
    const { port } = await listenHttpServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"text":"partial');
        setTimeout(() => res.destroy(), 20);
      });
    });
    const { logger } = makeLogger();

    const res = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () => `http://127.0.0.1:${port}`,
      logger,
      timeoutMs: 2_000,
    });
    expect(res.status).toBe(502);
    expect(res.headers.get("x-asr-error-code")).toBe("local_asr_failed");
  });

  it("returns 504 local_asr_timeout when upstream stalls mid-body after 200 headers", async () => {
    const { port } = await listenHttpServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"text":"slow');
        // Never finish body.
      });
    });
    const { logger } = makeLogger();

    const res = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () => `http://127.0.0.1:${port}`,
      logger,
      timeoutMs: 120,
    });
    expect(res.status).toBe(504);
    expect(res.headers.get("x-asr-error-code")).toBe("local_asr_timeout");
  });

  it("distinguishes upstream pre-header timeout and upstream HTTP 504 as 504 local_asr_timeout", async () => {
    const { port: hangingPort } = await listenHttpServer((req) => {
      req.resume();
    });
    const { logger } = makeLogger();

    const timeoutRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () => `http://127.0.0.1:${hangingPort}`,
      logger,
      timeoutMs: 120,
    });
    expect(timeoutRes.status).toBe(504);
    expect(timeoutRes.headers.get("x-asr-error-code")).toBe(
      "local_asr_timeout",
    );

    const { port: status504Port } = await listenHttpServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(504, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    const gwTimeoutRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () => `http://127.0.0.1:${status504Port}`,
      logger,
      timeoutMs: 2_000,
    });
    expect(gwTimeoutRes.status).toBe(504);
    expect(gwTimeoutRes.headers.get("x-asr-error-code")).toBe(
      "local_asr_timeout",
    );
  });

  it("returns 499 on client abort across stalled body upload, transcribe callback, and upstream HTTP", async () => {
    const { log, logger } = makeLogger();

    // 1. Stalled multipart body aborted by client.
    let uploadCancelled = false;
    const stalledUpload = new ReadableStream<Uint8Array>({
      cancel() {
        uploadCancelled = true;
      },
    });
    const bodyAbort = new AbortController();
    const bodyPromise = handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({
        contentType: "multipart/form-data; boundary=----test",
        rawBody: stalledUpload,
        signal: bodyAbort.signal,
      }),
      token: "asr-cap-token-0123456789",
      logger,
    });
    setTimeout(() => bodyAbort.abort(), 30);
    const bodyRes = await bodyPromise;
    expect(bodyRes.status).toBe(499);
    expect(uploadCancelled).toBe(true);

    // 2. Direct transcribe callback aborted by client.
    const cbAbort = new AbortController();
    const cbPromise = handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({ signal: cbAbort.signal }),
      token: "asr-cap-token-0123456789",
      transcribe: () => (req) =>
        new Promise((_resolve, reject) => {
          req.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
      logger,
    });
    setTimeout(() => cbAbort.abort(), 30);
    const cbRes = await cbPromise;
    expect(cbRes.status).toBe(499);

    // 3. Slow loopback HTTP upstream aborted by client.
    let upstreamAborted = false;
    let markUpstreamReceived: (() => void) | undefined;
    const upstreamReceived = new Promise<void>((resolve) => {
      markUpstreamReceived = resolve;
    });
    const { port } = await listenHttpServer((req) => {
      markUpstreamReceived?.();
      req.resume();
      req.on("close", () => {
        upstreamAborted = true;
      });
    });
    const httpAbort = new AbortController();
    const httpPromise = handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({ signal: httpAbort.signal }),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () => `http://127.0.0.1:${port}`,
      logger,
      timeoutMs: 10_000,
    });
    await upstreamReceived;
    httpAbort.abort();
    const httpRes = await httpPromise;
    expect(httpRes.status).toBe(499);
    await vi.waitFor(() => expect(upstreamAborted).toBe(true));
    expect(log).not.toHaveBeenCalled();
  });

  it("enforces timeoutMs on direct transcribe callback and returns 504 local_asr_timeout", async () => {
    let signalAborted = false;
    const { logger } = makeLogger();
    const res = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      timeoutMs: 120,
      transcribe: () => (req) =>
        new Promise((_resolve, reject) => {
          req.signal?.addEventListener("abort", () => {
            signalAborted = true;
            reject(req.signal?.reason ?? new Error("Timed out"));
          });
        }),
      logger,
    });
    expect(signalAborted).toBe(true);
    expect(res.status).toBe(504);
    expect(res.headers.get("x-asr-error-code")).toBe("local_asr_timeout");
  });

  it("normalizes /v1 base URLs without doubling /v1 and blocks percent-encoded self-recursion", async () => {
    const seenPaths: string[] = [];
    const { port } = await listenHttpServer((req, res) => {
      seenPaths.push(req.url ?? "");
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "hello from v1", language: "en" }));
      });
    });
    const { logger } = makeLogger();

    const v1Res = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () => `http://127.0.0.1:${port}/v1`,
      logger,
    });
    expect(v1Res.status).toBe(200);
    expect(seenPaths).toEqual(["/v1/audio/transcriptions"]);

    const trailingSlashRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () =>
        `http://127.0.0.1:${port}/v1/audio/transcriptions/`,
      logger,
    });
    expect(trailingSlashRes.status).toBe(200);
    expect(seenPaths[1]).toBe("/v1/audio/transcriptions");

    // Percent-encoded self-relay URL must be rejected (503 unavailable) instead of recursing.
    const fetchSpy = vi.fn<typeof fetch>();
    const selfRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () =>
        "http://127.0.0.1:4319/internal/v1/%76oice-companion/local-asr/tok/v1/audio/transcriptions",
      environment: {},
      fetchImpl: fetchSpy,
      logger,
    });
    expect(selfRes.status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects invalid UTF-8 upstream payloads, spoofed content-types, control chars in language, and redacts unavailable error messages", async () => {
    const { logger } = makeLogger();

    // 1. Spoofed Content-Type substring must be rejected with 400.
    const spoofedCt = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({
        contentType: "text/plain; note=multipart/form-data",
        rawBody: "hello",
      }),
      token: "asr-cap-token-0123456789",
      logger,
    });
    expect(spoofedCt.status).toBe(400);

    // 2. Corrupt non-UTF-8 bytes inside upstream JSON response must fail with 502 instead of silently emitting U+FFFD.
    const { port: badUtf8Port } = await listenHttpServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          Buffer.concat([
            Buffer.from('{"text":"hi ', "ascii"),
            Buffer.from([0xff, 0xfe]),
            Buffer.from('"}', "ascii"),
          ]),
        );
      });
    });
    const badUtf8Res = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () => `http://127.0.0.1:${badUtf8Port}`,
      logger,
    });
    expect(badUtf8Res.status).toBe(502);

    // 3. Control chars in upstream detected language are stripped/ignored safely.
    const { port: ctrlLangPort } = await listenHttpServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "ok", language: "en\r\nX-Inject: 1" }));
      });
    });
    const ctrlLangRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({ language: "en" }),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () => `http://127.0.0.1:${ctrlLangPort}`,
      logger,
    });
    expect(ctrlLangRes.status).toBe(200);
    expect(await ctrlLangRes.json()).toEqual({ text: "ok", language: "en" });

    // 4. CompanionLocalAsrUnavailableError message with token/host path is redacted in HTTP body.
    const leakRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      transcribe: () => async () => {
        throw new CompanionLocalAsrUnavailableError(
          "Failed reading /Users/alice/.linger/asr.bin with Bearer sk-secret-999",
        );
      },
      logger,
    });
    expect(leakRes.status).toBe(503);
    const leakText = await leakRes.text();
    expect(leakText).not.toContain("/Users/alice");
    expect(leakText).not.toContain("sk-secret-999");
  });
});

describe("Companion local TTS relay hardening", () => {
  it("sanitizes non-ASCII/CRLF synthesis metadata headers and unsafe content-type instead of failing 502", async () => {
    const wavBytes = Buffer.from("RIFF0000WAVEfmt ", "ascii");
    const { logger } = makeLogger();
    const res = await handleCompanionLocalTtsRequest({
      request: makeTtsRequest({ input: "Good morning" }),
      token: "tts-secret-token-0123456789",
      synthesize: () => async () => ({
        audioWavBase64: wavBytes.toString("base64"),
        contentType: "text/html; charset=utf-8",
        sampleRate: Number.NaN,
        durationSeconds: 1.0,
        model: "kokoro-\u3042\r\nX-Inject: 1",
        voice: "voice-\u3044",
      }),
      logger,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/wav");
    expect(res.headers.get("x-audio-sample-rate")).toBeNull();
    expect(res.headers.get("x-tts-model")).not.toContain("\r");
    expect(res.headers.get("x-tts-model")).not.toContain("\n");
    expect(Buffer.from(await res.arrayBuffer()).equals(wavBytes)).toBe(true);
  });

  it("rejects control chars in model/voice/language/input and invalid UTF-8 JSON payloads with 400", async () => {
    const { logger } = makeLogger();
    for (const payload of [
      { input: "Hello", model: "kokoro\r\nX-Bad: 1" },
      { input: "Hello", voice: "af_heart\0" },
      { input: "Hello", language: "en\nfr" },
      { input: "Hello\0world" },
    ]) {
      const res = await handleCompanionLocalTtsRequest({
        request: makeTtsRequest(payload),
        token: "tts-secret-token-0123456789",
        synthesize: () => vi.fn(),
        logger,
      });
      expect(res.status).toBe(400);
    }

    const badUtf8Body = Buffer.concat([
      Buffer.from('{"input":"hello ', "ascii"),
      Buffer.from([0xff, 0xfe]),
      Buffer.from('"}', "ascii"),
    ]);
    const badUtf8Res = await handleCompanionLocalTtsRequest({
      request: makeTtsRequest(badUtf8Body),
      token: "tts-secret-token-0123456789",
      synthesize: () => vi.fn(),
      logger,
    });
    expect(badUtf8Res.status).toBe(400);
  });

  it("rejects corrupt non-base64 synthesis output and attaches x-tts-error-code on empty/corrupt 502", async () => {
    const { logger } = makeLogger();

    const corruptRes = await handleCompanionLocalTtsRequest({
      request: makeTtsRequest({ input: "Hello" }),
      token: "tts-secret-token-0123456789",
      synthesize: () => async () => ({
        audioWavBase64: "!!!not-valid-base64!!!",
        contentType: "audio/wav",
        sampleRate: 24_000,
        durationSeconds: 1,
        model: "kokoro",
        voice: "af_heart",
      }),
      logger,
    });
    expect(corruptRes.status).toBe(502);
    expect(corruptRes.headers.get("x-tts-error-code")).toBe("local_tts_failed");

    const emptyRes = await handleCompanionLocalTtsRequest({
      request: makeTtsRequest({ input: "Hello" }),
      token: "tts-secret-token-0123456789",
      synthesize: () => async () => ({
        audioWavBase64: "",
        contentType: "audio/wav",
        sampleRate: 24_000,
        durationSeconds: 0,
        model: "kokoro",
        voice: "af_heart",
      }),
      logger,
    });
    expect(emptyRes.status).toBe(502);
    expect(emptyRes.headers.get("x-tts-error-code")).toBe("local_tts_failed");
  });

  it("handles client abort without hanging, redacts unavailable error messages, and supports synthesis timeout", async () => {
    const { log, logger } = makeLogger();

    // 1. Stalled body stream aborted by client returns 499 cleanly.
    let cancelled = false;
    const stalled = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const bodyAbort = new AbortController();
    const bodyPromise = handleCompanionLocalTtsRequest({
      request: makeTtsRequest(null, {
        rawBody: stalled,
        signal: bodyAbort.signal,
      }),
      token: "tts-secret-token-0123456789",
      synthesize: () => vi.fn(),
      logger,
    });
    setTimeout(() => bodyAbort.abort(), 30);
    const bodyRes = await bodyPromise;
    expect(bodyRes.status).toBe(499);
    expect(cancelled).toBe(true);

    // 2. Client abort during synthesis returns 499 without warn log.
    const synthAbort = new AbortController();
    const synthPromise = handleCompanionLocalTtsRequest({
      request: makeTtsRequest(
        { input: "Long chapter" },
        { signal: synthAbort.signal },
      ),
      token: "tts-secret-token-0123456789",
      synthesize: () => (req) =>
        new Promise((_resolve, reject) => {
          req.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
      logger,
    });
    setTimeout(() => synthAbort.abort(), 30);
    const synthRes = await synthPromise;
    expect(synthRes.status).toBe(499);
    expect(log).not.toHaveBeenCalled();

    // 3. Synthesis timeout returns 504 local_tts_timeout.
    const timeoutRes = await handleCompanionLocalTtsRequest({
      request: makeTtsRequest({ input: "Slow synthesis" }),
      token: "tts-secret-token-0123456789",
      timeoutMs: 110,
      synthesize: () => (req) =>
        new Promise((_resolve, reject) => {
          req.signal?.addEventListener("abort", () =>
            reject(req.signal?.reason ?? new Error("Timed out")),
          );
        }),
      logger,
    });
    expect(timeoutRes.status).toBe(504);
    expect(timeoutRes.headers.get("x-tts-error-code")).toBe(
      "local_tts_timeout",
    );

    // 4. Redacts secrets/host paths from CompanionLocalTtsUnavailableError response body.
    const leakRes = await handleCompanionLocalTtsRequest({
      request: makeTtsRequest({ input: "Hello" }),
      token: "tts-secret-token-0123456789",
      synthesize: () => async () => {
        throw new CompanionLocalTtsUnavailableError(
          "No local TTS model at /home/alice/.linger/tts.bin (Bearer sk-secret-abc)",
        );
      },
      logger,
    });
    expect(leakRes.status).toBe(503);
    const leakText = await leakRes.text();
    expect(leakText).toContain("No local TTS model");
    expect(leakText).not.toContain("/home/alice");
    expect(leakText).not.toContain("sk-secret-abc");
  });
});

describe("sanitizeErrorForLog privacy and bounding hardening", () => {
  it("redacts headers, credentials, query secrets, capability tokens, loopback URLs, host paths, URL-encoded secrets, CRLF, and caps length", () => {
    const secret = "s3cr3t/val+with=chars";
    const encodedSecret = encodeURIComponent(secret);
    const raw =
      `Basic dXNlcjpwYXNz Cookie: sid=cookie123 Set-Cookie: auth=setcookie456 ` +
      `X-Api-Key: xapikey789 sk-proj-abc123456789 ` +
      `http://admin:hunter2@127.0.0.1:43191/internal/v1/voice-companion/local-asr/cap-tok-999/v1/audio/transcriptions?api_key=qsecret1&token=qtok2 ` +
      `/Users/alice/private/clip.wav /home/bob/secret.key C:\\Users\\carol\\AppData\\key.txt ` +
      `encoded=${encodedSecret}\r\nFORGED_LOG_LINE ` +
      "z".repeat(1_200);

    const sanitized = sanitizeErrorForLog(new Error(raw), [secret]);
    const serialized = JSON.stringify(sanitized);

    for (const leaked of [
      "dXNlcjpwYXNz",
      "cookie123",
      "setcookie456",
      "xapikey789",
      "sk-proj-abc123456789",
      "hunter2",
      "127.0.0.1:43191",
      "cap-tok-999",
      "qsecret1",
      "qtok2",
      "/Users/alice",
      "/home/bob",
      "C:\\Users\\carol",
      encodedSecret,
      "\r",
      "\n",
    ]) {
      expect(serialized).not.toContain(leaked);
    }
    expect(typeof sanitized.message).toBe("string");
    expect((sanitized.message as string).length).toBeLessThanOrEqual(512);
    expect(serialized).toContain("[REDACTED]");
  });
});

describe("runtime-probe hardening", () => {
  it("never throws on NUL bytes in env paths, ignores directory entrypoints, and inspects AggregateError and cyclic causes", () => {
    const dir = makeTempDir("linger-voice-probe-hardening-");
    // Create dist/main.js as a directory instead of a file.
    const fakeEntryDir = path.join(dir, "runtime", "dist", "main.js");
    mkdirSync(fakeEntryDir, { recursive: true });

    expect(() =>
      resolveVoiceRuntime(
        {
          LINGER_VOICE_RUNTIME_DIR: `${dir}\0evil`,
          LINGER_OPTIONAL_PACKS_DIR: `${dir}\0packs`,
          LINGER_HOME: `${dir}\0home`,
        },
        {
          resolveSpecifier: () => {
            throw Object.assign(new Error("missing"), {
              code: "ERR_MODULE_NOT_FOUND",
            });
          },
          homeDir: dir,
        },
      ),
    ).not.toThrow();

    const dirEntryResult = resolveVoiceRuntime(
      { LINGER_VOICE_RUNTIME_DIR: path.join(dir, "runtime") },
      {
        resolveSpecifier: () => {
          throw Object.assign(new Error("missing"), {
            code: "ERR_MODULE_NOT_FOUND",
          });
        },
        homeDir: dir,
      },
    );
    expect(dirEntryResult).toBeUndefined();

    const agg = new AggregateError(
      [
        new Error("first transient"),
        Object.assign(new Error("missing voice"), {
          code: "ERR_MODULE_NOT_FOUND",
        }),
      ],
      "all failed",
    );
    expect(nonRetryableVoiceWorkerErrorCode(agg)).toBe("ERR_MODULE_NOT_FOUND");

    const cyclic: Record<string, unknown> = { message: "loop" };
    cyclic.cause = cyclic;
    expect(nonRetryableVoiceWorkerErrorCode(cyclic)).toBeUndefined();
  });
});

describe("Voice service & config hardening", () => {
  it("rejects non-loopback VOICE_LOCAL_TTS_URL for companion and skips control-char LINGER_OMLX_DESCRIPTOR_FILE", async () => {
    const env = {
      LINGER_SECRET_SEED: "voice-service-hardening-seed-0123456789",
      TEAMHUB_BASE_URL: "http://teamhub.test",
      VOICE_LOCAL_TTS_URL: "https://remote.evil.example/v1/audio/speech",
    };

    const llmEnv = resolveCompanionLocalLlmEnv({
      LINGER_OMLX_DESCRIPTOR_FILE: "/tmp/bad\0descriptor.json",
      MEMORY_LOCAL_OMLX_DESCRIPTOR_FILE: "/tmp/clean-descriptor.json",
    });
    expect(llmEnv.LINGER_OMLX_DESCRIPTOR_FILE).toBe(
      "/tmp/clean-descriptor.json",
    );

    class FakeWorker extends EventEmitter {
      kill = vi.fn(() => true);
    }
    const spawned: Array<{
      worker: VoiceWorker;
      spec: VoiceWorkerSpawn;
      child: FakeWorker;
    }> = [];
    const host = await startHttpHost({ host: "127.0.0.1", port: 0 });
    let nextPort = 44_000;
    const { logger } = makeLogger();
    const service = await startVoiceService({
      logger,
      http: host,
      environment: env,
      fetch: async () => Response.json({}),
      installModels: async () => undefined,
      modelsInstalled: () => true,
      probeWorker: async () => true,
      allocatePort: async () => nextPort++,
      superviseCompanion: true,
      spawnWorker: (worker, spec) => {
        const child = new FakeWorker();
        spawned.push({ worker, spec, child });
        return child as unknown as ChildProcess;
      },
    });
    host.finishStartup();
    try {
      await vi.waitFor(() =>
        expect(spawned.some((s) => s.worker === "companion")).toBe(true),
      );
      const companion = spawned.find((s) => s.worker === "companion")!;
      expect(companion.spec.env.VOICE_LOCAL_TTS_URL).toBe(
        `${host.url}${COMPANION_LOCAL_TTS_PATH}`,
      );
      expect(companion.spec.env.VOICE_LOCAL_TTS_TOKEN).toBeTruthy();
    } finally {
      const stopP = service.stop();
      for (const { child } of spawned) child.emit("exit", 0, null);
      await stopP;
      await host.close();
    }
  });

  it("coalesces concurrent worker health probes, blocks 302 health probe redirects, and stops reconcile wait on client abort", async () => {
    const env = {
      LINGER_SECRET_SEED: "voice-service-probe-seed-0123456789abcdef",
      TEAMHUB_BASE_URL: "http://teamhub.test",
    };

    // 1. Concurrent readiness checks share a single in-flight probe per worker port.
    class FakeWorker extends EventEmitter {
      kill = vi.fn(() => true);
    }
    const children: FakeWorker[] = [];
    let probeCalls = 0;
    let releaseProbe!: () => void;
    let mountedRoute!: HttpRoute;
    const { logger } = makeLogger();
    let nextPort = 45_000;
    const service = await startVoiceService({
      logger,
      http: {
        url: "http://127.0.0.1:4319",
        mount: (route: HttpRoute) => {
          mountedRoute = route;
          return () => {};
        },
        mountUpgrade: () => () => {},
      } as unknown as HttpHost,
      environment: env,
      fetch: async () => Response.json({ xai_api_key: "xai-test-key" }),
      installModels: async () => undefined,
      modelsInstalled: () => true,
      allocatePort: async () => nextPort++,
      probeWorker: async () => {
        probeCalls += 1;
        await new Promise<void>((resolve) => {
          releaseProbe = resolve;
        });
        return true;
      },
      spawnWorker: () => {
        const child = new FakeWorker();
        children.push(child);
        return child as unknown as ChildProcess;
      },
    });
    try {
      await service.reconcile();
      await vi.waitFor(() => expect(children.length).toBeGreaterThanOrEqual(2));

      const probes = Array.from({ length: 8 }, () =>
        Promise.resolve(mountedRoute.readiness!()),
      );
      await vi.waitFor(() => expect(probeCalls).toBe(1));
      releaseProbe();
      const results = await Promise.all(probes);
      expect(results.every((r) => r.ready)).toBe(true);
      expect(probeCalls).toBe(1);
    } finally {
      const stopP = service.stop();
      for (const child of children) child.emit("exit", 0, null);
      await stopP;
    }

    // 2. Default probeVoiceWorker rejects a 302 redirect on a real loopback server.
    const { port: redirectPort } = await listenHttpServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${okPort}/` });
      res.end();
    });
    const { port: okPort } = await listenHttpServer((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    });
    const redirectHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const redirectChildren: FakeWorker[] = [];
    const redirectService = await startVoiceService({
      logger,
      http: redirectHost,
      environment: env,
      fetch: async () => Response.json({ xai_api_key: "xai-test-key" }),
      installModels: async () => undefined,
      modelsInstalled: () => true,
      allocatePort: async () => redirectPort,
      spawnWorker: () => {
        const child = new FakeWorker();
        redirectChildren.push(child);
        return child as unknown as ChildProcess;
      },
    });
    redirectHost.finishStartup();
    try {
      await redirectService.reconcile();
      await vi.waitFor(() =>
        expect(redirectChildren.length).toBeGreaterThanOrEqual(2),
      );
      const readyz = await fetch(`${redirectHost.url}/readyz`);
      expect(readyz.status).toBe(503);
    } finally {
      const stopP = redirectService.stop();
      for (const child of redirectChildren) child.emit("exit", 0, null);
      await stopP;
      await redirectHost.close();
    }

    // 3. Aborting POST /v1/voice/workers:reconcile exits the 20s poll loop promptly.
    vi.useFakeTimers();
    const waitChildren: FakeWorker[] = [];
    let waitProbes = 0;
    let mountedFetch!: (req: Request) => Response | Promise<Response>;
    const waitService = await startVoiceService({
      logger,
      http: {
        url: "http://127.0.0.1:4319",
        mount: (route: HttpRoute) => {
          mountedFetch = route.fetch;
          return () => {};
        },
        mountUpgrade: () => () => {},
      } as unknown as HttpHost,
      environment: env,
      fetch: async () => Response.json({ xai_api_key: "xai-test-key" }),
      installModels: async () => undefined,
      modelsInstalled: () => true,
      allocatePort: async () => 46_000,
      probeWorker: async () => {
        waitProbes += 1;
        return false;
      },
      spawnWorker: () => {
        const child = new FakeWorker();
        waitChildren.push(child);
        return child as unknown as ChildProcess;
      },
    });
    await vi.advanceTimersByTimeAsync(0);
    const abortCtrl = new AbortController();
    const reconcilePromise = Promise.resolve(
      mountedFetch(
        new Request("http://127.0.0.1:4319/v1/voice/workers:reconcile", {
          method: "POST",
          headers: {
            authorization: `Bearer ${serviceCredential("node-services-internal", env)}`,
          },
          signal: abortCtrl.signal,
        }),
      ),
    );
    await vi.advanceTimersByTimeAsync(300);
    const probesAtAbort = waitProbes;
    abortCtrl.abort();
    const abortedRes = await reconcilePromise;
    expect(abortedRes.status).toBe(200);
    expect(await abortedRes.json()).toEqual({ ready: false });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(waitProbes).toBe(probesAtAbort);

    const stopWait = waitService.stop();
    for (const child of waitChildren) child.emit("exit", 0, null);
    await stopWait;
  });

  it("aborts stalled post-header provider-keys body on stop() and normalizes SIMPLEX_REGION casing", async () => {
    expect(readVoiceConfig({ SIMPLEX_REGION: " CN " }).region).toBe("cn");

    const env = {
      LINGER_SECRET_SEED: "voice-service-stop-seed-0123456789abcdef",
      TEAMHUB_BASE_URL: "http://teamhub.test",
    };
    let streamCancelled = false;
    const host = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const { logger } = makeLogger();
    class FakeWorker extends EventEmitter {
      kill = vi.fn(() => true);
    }
    const children: FakeWorker[] = [];
    const service = await startVoiceService({
      logger,
      http: host,
      environment: env,
      installModels: async () => undefined,
      modelsInstalled: () => true,
      probeWorker: async () => true,
      allocatePort: async () => 47_000,
      spawnWorker: () => {
        const child = new FakeWorker();
        children.push(child);
        return child as unknown as ChildProcess;
      },
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              streamCancelled = true;
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const reconcilePromise = service.reconcile();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const stopPromise = service.stop();
    for (const child of children) child.emit("exit", 0, null);
    await stopPromise;

    const settled = await Promise.race([
      reconcilePromise.then(() => "settled"),
      new Promise<string>((resolve) => setTimeout(() => resolve("hung"), 300)),
    ]);
    expect(settled).toBe("settled");
    expect(streamCancelled).toBe(true);
    await host.close();
  });
});

describe("PR #2474 R2 review fixes (P1-1, P2-1, P2-2, P2-3)", () => {
  it("P1-1: direct ASR callback ignoring signal still honors timeoutMs and client abort, suppresses late rejection, and never returns 200 after abort", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const { logger } = makeLogger();

    try {
      // 1. Callback ignores signal and later rejects after timeoutMs -> 504 promptly, zero unhandledRejection.
      let rejectLateTimeout!: (err: Error) => void;
      const timeoutStarted = Date.now();
      const timeoutRes = await handleCompanionLocalAsrRequest({
        request: makeMultipartAsrRequest({}),
        token: "asr-cap-token-0123456789",
        timeoutMs: 110,
        transcribe: () => () =>
          new Promise((_resolve, reject) => {
            rejectLateTimeout = reject;
          }),
        logger,
      });
      expect(Date.now() - timeoutStarted).toBeLessThan(800);
      expect(timeoutRes.status).toBe(504);
      expect(timeoutRes.headers.get("x-asr-error-code")).toBe(
        "local_asr_timeout",
      );
      rejectLateTimeout(new Error("late asr failure after timeout"));

      // 2. Callback ignores signal on client abort -> 499 promptly, zero unhandledRejection on late reject.
      let rejectLateAbort!: (err: Error) => void;
      const clientAbort = new AbortController();
      const abortPromise = handleCompanionLocalAsrRequest({
        request: makeMultipartAsrRequest({ signal: clientAbort.signal }),
        token: "asr-cap-token-0123456789",
        timeoutMs: 5_000,
        transcribe: () => () =>
          new Promise((_resolve, reject) => {
            rejectLateAbort = reject;
          }),
        logger,
      });
      setTimeout(() => clientAbort.abort(), 30);
      const abortRes = await abortPromise;
      expect(abortRes.status).toBe(499);
      expect(abortRes.headers.get("x-asr-error-code")).toBe(
        "request_cancelled",
      );
      rejectLateAbort(new Error("late asr failure after abort"));

      // 3. Callback resolves synchronously after aborting request.signal -> must return 499, NEVER 200.
      const raceAbort = new AbortController();
      const raceRes = await handleCompanionLocalAsrRequest({
        request: makeMultipartAsrRequest({ signal: raceAbort.signal }),
        token: "asr-cap-token-0123456789",
        timeoutMs: 5_000,
        transcribe: () => async () => {
          raceAbort.abort();
          return { text: "stale transcript", language: "en" };
        },
        logger,
      });
      expect(raceRes.status).toBe(499);

      // 4. Callback resolves right after timeoutMs expires -> must return 504, NEVER 200.
      const lateTimeoutRes = await handleCompanionLocalAsrRequest({
        request: makeMultipartAsrRequest({}),
        token: "asr-cap-token-0123456789",
        timeoutMs: 100,
        transcribe: () => async () => {
          await new Promise((resolve) => setTimeout(resolve, 130));
          return { text: "too-late transcript", language: "en" };
        },
        logger,
      });
      expect(lateTimeoutRes.status).toBe(504);

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("P1-1: direct TTS callback ignoring signal still honors timeoutMs and client abort, suppresses late rejection, and never returns 200 after abort", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    const { logger } = makeLogger();
    const wavBase64 = Buffer.from("RIFF0000WAVEfmt ", "ascii").toString(
      "base64",
    );

    try {
      // 1. Callback ignores signal and later rejects after timeoutMs -> 504 promptly, zero unhandledRejection.
      let rejectLateTimeout!: (err: Error) => void;
      const timeoutStarted = Date.now();
      const timeoutRes = await handleCompanionLocalTtsRequest({
        request: makeTtsRequest({ input: "Slow local TTS" }),
        token: "tts-secret-token-0123456789",
        timeoutMs: 110,
        synthesize: () => () =>
          new Promise((_resolve, reject) => {
            rejectLateTimeout = reject;
          }),
        logger,
      });
      expect(Date.now() - timeoutStarted).toBeLessThan(800);
      expect(timeoutRes.status).toBe(504);
      expect(timeoutRes.headers.get("x-tts-error-code")).toBe(
        "local_tts_timeout",
      );
      rejectLateTimeout(new Error("late tts failure after timeout"));

      // 2. Callback ignores signal on client abort -> 499 promptly, zero unhandledRejection on late reject.
      let rejectLateAbort!: (err: Error) => void;
      const clientAbort = new AbortController();
      const abortPromise = handleCompanionLocalTtsRequest({
        request: makeTtsRequest(
          { input: "Interrupted TTS" },
          { signal: clientAbort.signal },
        ),
        token: "tts-secret-token-0123456789",
        timeoutMs: 5_000,
        synthesize: () => () =>
          new Promise((_resolve, reject) => {
            rejectLateAbort = reject;
          }),
        logger,
      });
      setTimeout(() => clientAbort.abort(), 30);
      const abortRes = await abortPromise;
      expect(abortRes.status).toBe(499);
      expect(abortRes.headers.get("x-tts-error-code")).toBe(
        "request_cancelled",
      );
      rejectLateAbort(new Error("late tts failure after abort"));

      // 3. Callback resolves right after aborting request.signal -> must return 499, NEVER 200.
      const raceAbort = new AbortController();
      const raceRes = await handleCompanionLocalTtsRequest({
        request: makeTtsRequest(
          { input: "Same-tick cancel" },
          { signal: raceAbort.signal },
        ),
        token: "tts-secret-token-0123456789",
        timeoutMs: 5_000,
        synthesize: () => async () => {
          raceAbort.abort();
          return {
            audioWavBase64: wavBase64,
            contentType: "audio/wav",
            sampleRate: 24_000,
            durationSeconds: 1,
            model: "kokoro",
            voice: "af_heart",
          };
        },
        logger,
      });
      expect(raceRes.status).toBe(499);

      // 4. Callback resolves right after timeoutMs expires -> must return 504, NEVER 200.
      const lateTimeoutRes = await handleCompanionLocalTtsRequest({
        request: makeTtsRequest({ input: "Too-late synthesis" }),
        token: "tts-secret-token-0123456789",
        timeoutMs: 100,
        synthesize: () => async () => {
          await new Promise((resolve) => setTimeout(resolve, 130));
          return {
            audioWavBase64: wavBase64,
            contentType: "audio/wav",
            sampleRate: 24_000,
            durationSeconds: 1,
            model: "kokoro",
            voice: "af_heart",
          };
        },
        logger,
      });
      expect(lateTimeoutRes.status).toBe(504);

      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("P2-1: companion proxy passes through 304 Not Modified with null body while still blocking 3xx redirects, and ASR relay still rejects 304", async () => {
    const { logger } = makeLogger();
    let strayCancelled = false;
    const fake304 = {
      status: 304,
      type: "basic",
      headers: new Headers({ "cache-control": "max-age=60" }),
      body: new ReadableStream({
        cancel() {
          strayCancelled = true;
        },
      }),
    } as unknown as Response;

    const notModifiedRes = await proxyVoiceCompanionRequest({
      request: new Request("http://127.0.0.1:4319/v1/voice-companion/voices", {
        headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
      }),
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port: 41_100, token: WORKER_TOKEN }),
      logger,
      fetchImpl: async () => fake304,
    });
    expect(notModifiedRes.status).toBe(304);
    expect(notModifiedRes.body).toBeNull();
    expect(notModifiedRes.headers.get("cache-control")).toBe("max-age=60");
    expect(strayCancelled).toBe(true);

    for (const redirectStatus of [300, 301, 302, 303, 307, 308]) {
      let bodyCancelled = false;
      const res = await proxyVoiceCompanionRequest({
        request: new Request(
          "http://127.0.0.1:4319/v1/voice-companion/voices",
          {
            headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
          },
        ),
        credential: INTERNAL_CREDENTIAL,
        target: () => ({ port: 41_100, token: WORKER_TOKEN }),
        logger,
        fetchImpl: async () =>
          new Response(
            new ReadableStream({
              cancel() {
                bodyCancelled = true;
              },
            }),
            {
              status: redirectStatus,
              headers: { location: "https://evil.example/redirect" },
            },
          ),
      });
      expect(res.status).toBe(502);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("VOICE_COMPANION_UPSTREAM_REDIRECT");
      expect(bodyCancelled).toBe(true);
    }

    // ASR relay still rejects upstream 304 via !upstreamRes.ok.
    const asr304Res = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () => "http://127.0.0.1:18771",
      fetchImpl: async () => new Response(null, { status: 304 }),
      logger,
    });
    expect(asr304Res.status).toBe(502);
    expect(asr304Res.headers.get("x-asr-error-code")).toBe("local_asr_failed");
  });

  it("P2-2: blocks double/triple-encoded traversal and malformed percent escapes while allowing valid encoded segments and blocking double-encoded ASR self-recursion", async () => {
    const fetchSpy = vi.fn<typeof fetch>(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
    );
    const { logger } = makeLogger();

    for (const badUrl of [
      "http://127.0.0.1:4319/v1/voice-companion/voices/%252e%252e%252fsecret",
      "http://127.0.0.1:4319/v1/voice-companion/voices/%252e%252e",
      "http://127.0.0.1:4319/v1/voice-companion/voices/%255c..%255csecret",
      "http://127.0.0.1:4319/v1/voice-companion/voices/clip%2500.wav",
      "http://127.0.0.1:4319/v1/voice-companion/voices/%25252e%25252e%25252fsecret",
      "http://127.0.0.1:4319/v1/voice-companion/voices/%25252525252e%25252525252e",
      "http://127.0.0.1:4319/v1/voice-companion/voices/%E0%A4%A",
      "http://127.0.0.1:4319/v1/voice-companion/voices/%ZZ",
    ]) {
      const res = await proxyVoiceCompanionRequest({
        request: new Request(badUrl, {
          headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
        }),
        credential: INTERNAL_CREDENTIAL,
        target: () => ({ port: 41_100, token: WORKER_TOKEN }),
        logger,
        fetchImpl: fetchSpy,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("INVALID_REQUEST_URL");
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Legitimate non-traversal encoded segment and query string remain allowed.
    const validRes = await proxyVoiceCompanionRequest({
      request: new Request(
        "http://127.0.0.1:4319/v1/voice-companion/voices/my%20voice-1?mode=duo&tag=a%20b",
        {
          headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
        },
      ),
      credential: INTERNAL_CREDENTIAL,
      target: () => ({ port: 41_100, token: WORKER_TOKEN }),
      logger,
      fetchImpl: fetchSpy,
    });
    expect(validRes.status).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // Double-encoded ASR self-recursion URL must be rejected without calling fetch.
    const asrFetchSpy = vi.fn<typeof fetch>();
    const asrSelfRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () =>
        "http://127.0.0.1:4319/internal/v1/%2576oice-companion/local-asr/tok/v1/audio/transcriptions",
      environment: {},
      fetchImpl: asrFetchSpy,
      logger,
    });
    expect(asrSelfRes.status).toBe(503);
    expect(asrFetchSpy).not.toHaveBeenCalled();
  });

  it("P2-3: single-flight health probe unblocks aborted caller immediately while non-aborted caller receives the shared probe result", async () => {
    const env = {
      LINGER_SECRET_SEED: "voice-service-r2-singleflight-seed-0123456789",
      TEAMHUB_BASE_URL: "http://teamhub.test",
    };
    class FakeWorker extends EventEmitter {
      kill = vi.fn(() => true);
    }
    const children: FakeWorker[] = [];
    let probeCalls = 0;
    let mountedRoute!: HttpRoute;
    const { logger } = makeLogger();
    let nextPort = 48_000;
    const service = await startVoiceService({
      logger,
      http: {
        url: "http://127.0.0.1:4319",
        mount: (route: HttpRoute) => {
          mountedRoute = route;
          return () => {};
        },
        mountUpgrade: () => () => {},
      } as unknown as HttpHost,
      environment: env,
      fetch: async () => Response.json({ xai_api_key: "xai-test-key" }),
      installModels: async () => undefined,
      modelsInstalled: () => true,
      allocatePort: async () => nextPort++,
      probeWorker: async () => {
        probeCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 160));
        return true;
      },
      spawnWorker: () => {
        const child = new FakeWorker();
        children.push(child);
        return child as unknown as ChildProcess;
      },
    });

    try {
      await service.reconcile();
      await vi.waitFor(() => expect(children.length).toBeGreaterThanOrEqual(2));

      const authHeader = `Bearer ${serviceCredential("node-services-internal", env)}`;
      const callerAAbort = new AbortController();
      const callerAStarted = Date.now();
      const callerAPromise = Promise.resolve(
        mountedRoute.fetch(
          new Request("http://127.0.0.1:4319/v1/voice/workers:reconcile", {
            method: "POST",
            headers: { authorization: authHeader },
            signal: callerAAbort.signal,
          }),
        ),
      );
      const callerBPromise = Promise.resolve(
        mountedRoute.fetch(
          new Request("http://127.0.0.1:4319/v1/voice/workers:reconcile", {
            method: "POST",
            headers: { authorization: authHeader },
          }),
        ),
      );

      await vi.waitFor(() => expect(probeCalls).toBe(1));
      callerAAbort.abort();

      const callerARes = await callerAPromise;
      const callerAElapsedMs = Date.now() - callerAStarted;
      expect(callerARes.status).toBe(200);
      expect(await callerARes.json()).toEqual({ ready: false });
      expect(callerAElapsedMs).toBeLessThan(80);

      const callerBRes = await callerBPromise;
      expect(callerBRes.status).toBe(200);
      expect(await callerBRes.json()).toEqual({ ready: true });
      expect(probeCalls).toBe(1);
    } finally {
      const stopP = service.stop();
      for (const child of children) child.emit("exit", 0, null);
      await stopP;
    }
  });
});

describe("PR #2474 R3 review fix (literal %25 preservation)", () => {
  it("accepts valid wire-encoded literal %25 segments in companion proxy and ASR endpoint normalization", async () => {
    const seenUrls: string[] = [];
    const fetchSpy = vi.fn<typeof fetch>(async (input) => {
      seenUrls.push(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url,
      );
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    const { logger } = makeLogger();

    for (const validSegment of [
      "100%25",
      "discount-50%25-off",
      "a%25b",
      "%E4%B8%AD%E6%96%87-100%25",
    ]) {
      const res = await proxyVoiceCompanionRequest({
        request: new Request(
          `http://127.0.0.1:4319/v1/voice-companion/voices/${validSegment}`,
          {
            headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
          },
        ),
        credential: INTERNAL_CREDENTIAL,
        target: () => ({ port: 41_100, token: WORKER_TOKEN }),
        logger,
        fetchImpl: fetchSpy,
      });
      expect(res.status).toBe(200);
    }
    expect(seenUrls).toEqual([
      "http://127.0.0.1:41100/v1/voice-companion/voices/100%25",
      "http://127.0.0.1:41100/v1/voice-companion/voices/discount-50%25-off",
      "http://127.0.0.1:41100/v1/voice-companion/voices/a%25b",
      "http://127.0.0.1:41100/v1/voice-companion/voices/%E4%B8%AD%E6%96%87-100%25",
    ]);

    const seenAsrPaths: string[] = [];
    const { port } = await listenHttpServer((req, res) => {
      seenAsrPaths.push(req.url ?? "");
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "percent ok", language: "en" }));
      });
    });
    const asrRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () =>
        `http://127.0.0.1:${port}/models/100%25-ready`,
      logger,
    });
    expect(asrRes.status).toBe(200);
    expect(seenAsrPaths).toEqual([
      "/models/100%25-ready/v1/audio/transcriptions",
    ]);
  });

  it("still blocks smuggled traversal beside literal %25, wire-malformed escapes, bare %, deep nesting, and ASR self-recursion beside %25", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const { logger } = makeLogger();

    for (const badSegment of [
      "foo%25252fbar%25",
      "foo%25255cbar%25",
      "%252500%25",
      "foo%25E0%252fbar%25",
      "%ZZ",
      "%E0%A4%A",
      "100%",
      "%25252525252e%25252525252e",
    ]) {
      const res = await proxyVoiceCompanionRequest({
        request: new Request(
          `http://127.0.0.1:4319/v1/voice-companion/voices/${badSegment}`,
          {
            headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
          },
        ),
        credential: INTERNAL_CREDENTIAL,
        target: () => ({ port: 41_100, token: WORKER_TOKEN }),
        logger,
        fetchImpl: fetchSpy,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("INVALID_REQUEST_URL");
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    const asrFetchSpy = vi.fn<typeof fetch>();
    const asrSelfRes = await handleCompanionLocalAsrRequest({
      request: makeMultipartAsrRequest({}),
      token: "asr-cap-token-0123456789",
      getReconciledLocalAsrUrl: () =>
        "http://127.0.0.1:4319/internal/v1/%2576oice-companion/local-asr/100%25/v1/audio/transcriptions",
      environment: {},
      fetchImpl: asrFetchSpy,
      logger,
    });
    expect(asrSelfRes.status).toBe(503);
    expect(asrFetchSpy).not.toHaveBeenCalled();
  });

  it("R4: rejects nested invalid and overlong UTF-8 hex escapes in companion proxy and ASR endpoint normalization", async () => {
    const fetchSpy = vi.fn<typeof fetch>();
    const { logger } = makeLogger();

    for (const badNestedUtf8 of [
      "%25C0%25AE",
      "%25E0%25A4%25A",
      "foo%25E0%25A4%25A",
      "foo%25E0%252fbar%25",
    ]) {
      const res = await proxyVoiceCompanionRequest({
        request: new Request(
          `http://127.0.0.1:4319/v1/voice-companion/voices/${badNestedUtf8}`,
          {
            headers: { authorization: `Bearer ${INTERNAL_CREDENTIAL}` },
          },
        ),
        credential: INTERNAL_CREDENTIAL,
        target: () => ({ port: 41_100, token: WORKER_TOKEN }),
        logger,
        fetchImpl: fetchSpy,
      });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string } };
      expect(body.error.code).toBe("INVALID_REQUEST_URL");

      const asrRes = await handleCompanionLocalAsrRequest({
        request: makeMultipartAsrRequest({}),
        token: "asr-cap-token-0123456789",
        getReconciledLocalAsrUrl: () =>
          `http://127.0.0.1:18771/models/${badNestedUtf8}`,
        environment: {},
        fetchImpl: fetchSpy,
        logger,
      });
      expect(asrRes.status).toBe(503);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
