import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import http, {
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DaemonControlRequester } from "../local-vaults.js";
import type { Logger } from "../log.js";
import { handleConversationStreamSse } from "./conversation-v2.js";
import {
  handleHerdrCoreEventsSse,
  MAX_ACTIVE_SSE_STREAMS,
} from "./events-sse.js";
import {
  HerdrCoreLocalBridge,
  type HerdrCorePowerMonitor,
} from "./local-bridge.js";
import { HerdrCoreFramedSession } from "./protocol.js";

const silentLog: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

interface MockSseRequest extends EventEmitter {
  method: string;
  url: string;
  headers: Record<string, string>;
  aborted: boolean;
  destroyed: boolean;
  complete: boolean;
  socket: {
    destroyed: boolean;
    setTimeout: ReturnType<typeof vi.fn>;
  };
  setTimeout: ReturnType<typeof vi.fn>;
}

interface MockSseResponse extends EventEmitter {
  statusCode: number;
  headers: OutgoingHttpHeaders;
  headersSent: boolean;
  writableEnded: boolean;
  writableFinished: boolean;
  destroyed: boolean;
  writableLength: number;
  chunks: string[];
  setTimeout: ReturnType<typeof vi.fn>;
  writeHead: ReturnType<typeof vi.fn>;
  flushHeaders: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
}

function createMockSsePair(
  overrides: {
    readonly req?: Partial<MockSseRequest>;
    readonly res?: Partial<MockSseResponse>;
  } = {},
): {
  readonly req: MockSseRequest;
  readonly res: MockSseResponse;
} {
  const req = Object.assign(new EventEmitter(), {
    method: "GET",
    url: "/herdr-core/terminal/conversation/stream?address=t1&from=0",
    headers: {},
    aborted: false,
    destroyed: false,
    complete: false,
    socket: {
      destroyed: false,
      setTimeout: vi.fn(),
    },
    setTimeout: vi.fn(),
    ...overrides.req,
  }) as MockSseRequest;

  const chunks: string[] = [];
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0,
    headers: {},
    headersSent: false,
    writableEnded: false,
    writableFinished: false,
    destroyed: false,
    writableLength: 0,
    chunks,
    setTimeout: vi.fn(),
    writeHead: vi.fn((status: number, headers: OutgoingHttpHeaders = {}) => {
      res.statusCode = status;
      res.headers = headers;
      res.headersSent = true;
      return res;
    }),
    flushHeaders: vi.fn(),
    write: vi.fn((chunk: string | Buffer) => {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      return true;
    }),
    end: vi.fn((chunk?: string | Buffer) => {
      if (chunk !== undefined) {
        chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
      }
      res.writableEnded = true;
      res.writableFinished = true;
      return res;
    }),
    destroy: vi.fn(() => {
      res.destroyed = true;
      return res;
    }),
    ...overrides.res,
  }) as MockSseResponse;

  return { req, res };
}

function createStaticConversationDaemon(
  text = "Hello",
): ReturnType<typeof vi.fn<DaemonControlRequester>> {
  return vi.fn<DaemonControlRequester>(async () => ({
    status: 200,
    body: {
      ok: true,
      data: {
        supported: true,
        agent: "claude",
        session_id: "sess-1",
        start: 0,
        end: 10,
        has_more: false,
        items: [{ id: "0.0", kind: "assistant", text }],
      },
    },
  }));
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("HerdrCore conversation stream SSE lifecycle and caps", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("tears down delegated /terminal/conversation/stream on bridge.stop() without closing the bridge HTTP server", async () => {
    vi.useFakeTimers();
    const requestDaemon = createStaticConversationDaemon("Delegated Hello");
    const bridge = new HerdrCoreLocalBridge({
      requestDaemon,
      conversationStreamIntervalMs: 50,
      uxTickIntervalMs: 60_000,
      log: silentLog,
    });
    await bridge.start();
    const baseTimers = vi.getTimerCount();

    try {
      const { req, res } = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        req as unknown as IncomingMessage,
        res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t1&from=0",
      );

      expect(res.statusCode).toBe(200);
      expect(res.chunks.join("")).toContain("Delegated Hello");
      expect(requestDaemon).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(baseTimers + 1);

      await vi.advanceTimersByTimeAsync(50);
      expect(requestDaemon).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(baseTimers + 1);

      // The delegated req/res pair is independent of the bridge HTTP server;
      // teardown must happen directly through #closeAllSseStreams().
      await bridge.stop();

      expect(res.end).toHaveBeenCalledTimes(1);
      expect(res.writableEnded).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      expect(res.listenerCount("close")).toBe(0);
      expect(res.listenerCount("error")).toBe(0);

      await vi.advanceTimersByTimeAsync(500);
      expect(requestDaemon).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);

      // Idempotent second stop.
      await bridge.stop();
      expect(res.end).toHaveBeenCalledTimes(1);
    } finally {
      await bridge.stop();
    }
  });

  it("aborts and prevents post-teardown polling when bridge.stop() runs during a mid-flight daemon poll", async () => {
    vi.useFakeTimers();
    let callCount = 0;
    let capturedSignal: AbortSignal | undefined;
    let resolveInflight:
      | ((value: { readonly status: number; readonly body: unknown }) => void)
      | undefined;

    const requestDaemon = vi.fn<DaemonControlRequester>(
      async (_method, _reqPath, _payload, options) => {
        callCount += 1;
        if (callCount === 1) {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                supported: true,
                agent: "claude",
                session_id: "sess-1",
                start: 0,
                end: 10,
                has_more: false,
                items: [{ id: "0.0", kind: "user", text: "Initial" }],
              },
            },
          };
        }
        capturedSignal = options?.signal;
        return await new Promise((resolve) => {
          resolveInflight = resolve;
        });
      },
    );

    const bridge = new HerdrCoreLocalBridge({
      requestDaemon,
      conversationStreamIntervalMs: 50,
      uxTickIntervalMs: 60_000,
      log: silentLog,
    });
    await bridge.start();
    const baseTimers = vi.getTimerCount();

    try {
      const { req, res } = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        req as unknown as IncomingMessage,
        res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t1&from=0",
      );
      expect(callCount).toBe(1);

      // Trigger the incremental poll and leave it mid-flight.
      vi.advanceTimersByTime(50);
      await flushMicrotasks();
      expect(callCount).toBe(2);
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal?.aborted).toBe(false);
      expect(vi.getTimerCount()).toBe(baseTimers);

      await bridge.stop();

      expect(capturedSignal?.aborted).toBe(true);
      expect(res.end).toHaveBeenCalledTimes(1);

      const chunkCountAtStop = res.chunks.length;
      // Simulate a daemon requester that ignores AbortSignal and resolves late.
      resolveInflight?.({
        status: 200,
        body: {
          ok: true,
          data: {
            supported: true,
            agent: "claude",
            session_id: "sess-1",
            start: 10,
            end: 20,
            has_more: false,
            items: [{ id: "10.0", kind: "assistant", text: "Late reply" }],
          },
        },
      });
      await flushMicrotasks();
      await vi.advanceTimersByTimeAsync(500);

      expect(res.chunks.length).toBe(chunkCountAtStop);
      expect(callCount).toBe(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await bridge.stop();
    }
  });

  it("rejects late delegated stream registrations after or racing with bridge.stop()", async () => {
    vi.useFakeTimers();
    const requestDaemon = createStaticConversationDaemon();
    const bridge = new HerdrCoreLocalBridge({
      requestDaemon,
      conversationStreamIntervalMs: 50,
      uxTickIntervalMs: 60_000,
      log: silentLog,
    });
    await bridge.start();

    try {
      // Race stop() while delegated /terminal/conversation/stream is suspended
      // across the async #dispatchUxV3Http check.
      const racingPair = createMockSsePair();
      const racingPromise = bridge.handleDelegatedHttpRequest(
        racingPair.req as unknown as IncomingMessage,
        racingPair.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t1",
      );
      await bridge.stop();
      await racingPromise;

      expect(racingPair.res.statusCode).toBe(503);
      expect(JSON.parse(racingPair.res.chunks.join(""))).toEqual({
        error: {
          code: "HERDR_CORE_UNAVAILABLE",
          message: "Local herdr-core bridge is stopped.",
        },
      });
      expect(requestDaemon).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);

      // Request arriving strictly after stop() is also rejected.
      const afterPair = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        afterPair.req as unknown as IncomingMessage,
        afterPair.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t1",
      );
      expect(afterPair.res.statusCode).toBe(503);
      expect(requestDaemon).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      await bridge.stop();
    }

    // Race stop() while delegated /events awaits #resolveDialTarget().
    let resolveDetect: (() => void) | undefined;
    const connectSpy = vi.spyOn(HerdrCoreFramedSession, "connect");
    const slowBridge = new HerdrCoreLocalBridge({
      uxTickIntervalMs: 60_000,
      detectorDeps: {
        platform: "darwin",
        env: {},
        loginShellEnv: new Promise<Record<string, string>>((resolve) => {
          resolveDetect = () => resolve({});
        }),
        isExecutable: () => true,
        isSocket: () => true,
        readFile: () => null,
      },
      log: silentLog,
    });
    await slowBridge.start();

    try {
      const eventsPair = createMockSsePair({
        req: { url: "/herdr-core/events" },
      });
      const eventsPromise = slowBridge.handleDelegatedHttpRequest(
        eventsPair.req as unknown as IncomingMessage,
        eventsPair.res as unknown as ServerResponse,
        "/events",
        "",
      );
      await flushMicrotasks();
      await slowBridge.stop();
      resolveDetect?.();
      await eventsPromise;

      expect(eventsPair.res.statusCode).toBe(503);
      expect(connectSpy).not.toHaveBeenCalled();
    } finally {
      await slowBridge.stop();
    }
  });

  it("enforces MAX_ACTIVE_SSE_STREAMS cap with exact 503 TOO_MANY_STREAMS shape and frees slot on close", async () => {
    vi.useFakeTimers();
    expect(MAX_ACTIVE_SSE_STREAMS).toBe(16);

    const sseStreams = new Set<{ close(): void }>();
    const requestDaemon = createStaticConversationDaemon();
    const pairs: {
      readonly req: MockSseRequest;
      readonly res: MockSseResponse;
    }[] = [];

    for (let i = 0; i < MAX_ACTIVE_SSE_STREAMS; i += 1) {
      const pair = createMockSsePair();
      pairs.push(pair);
      await handleConversationStreamSse({
        req: pair.req as unknown as IncomingMessage,
        res: pair.res as unknown as ServerResponse,
        address: `t-${i}`,
        fromOffset: 0,
        extraHeaders: { "x-test-cors": "ok" },
        sseStreams,
        requestDaemon,
        pollIntervalMs: 1_000,
      });
      expect(pair.res.statusCode).toBe(200);
    }

    expect(sseStreams.size).toBe(MAX_ACTIVE_SSE_STREAMS);
    expect(requestDaemon).toHaveBeenCalledTimes(MAX_ACTIVE_SSE_STREAMS);
    expect(vi.getTimerCount()).toBe(MAX_ACTIVE_SSE_STREAMS);

    // 17th stream must be rejected before headers/registration/timers.
    const rejected = createMockSsePair();
    await handleConversationStreamSse({
      req: rejected.req as unknown as IncomingMessage,
      res: rejected.res as unknown as ServerResponse,
      address: "t-overflow",
      fromOffset: 0,
      extraHeaders: { "x-test-cors": "ok" },
      sseStreams,
      requestDaemon,
      pollIntervalMs: 1_000,
    });

    expect(rejected.res.statusCode).toBe(503);
    expect(rejected.res.headers["content-type"]).toBe(
      "application/json; charset=utf-8",
    );
    expect(rejected.res.headers["cache-control"]).toBe("no-store");
    expect(rejected.res.headers["x-content-type-options"]).toBe("nosniff");
    expect(rejected.res.headers["referrer-policy"]).toBe("no-referrer");
    expect(rejected.res.headers["x-test-cors"]).toBe("ok");
    expect(JSON.parse(rejected.res.chunks.join(""))).toEqual({
      error: {
        code: "TOO_MANY_STREAMS",
        message: "Too many active herdr-core event streams.",
      },
    });
    expect(sseStreams.size).toBe(MAX_ACTIVE_SSE_STREAMS);
    expect(requestDaemon).toHaveBeenCalledTimes(MAX_ACTIVE_SSE_STREAMS);
    expect(vi.getTimerCount()).toBe(MAX_ACTIVE_SSE_STREAMS);

    // Closing one stream frees a slot for a subsequent connection.
    pairs[0]!.res.emit("close");
    expect(sseStreams.size).toBe(MAX_ACTIVE_SSE_STREAMS - 1);
    expect(vi.getTimerCount()).toBe(MAX_ACTIVE_SSE_STREAMS - 1);

    const replacement = createMockSsePair();
    await handleConversationStreamSse({
      req: replacement.req as unknown as IncomingMessage,
      res: replacement.res as unknown as ServerResponse,
      address: "t-replacement",
      fromOffset: 0,
      extraHeaders: {},
      sseStreams,
      requestDaemon,
      pollIntervalMs: 1_000,
    });
    expect(replacement.res.statusCode).toBe(200);
    expect(sseStreams.size).toBe(MAX_ACTIVE_SSE_STREAMS);

    for (const handle of [...sseStreams]) {
      handle.close();
    }
    expect(sseStreams.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shares MAX_ACTIVE_SSE_STREAMS across /events and /terminal/conversation/stream on HerdrCoreLocalBridge", async () => {
    vi.useFakeTimers();
    const closedSessions: number[] = [];
    let sessionSeq = 0;

    vi.spyOn(HerdrCoreFramedSession, "connect").mockImplementation(async () => {
      const id = ++sessionSeq;
      const session = {
        close: vi.fn(() => {
          closedSessions.push(id);
        }),
        sendCredit: vi.fn(),
        sendCloseChannel: vi.fn(),
        call: vi.fn(async () => ({
          channel: id,
          seq: 1,
          terminals: [],
        })),
      };
      return {
        session: session as unknown as HerdrCoreFramedSession,
        hello: {},
      };
    });

    const requestDaemon = createStaticConversationDaemon();
    const bridge = new HerdrCoreLocalBridge({
      requestDaemon,
      conversationStreamIntervalMs: 1_000,
      uxTickIntervalMs: 60_000,
      dialTargetOverride: () => ({}),
      log: silentLog,
    });
    await bridge.start();
    const baseTimers = vi.getTimerCount();

    try {
      const eventPairs: {
        readonly req: MockSseRequest;
        readonly res: MockSseResponse;
      }[] = [];
      const convPairs: {
        readonly req: MockSseRequest;
        readonly res: MockSseResponse;
      }[] = [];

      // Open 10 /events streams + 6 /terminal/conversation/stream streams = 16 total.
      const eventsCount = 10;
      const convCount = MAX_ACTIVE_SSE_STREAMS - eventsCount;

      for (let i = 0; i < eventsCount; i += 1) {
        const pair = createMockSsePair({ req: { url: "/herdr-core/events" } });
        eventPairs.push(pair);
        await bridge.handleDelegatedHttpRequest(
          pair.req as unknown as IncomingMessage,
          pair.res as unknown as ServerResponse,
          "/events",
          "",
        );
        expect(pair.res.statusCode).toBe(200);
      }

      for (let i = 0; i < convCount; i += 1) {
        const pair = createMockSsePair();
        convPairs.push(pair);
        await bridge.handleDelegatedHttpRequest(
          pair.req as unknown as IncomingMessage,
          pair.res as unknown as ServerResponse,
          "/terminal/conversation/stream",
          `?address=t-${i}`,
        );
        expect(pair.res.statusCode).toBe(200);
      }

      expect(requestDaemon).toHaveBeenCalledTimes(convCount);
      expect(vi.getTimerCount()).toBe(baseTimers + convCount);

      // 17th /terminal/conversation/stream returns 503 TOO_MANY_STREAMS.
      const overflowConv = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        overflowConv.req as unknown as IncomingMessage,
        overflowConv.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t-17",
      );
      expect(overflowConv.res.statusCode).toBe(503);
      expect(JSON.parse(overflowConv.res.chunks.join(""))).toEqual({
        error: {
          code: "TOO_MANY_STREAMS",
          message: "Too many active herdr-core event streams.",
        },
      });
      expect(requestDaemon).toHaveBeenCalledTimes(convCount);
      expect(vi.getTimerCount()).toBe(baseTimers + convCount);

      // 17th /events also sees the shared cap and returns 503 TOO_MANY_STREAMS.
      const overflowEvents = createMockSsePair({
        req: { url: "/herdr-core/events" },
      });
      await bridge.handleDelegatedHttpRequest(
        overflowEvents.req as unknown as IncomingMessage,
        overflowEvents.res as unknown as ServerResponse,
        "/events",
        "",
      );
      expect(overflowEvents.res.statusCode).toBe(503);
      expect(JSON.parse(overflowEvents.res.chunks.join(""))).toEqual({
        error: {
          code: "TOO_MANY_STREAMS",
          message: "Too many active herdr-core event streams.",
        },
      });

      // Closing one /events stream frees a slot for /terminal/conversation/stream.
      eventPairs[0]!.res.emit("close");
      const nextConv = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        nextConv.req as unknown as IncomingMessage,
        nextConv.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t-after-close",
      );
      expect(nextConv.res.statusCode).toBe(200);
      expect(requestDaemon).toHaveBeenCalledTimes(convCount + 1);

      // Stopping the bridge cleanly closes every remaining delegated stream.
      await bridge.stop();
      expect(vi.getTimerCount()).toBe(0);
      expect(closedSessions.length).toBe(eventsCount);
      for (const pair of [...convPairs, nextConv]) {
        expect(pair.res.writableEnded).toBe(true);
      }
      for (const pair of eventPairs.slice(1)) {
        expect(pair.res.writableEnded).toBe(true);
      }
    } finally {
      await bridge.stop();
    }
  });

  it("never leaks pre-closed or destroyed req/res into sseStreams", async () => {
    vi.useFakeTimers();
    const sseStreams = new Set<{ close(): void }>();
    const requestDaemon = createStaticConversationDaemon();

    const closedCases: readonly {
      readonly label: string;
      readonly req?: Partial<MockSseRequest>;
      readonly res?: Partial<MockSseResponse>;
    }[] = [
      { label: "res.destroyed", res: { destroyed: true } },
      { label: "res.writableEnded", res: { writableEnded: true } },
      { label: "req.destroyed", req: { destroyed: true } },
      { label: "req.aborted", req: { aborted: true } },
      {
        label: "req.socket.destroyed",
        req: { socket: { destroyed: true, setTimeout: vi.fn() } },
      },
    ];

    for (const testCase of closedCases) {
      const { req, res } = createMockSsePair(testCase);
      await handleConversationStreamSse({
        req: req as unknown as IncomingMessage,
        res: res as unknown as ServerResponse,
        address: `t-${testCase.label}`,
        fromOffset: 0,
        extraHeaders: {},
        sseStreams,
        requestDaemon,
        pollIntervalMs: 100,
      });
      expect(res.writeHead, testCase.label).not.toHaveBeenCalled();
      expect(sseStreams.size, testCase.label).toBe(0);
      expect(vi.getTimerCount(), testCase.label).toBe(0);
    }
    expect(requestDaemon).not.toHaveBeenCalled();

    // Matching pre-closed guard on handleHerdrCoreEventsSse.
    const connectSpy = vi.spyOn(HerdrCoreFramedSession, "connect");
    const activeSessions = new Set<{ close: () => void }>();
    const { req, res } = createMockSsePair({ res: { destroyed: true } });
    await handleHerdrCoreEventsSse({
      req: req as unknown as IncomingMessage,
      res: res as unknown as ServerResponse,
      target: {},
      query: new URLSearchParams(),
      extraHeaders: {},
      activeSessions,
      sseStreams,
      validateIdentifier: () => null,
      writeError: vi.fn(),
    });
    expect(connectSpy).not.toHaveBeenCalled();
    expect(sseStreams.size).toBe(0);
    expect(activeSessions.size).toBe(0);
  });

  it("catches unexpected errors thrown inside pollOnce, calls teardown(), removes stream, and stops polling", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // Case 1: synchronous throw from requestDaemon during pollOnce.
      let syncThrowCalls = 0;
      const syncThrowDaemon: DaemonControlRequester = () => {
        syncThrowCalls += 1;
        if (syncThrowCalls === 1) {
          return Promise.resolve({
            status: 200,
            body: {
              ok: true,
              data: {
                supported: true,
                agent: "claude",
                session_id: "s-1",
                start: 0,
                end: 10,
                has_more: false,
                items: [{ id: "0.0", kind: "user", text: "ok" }],
              },
            },
          });
        }
        throw new Error("unexpected synchronous daemon failure");
      };

      const sseStreams = new Set<{ close(): void }>();
      const pair1 = createMockSsePair();
      await handleConversationStreamSse({
        req: pair1.req as unknown as IncomingMessage,
        res: pair1.res as unknown as ServerResponse,
        address: "t-sync-throw",
        fromOffset: 0,
        extraHeaders: {},
        sseStreams,
        requestDaemon: syncThrowDaemon,
        pollIntervalMs: 50,
      });
      expect(sseStreams.size).toBe(1);
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(50);
      await flushMicrotasks();

      expect(unhandled).toEqual([]);
      expect(sseStreams.size).toBe(0);
      expect(pair1.res.end).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(500);
      expect(syncThrowCalls).toBe(2);

      // Case 2: malformed daemon payload throwing inside emitPageDiff during pollOnce.
      let malformedCalls = 0;
      const malformedDaemon: DaemonControlRequester = async () => {
        malformedCalls += 1;
        if (malformedCalls === 1) {
          return {
            status: 200,
            body: {
              ok: true,
              data: {
                supported: true,
                agent: "claude",
                session_id: "s-2",
                start: 0,
                end: 10,
                has_more: false,
                items: [{ id: "0.0", kind: "user", text: "ok" }],
              },
            },
          };
        }
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              supported: true,
              agent: "claude",
              session_id: "s-2",
              start: 10,
              end: 20,
              has_more: false,
              items: undefined,
            },
          },
        };
      };

      const pair2 = createMockSsePair();
      await handleConversationStreamSse({
        req: pair2.req as unknown as IncomingMessage,
        res: pair2.res as unknown as ServerResponse,
        address: "t-malformed",
        fromOffset: 0,
        extraHeaders: {},
        sseStreams,
        requestDaemon: malformedDaemon,
        pollIntervalMs: 50,
      });
      expect(sseStreams.size).toBe(1);

      await vi.advanceTimersByTimeAsync(50);
      await flushMicrotasks();

      expect(unhandled).toEqual([]);
      expect(sseStreams.size).toBe(0);
      expect(pair2.res.end).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(500);
      expect(malformedCalls).toBe(2);

      // Case 3: unexpected synchronous throw during initial catch-up cleans up immediately.
      const initialThrowDaemon: DaemonControlRequester = () => {
        throw new Error("initial catch-up failure");
      };
      const pair3 = createMockSsePair();
      await handleConversationStreamSse({
        req: pair3.req as unknown as IncomingMessage,
        res: pair3.res as unknown as ServerResponse,
        address: "t-initial-throw",
        fromOffset: 0,
        extraHeaders: {},
        sseStreams,
        requestDaemon: initialThrowDaemon,
        pollIntervalMs: 50,
      });
      expect(unhandled).toEqual([]);
      expect(sseStreams.size).toBe(0);
      expect(pair3.res.end).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("tears down a real delegated HTTP server conversation stream on bridge.stop() while the delegated server stays open", async () => {
    const requestDaemon = createStaticConversationDaemon("Real delegated SSE");
    const bridge = new HerdrCoreLocalBridge({
      requestDaemon,
      conversationStreamIntervalMs: 25,
      log: silentLog,
    });
    await bridge.start();

    const delegatedServer = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
      void bridge.handleDelegatedHttpRequest(
        req,
        res,
        parsed.pathname,
        parsed.search,
      );
    });
    const delegatedPort = await new Promise<number>((resolve, reject) => {
      delegatedServer.once("error", reject);
      delegatedServer.listen(0, "127.0.0.1", () => {
        delegatedServer.off("error", reject);
        resolve((delegatedServer.address() as AddressInfo).port);
      });
    });

    try {
      const streamBody = await new Promise<string>((resolve, reject) => {
        const clientReq = http.get(
          `http://127.0.0.1:${delegatedPort}/terminal/conversation/stream?address=t1&from=0`,
          (clientRes) => {
            expect(clientRes.statusCode).toBe(200);
            let text = "";
            let stoppedBridge = false;
            clientRes.on("data", (chunk: Buffer) => {
              text += chunk.toString("utf8");
              if (!stoppedBridge && text.includes("Real delegated SSE")) {
                stoppedBridge = true;
                // Stop only the bridge; delegatedServer remains open.
                void bridge.stop();
              }
            });
            clientRes.on("end", () => resolve(text));
            clientRes.on("error", reject);
          },
        );
        clientReq.on("error", reject);
      });

      expect(streamBody).toContain("Real delegated SSE");
      const pollsAfterStop = requestDaemon.mock.calls.length;
      await new Promise((r) => setTimeout(r, 120));
      expect(requestDaemon.mock.calls.length).toBe(pollsAfterStop);
    } finally {
      await bridge.stop();
      await new Promise<void>((resolve) =>
        delegatedServer.close(() => resolve()),
      );
    }
  });

  it("closes an in-flight delegated /events handshake with a single 503 on bridge.stop()", async () => {
    vi.useFakeTimers();
    let connectSignal: AbortSignal | undefined;
    vi.spyOn(HerdrCoreFramedSession, "connect").mockImplementation(
      async (_target, _handlers, _timeoutMs, signal) => {
        connectSignal = signal;
        return await new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        });
      },
    );

    const bridge = new HerdrCoreLocalBridge({
      dialTargetOverride: () => ({}),
      uxTickIntervalMs: 60_000,
      log: silentLog,
    });
    await bridge.start();

    try {
      const pair = createMockSsePair({ req: { url: "/herdr-core/events" } });
      const eventsPromise = bridge.handleDelegatedHttpRequest(
        pair.req as unknown as IncomingMessage,
        pair.res as unknown as ServerResponse,
        "/events",
        "",
      );
      await flushMicrotasks();
      expect(connectSignal?.aborted).toBe(false);

      await bridge.stop();
      await eventsPromise;

      expect(connectSignal?.aborted).toBe(true);
      expect(pair.res.statusCode).toBe(503);
      expect(pair.res.writeHead).toHaveBeenCalledTimes(1);
      expect(pair.res.end).toHaveBeenCalledTimes(1);
      expect(JSON.parse(pair.res.chunks.join(""))).toEqual({
        error: {
          code: "HERDR_CORE_RECONNECTING",
          message: "herdr-core event stream closed for reconnect.",
        },
      });
    } finally {
      await bridge.stop();
    }
  });

  it("closes active SSE streams on OS resume via shared #closeAllSseStreams() while keeping the bridge usable", async () => {
    vi.useFakeTimers();
    let resumeListener: (() => void) | undefined;
    const powerMonitor: HerdrCorePowerMonitor = {
      on: (_event, listener) => {
        resumeListener = listener;
      },
      off: () => {
        resumeListener = undefined;
      },
    };
    const requestDaemon = createStaticConversationDaemon("Resume test");
    const bridge = new HerdrCoreLocalBridge({
      requestDaemon,
      conversationStreamIntervalMs: 50,
      powerMonitor,
      detectorDeps: {
        platform: "darwin",
        env: {},
        isExecutable: () => false,
        isSocket: () => false,
        readFile: () => null,
      },
      log: silentLog,
    });
    await bridge.start();
    try {
      const pair1 = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        pair1.req as unknown as IncomingMessage,
        pair1.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t1",
      );
      expect(pair1.res.statusCode).toBe(200);
      expect(requestDaemon).toHaveBeenCalledTimes(1);

      resumeListener?.();
      expect(pair1.res.writableEnded).toBe(true);

      await vi.advanceTimersByTimeAsync(200);
      expect(requestDaemon).toHaveBeenCalledTimes(1);

      // Bridge remains running after OS resume and accepts new streams.
      const pair2 = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        pair2.req as unknown as IncomingMessage,
        pair2.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t1",
      );
      expect(pair2.res.statusCode).toBe(200);
      expect(requestDaemon).toHaveBeenCalledTimes(2);
    } finally {
      await bridge.stop();
    }
  });

  it("rejects stale lifecycle-1 delegated SSE requests that resume after stop() + start() (Scenario A)", async () => {
    let resolveDetect: (() => void) | undefined;
    let resolveStaleInitialPoll:
      | ((value: { readonly status: number; readonly body: unknown }) => void)
      | undefined;
    const connectSpy = vi.spyOn(HerdrCoreFramedSession, "connect");
    const requestDaemon = vi.fn<DaemonControlRequester>(
      async (_method, reqPath) => {
        if (reqPath.includes("address=t-stale-inflight")) {
          return await new Promise((resolve) => {
            resolveStaleInitialPoll = resolve;
          });
        }
        return {
          status: 200,
          body: {
            ok: true,
            data: {
              supported: true,
              agent: "claude",
              session_id: "sess-2",
              start: 0,
              end: 10,
              has_more: false,
              items: [{ id: "0.0", kind: "assistant", text: "Lifecycle 2" }],
            },
          },
        };
      },
    );
    const bridge = new HerdrCoreLocalBridge({
      requestDaemon,
      conversationStreamIntervalMs: 100,
      detectorDeps: {
        platform: "darwin",
        env: {},
        loginShellEnv: new Promise<Record<string, string>>((resolve) => {
          resolveDetect = () => resolve({});
        }),
        isExecutable: () => true,
        isSocket: () => true,
        readFile: () => null,
      },
      log: silentLog,
    });

    await bridge.start();
    try {
      // Stale /events request enters during lifecycle 1 and pauses on #resolveDialTarget().
      const staleEventsPair = createMockSsePair({
        req: { url: "/herdr-core/events" },
      });
      const staleEventsPromise = bridge.handleDelegatedHttpRequest(
        staleEventsPair.req as unknown as IncomingMessage,
        staleEventsPair.res as unknown as ServerResponse,
        "/events",
        "",
      );

      // Stale /terminal/conversation/stream enters during lifecycle 1 and pauses on its initial daemon poll.
      const staleConvPair = createMockSsePair();
      const staleConvPromise = bridge.handleDelegatedHttpRequest(
        staleConvPair.req as unknown as IncomingMessage,
        staleConvPair.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t-stale-inflight",
      );
      await flushMicrotasks();

      // Also race a delegated /terminal/conversation/stream across #dispatchUxV3Http into stop() + start().
      const racingConvPair = createMockSsePair();
      const racingConvPromise = bridge.handleDelegatedHttpRequest(
        racingConvPair.req as unknown as IncomingMessage,
        racingConvPair.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t-racing",
      );

      // Complete full stop() -> start() into lifecycle 2 while lifecycle-1 requests are in flight.
      await bridge.stop();
      await bridge.start();

      // Resume all stale lifecycle-1 requests while lifecycle 2 is actively running.
      resolveDetect?.();
      resolveStaleInitialPoll?.({
        status: 200,
        body: {
          ok: true,
          data: {
            supported: true,
            agent: "claude",
            session_id: "sess-1",
            start: 0,
            end: 5,
            has_more: false,
            items: [{ id: "0.0", kind: "assistant", text: "Stale reply" }],
          },
        },
      });
      await Promise.all([
        staleEventsPromise,
        staleConvPromise,
        racingConvPromise,
      ]);

      expect(staleEventsPair.res.statusCode).toBe(503);
      expect(JSON.parse(staleEventsPair.res.chunks.join(""))).toEqual({
        error: {
          code: "HERDR_CORE_UNAVAILABLE",
          message: "Local herdr-core bridge is stopped.",
        },
      });
      expect(connectSpy).not.toHaveBeenCalled();

      expect(staleConvPair.res.writableEnded).toBe(true);
      expect(staleConvPair.res.chunks.join("")).not.toContain("Stale reply");

      expect(racingConvPair.res.statusCode).toBe(503);
      expect(JSON.parse(racingConvPair.res.chunks.join(""))).toEqual({
        error: {
          code: "HERDR_CORE_UNAVAILABLE",
          message: "Local herdr-core bridge is stopped.",
        },
      });

      // Fresh lifecycle-2 /terminal/conversation/stream still connects cleanly.
      const freshPair = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        freshPair.req as unknown as IncomingMessage,
        freshPair.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t-fresh",
      );
      expect(freshPair.res.statusCode).toBe(200);
      expect(freshPair.res.chunks.join("")).toContain("Lifecycle 2");
    } finally {
      await bridge.stop();
    }
  });

  it("serializes overlapping stop() + start() so delayed stop cleanup never tears down lifecycle-2 SSE streams (Scenario B)", async () => {
    const requestDaemon = createStaticConversationDaemon("Overlapping stream");
    const bridge = new HerdrCoreLocalBridge({
      requestDaemon,
      conversationStreamIntervalMs: 50,
      log: silentLog,
    });

    await bridge.start();

    const originalClose = http.Server.prototype.close;
    let releaseFirstClose: (() => void) | undefined;
    let interceptedFirst = false;
    const closeSpy = vi
      .spyOn(http.Server.prototype, "close")
      .mockImplementation(function (this: http.Server, callback?: () => void) {
        if (!interceptedFirst) {
          interceptedFirst = true;
          return originalClose.call(this, () => {
            releaseFirstClose = () => callback?.();
          });
        }
        return originalClose.call(this, callback);
      });

    try {
      // Open a lifecycle-1 delegated conversation stream.
      const pair1 = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        pair1.req as unknown as IncomingMessage,
        pair1.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t1",
      );
      expect(pair1.res.statusCode).toBe(200);

      // Begin stop(); lifecycle-1 stream closes immediately while server1.close stays pending.
      const stopPromise = bridge.stop();
      expect(pair1.res.writableEnded).toBe(true);

      // Start lifecycle 2 while stop() is still awaiting server1.close().
      let startResolved = false;
      const startPromise = bridge.start().then((port) => {
        startResolved = true;
        return port;
      });
      await flushMicrotasks();
      await new Promise((r) => setTimeout(r, 20));

      // start() must await the in-flight stop() so stop's post-close cleanup cannot race lifecycle 2.
      expect(startResolved).toBe(false);
      expect(releaseFirstClose).toBeDefined();

      releaseFirstClose?.();
      await stopPromise;
      const port2 = await startPromise;
      expect(port2).toBeGreaterThan(0);

      // Open a lifecycle-2 delegated conversation stream and confirm it stays open and active.
      const pair2 = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        pair2.req as unknown as IncomingMessage,
        pair2.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t2",
      );
      expect(pair2.res.statusCode).toBe(200);
      expect(pair2.res.writableEnded).toBe(false);

      const callsAfterOpen = requestDaemon.mock.calls.length;
      await new Promise((r) => setTimeout(r, 80));
      expect(pair2.res.writableEnded).toBe(false);
      expect(requestDaemon.mock.calls.length).toBeGreaterThan(callsAfterOpen);
    } finally {
      closeSpy.mockRestore();
      await bridge.stop();
    }
  });

  it("recreates live uxV3 service and preserves clean SSE lifecycle across same-instance stop() -> start()", async () => {
    const uxStateDir = mkdtempSync(path.join(tmpdir(), "herdr-restart-ux-"));
    const requestDaemon = createStaticConversationDaemon("Restarted stream");
    const bridge = new HerdrCoreLocalBridge({
      uxStateDir,
      requestDaemon,
      conversationStreamIntervalMs: 50,
      log: silentLog,
    });

    try {
      await bridge.start();
      const firstUx = bridge.uxV3();

      const pair1 = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        pair1.req as unknown as IncomingMessage,
        pair1.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t1",
      );
      expect(pair1.res.statusCode).toBe(200);

      await bridge.stop();
      expect(pair1.res.writableEnded).toBe(true);

      // Restart the same HerdrCoreLocalBridge instance.
      await bridge.start();
      const restartedUx = bridge.uxV3();
      expect(restartedUx).not.toBe(firstUx);

      // Verify restarted #uxV3 is not disposed and still executes scheduled sends.
      await restartedUx.putScheduledSend({
        address: "t1",
        text: "deliver after restart",
      });
      const delivered: string[] = [];
      const fired = await restartedUx.tickScheduledSends(
        async () => "idle",
        async (_address, text) => {
          delivered.push(text);
          return true;
        },
        100,
      );
      expect(fired.length).toBe(1);
      expect(delivered).toEqual(["deliver after restart"]);

      // Verify lifecycle-2 SSE stream opens, polls, and tears down cleanly on final stop().
      const pair2 = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        pair2.req as unknown as IncomingMessage,
        pair2.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t1",
      );
      expect(pair2.res.statusCode).toBe(200);
      expect(pair2.res.chunks.join("")).toContain("Restarted stream");

      await bridge.stop();
      expect(pair2.res.writableEnded).toBe(true);
    } finally {
      await bridge.stop();
      rmSync(uxStateDir, { recursive: true, force: true });
    }
  });

  it("serializes delayed server.listen across concurrent start1() -> stop() -> start2() on a fixed port without EADDRINUSE", async () => {
    // Reserve an available port, then close the probe server so the bridge can bind it.
    const probe = net.createServer();
    const fixedPort = await new Promise<number>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        probe.off("error", reject);
        resolve((probe.address() as AddressInfo).port);
      });
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const requestDaemon = createStaticConversationDaemon("Lifecycle 2 stream");
    const bridge = new HerdrCoreLocalBridge({
      port: fixedPort,
      requestDaemon,
      conversationStreamIntervalMs: 50,
      log: silentLog,
    });

    const originalListen = http.Server.prototype.listen;
    let delayedFirstListen = false;
    let releaseFirstListen: (() => void) | undefined;
    const listenSpy = vi
      .spyOn(http.Server.prototype, "listen")
      .mockImplementation(function (this: http.Server, ...args: unknown[]) {
        if (!delayedFirstListen) {
          delayedFirstListen = true;
          releaseFirstListen = () => {
            (originalListen as (...a: unknown[]) => http.Server).apply(
              this,
              args,
            );
          };
          return this;
        }
        return (originalListen as (...a: unknown[]) => http.Server).apply(
          this,
          args,
        );
      });

    try {
      const start1Promise = bridge.start();
      await flushMicrotasks();
      expect(releaseFirstListen).toBeDefined();

      // Stop cancels start1 and must await start1 teardown before completing.
      const stopPromise = bridge.stop();

      // Concurrently start2 on the same fixed port; it must wait until stop (and start1) finish.
      let start2Settled = false;
      const start2Promise = bridge.start().then((port) => {
        start2Settled = true;
        return port;
      });
      await flushMicrotasks();
      await new Promise((r) => setTimeout(r, 20));
      expect(start2Settled).toBe(false);

      // Release start1's delayed listen; start1 must close its server and abort cleanly,
      // then stop resolves, then start2 binds the exact same fixedPort without EADDRINUSE.
      releaseFirstListen?.();

      await expect(start1Promise).rejects.toThrow(
        "HerdrCoreLocalBridge stopped during start",
      );
      await stopPromise;
      const boundPort = await start2Promise;
      expect(boundPort).toBe(fixedPort);
      expect(bridge.running()).toBe(true);

      // Lifecycle-2 delegated SSE stream opens and stays alive after stopPromise settled.
      const pair2 = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        pair2.req as unknown as IncomingMessage,
        pair2.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t-fixed-port",
      );
      expect(pair2.res.statusCode).toBe(200);
      expect(pair2.res.writableEnded).toBe(false);
      expect(pair2.res.chunks.join("")).toContain("Lifecycle 2 stream");

      const callsAfterOpen = requestDaemon.mock.calls.length;
      await new Promise((r) => setTimeout(r, 80));
      expect(pair2.res.writableEnded).toBe(false);
      expect(requestDaemon.mock.calls.length).toBeGreaterThan(callsAfterOpen);
    } finally {
      listenSpy.mockRestore();
      await bridge.stop();
    }
  });

  it("completes chained concurrent start1() -> stop1() -> start2() -> stop2() without deadlock", async () => {
    const bridge = new HerdrCoreLocalBridge({
      log: silentLog,
    });

    const originalListen = http.Server.prototype.listen;
    let delayedFirstListen = false;
    let releaseFirstListen: (() => void) | undefined;
    const listenSpy = vi
      .spyOn(http.Server.prototype, "listen")
      .mockImplementation(function (this: http.Server, ...args: unknown[]) {
        if (!delayedFirstListen) {
          delayedFirstListen = true;
          releaseFirstListen = () => {
            (originalListen as (...a: unknown[]) => http.Server).apply(
              this,
              args,
            );
          };
          return this;
        }
        return (originalListen as (...a: unknown[]) => http.Server).apply(
          this,
          args,
        );
      });

    try {
      const start1 = bridge.start();
      await flushMicrotasks();
      const stop1 = bridge.stop();
      const start2 = bridge.start();
      const stop2 = bridge.stop();

      releaseFirstListen?.();

      await expect(start1).rejects.toThrow(
        "HerdrCoreLocalBridge stopped during start",
      );
      await stop1;
      await expect(start2).rejects.toThrow(
        "HerdrCoreLocalBridge stopped during start",
      );
      await stop2;
      expect(bridge.running()).toBe(false);
    } finally {
      listenSpy.mockRestore();
      await bridge.stop();
    }
  });

  it("rejects delegated SSE with 503 and leaves bridge non-running after a failed initial start()", async () => {
    const blocker = net.createServer();
    const occupiedPort = await new Promise<number>((resolve, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => {
        blocker.off("error", reject);
        resolve((blocker.address() as AddressInfo).port);
      });
    });

    const requestDaemon = createStaticConversationDaemon("Should never stream");
    const connectSpy = vi.spyOn(HerdrCoreFramedSession, "connect");
    const bridge = new HerdrCoreLocalBridge({
      port: occupiedPort,
      requestDaemon,
      dialTargetOverride: () => ({}),
      conversationStreamIntervalMs: 50,
      log: silentLog,
    });

    try {
      expect(bridge.running()).toBe(false);

      // Pre-start delegated request must also be rejected consistently with running() === false.
      const preStartPair = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        preStartPair.req as unknown as IncomingMessage,
        preStartPair.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t-pre-start",
      );
      expect(preStartPair.res.statusCode).toBe(503);
      expect(requestDaemon).not.toHaveBeenCalled();

      // Initial start() fails with EADDRINUSE against occupiedPort.
      await expect(bridge.start()).rejects.toThrow();
      expect(bridge.running()).toBe(false);

      // Delegated /terminal/conversation/stream MUST return 503 (never 200) and not leak timers or streams.
      const convPair = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        convPair.req as unknown as IncomingMessage,
        convPair.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t-after-fail",
      );
      expect(convPair.res.statusCode).toBe(503);
      expect(JSON.parse(convPair.res.chunks.join(""))).toEqual({
        error: {
          code: "HERDR_CORE_UNAVAILABLE",
          message: "Local herdr-core bridge is stopped.",
        },
      });
      expect(requestDaemon).not.toHaveBeenCalled();

      // Delegated /events MUST also return 503 without dialing herdr-core.
      const eventsPair = createMockSsePair({
        req: { url: "/herdr-core/events" },
      });
      await bridge.handleDelegatedHttpRequest(
        eventsPair.req as unknown as IncomingMessage,
        eventsPair.res as unknown as ServerResponse,
        "/events",
        "",
      );
      expect(eventsPair.res.statusCode).toBe(503);
      expect(connectSpy).not.toHaveBeenCalled();
    } finally {
      await bridge.stop();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });

  it("rolls back bound server and state atomically when powerMonitor.on throws during start()", async () => {
    const probe = net.createServer();
    const fixedPort = await new Promise<number>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        probe.off("error", reject);
        resolve((probe.address() as AddressInfo).port);
      });
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const offSpy = vi.fn();
    const powerMonitor: HerdrCorePowerMonitor = {
      on: () => {
        throw new Error("powerMonitor subscription failed");
      },
      off: offSpy,
    };
    const requestDaemon = createStaticConversationDaemon("Should never stream");
    const bridge = new HerdrCoreLocalBridge({
      port: fixedPort,
      powerMonitor,
      requestDaemon,
      conversationStreamIntervalMs: 50,
      log: silentLog,
    });

    try {
      await expect(bridge.start()).rejects.toThrow(
        "powerMonitor subscription failed",
      );
      expect(bridge.running()).toBe(false);
      expect(bridge.port()).toBeUndefined();
      expect(offSpy).toHaveBeenCalledTimes(1);

      // Verify the bound port was closed and released (no leaked listener).
      const rebindCheck = net.createServer();
      await new Promise<void>((resolve, reject) => {
        rebindCheck.once("error", reject);
        rebindCheck.listen(fixedPort, "127.0.0.1", () => {
          rebindCheck.off("error", reject);
          resolve();
        });
      });
      await new Promise<void>((resolve) => rebindCheck.close(() => resolve()));

      // Delegated /terminal/conversation/stream MUST return HTTP 503.
      const convPair = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        convPair.req as unknown as IncomingMessage,
        convPair.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t-rollback",
      );
      expect(convPair.res.statusCode).toBe(503);
      expect(JSON.parse(convPair.res.chunks.join(""))).toEqual({
        error: {
          code: "HERDR_CORE_UNAVAILABLE",
          message: "Local herdr-core bridge is stopped.",
        },
      });
      expect(requestDaemon).not.toHaveBeenCalled();
    } finally {
      await bridge.stop();
    }
  });

  it("preserves original start() error and completes rollback even when closeAllConnections throws", async () => {
    const probe = net.createServer();
    const fixedPort = await new Promise<number>((resolve, reject) => {
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        probe.off("error", reject);
        resolve((probe.address() as AddressInfo).port);
      });
    });
    await new Promise<void>((resolve) => probe.close(() => resolve()));

    const closeAllSpy = vi
      .spyOn(http.Server.prototype, "closeAllConnections")
      .mockImplementation(() => {
        throw new Error("secondary closeAllConnections failure");
      });

    const powerMonitor: HerdrCorePowerMonitor = {
      on: () => {
        throw new Error("original startup failure");
      },
      off: vi.fn(),
    };
    const requestDaemon = createStaticConversationDaemon("Should never stream");
    const bridge = new HerdrCoreLocalBridge({
      port: fixedPort,
      powerMonitor,
      requestDaemon,
      conversationStreamIntervalMs: 50,
      log: silentLog,
    });

    try {
      await expect(bridge.start()).rejects.toThrow("original startup failure");
      expect(closeAllSpy).toHaveBeenCalledTimes(1);
      expect(bridge.running()).toBe(false);
      expect(bridge.port()).toBeUndefined();

      // Verify the bound port was still closed and released despite closeAllConnections throwing.
      const rebindCheck = net.createServer();
      await new Promise<void>((resolve, reject) => {
        rebindCheck.once("error", reject);
        rebindCheck.listen(fixedPort, "127.0.0.1", () => {
          rebindCheck.off("error", reject);
          resolve();
        });
      });
      await new Promise<void>((resolve) => rebindCheck.close(() => resolve()));

      // Delegated /terminal/conversation/stream still returns HTTP 503.
      const convPair = createMockSsePair();
      await bridge.handleDelegatedHttpRequest(
        convPair.req as unknown as IncomingMessage,
        convPair.res as unknown as ServerResponse,
        "/terminal/conversation/stream",
        "?address=t-secondary-err",
      );
      expect(convPair.res.statusCode).toBe(503);
      expect(requestDaemon).not.toHaveBeenCalled();
    } finally {
      closeAllSpy.mockRestore();
      await bridge.stop();
    }
  });
});
