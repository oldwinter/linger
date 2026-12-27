import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DingTalkStreamClient,
  type DingTalkWebSocketLike,
} from "./stream-client.js";

function silentLogger() {
  return createJsonLogger({ service: "test", write: () => {} });
}

function makeEndpointFetch(): typeof fetch {
  return vi.fn<typeof fetch>(async (input) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url.includes("accessToken")) {
      return Response.json({ accessToken: "access-token", expireIn: 7200 });
    }
    return Response.json({
      endpoint: "wss://wss-open-connection.dingtalk.com/stream",
      ticket: "ticket-1",
    });
  });
}

function makeSocket(): DingTalkWebSocketLike {
  return {
    readyState: 1,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: vi.fn(),
    close: vi.fn(),
  };
}

async function waitForSocketCount(
  sockets: readonly DingTalkWebSocketLike[],
  expected: number,
): Promise<void> {
  for (let i = 0; i < 40 && sockets.length < expected; i += 1) {
    await Promise.resolve();
  }
  expect(sockets).toHaveLength(expected);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("DingTalkStreamClient healthy-dwell backoff and timer hygiene", () => {
  it("escalates backoff on rapid open-then-close before healthyDwellMs instead of 1s reconnect storm", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T00:00:00Z"));

    const sockets: DingTalkWebSocketLike[] = [];
    const abort = new AbortController();
    const client = new DingTalkStreamClient({
      bindingId: "dingtalk-flap-storm",
      clientId: "client-id",
      clientSecret: "client-secret",
      logger: silentLogger(),
      fetchImpl: makeEndpointFetch(),
      randomImpl: () => 0.5,
      connectTimeoutMs: 15_000,
      webSocketFactory: () => {
        const ws = makeSocket();
        sockets.push(ws);
        return ws;
      },
      onFrame: vi.fn(),
      onFatalError: vi.fn(async () => undefined),
    });

    const running = client.start(abort.signal);
    await waitForSocketCount(sockets, 1);

    // Attempt 1: opens, drops after 200ms (< 5,000ms dwell) -> failures = 1 -> 1,000ms backoff.
    sockets[0]!.onopen?.({});
    await vi.advanceTimersByTimeAsync(200);
    sockets[0]!.onclose?.({ code: 1006, reason: "proxy flap" });

    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitForSocketCount(sockets, 2);

    // Attempt 2: opens, receives SYSTEM disconnect after 200ms -> failures = 2 -> 2,000ms backoff.
    sockets[1]!.onopen?.({});
    await vi.advanceTimersByTimeAsync(200);
    sockets[1]!.onmessage?.({
      data: JSON.stringify({
        type: "SYSTEM",
        topic: "disconnect",
        messageId: "disc-1",
        data: "temporary restart",
      }),
    });

    await vi.advanceTimersByTimeAsync(1_999);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await waitForSocketCount(sockets, 3);

    // Attempt 3: opens, encounters error at 200ms (cancelling dwell timer), closes later -> failures = 3 -> 4,000ms backoff.
    sockets[2]!.onopen?.({});
    await vi.advanceTimersByTimeAsync(200);
    sockets[2]!.onerror?.({});
    await vi.advanceTimersByTimeAsync(6_000);
    sockets[2]!.onclose?.({ code: 1006, reason: "errored before dwell" });

    await vi.advanceTimersByTimeAsync(3_999);
    expect(sockets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    await waitForSocketCount(sockets, 4);

    abort.abort();
    await running;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resets failures to 0 after staying open for at least 5000ms healthy dwell", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T00:00:00Z"));

    const sockets: DingTalkWebSocketLike[] = [];
    const abort = new AbortController();
    const client = new DingTalkStreamClient({
      bindingId: "dingtalk-healthy-dwell",
      clientId: "client-id",
      clientSecret: "client-secret",
      logger: silentLogger(),
      fetchImpl: makeEndpointFetch(),
      randomImpl: () => 0.5,
      connectTimeoutMs: 15_000,
      webSocketFactory: () => {
        const ws = makeSocket();
        sockets.push(ws);
        return ws;
      },
      onFrame: vi.fn(),
      onFatalError: vi.fn(async () => undefined),
    });

    const running = client.start(abort.signal);
    await waitForSocketCount(sockets, 1);

    // Two short flaps escalate backoff to 1,000ms then 2,000ms.
    sockets[0]!.onopen?.({});
    await vi.advanceTimersByTimeAsync(200);
    sockets[0]!.onclose?.({ code: 1006, reason: "flap 1" });
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitForSocketCount(sockets, 2);

    sockets[1]!.onopen?.({});
    await vi.advanceTimersByTimeAsync(200);
    sockets[1]!.onclose?.({ code: 1006, reason: "flap 2" });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await waitForSocketCount(sockets, 3);

    // Third socket stays open for 5,000ms -> resets failures = 0 -> initial 500ms backoff.
    sockets[2]!.onopen?.({});
    await vi.advanceTimersByTimeAsync(5_000);
    sockets[2]!.onclose?.({ code: 1001, reason: "routine reconnect" });

    await vi.advanceTimersByTimeAsync(499);
    expect(sockets).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    await waitForSocketCount(sockets, 4);

    // Fourth socket stays open >= 5,000ms, then hits transport error + close -> still resets failures = 0.
    sockets[3]!.onopen?.({});
    await vi.advanceTimersByTimeAsync(5_000);
    sockets[3]!.onerror?.({});
    sockets[3]!.onclose?.({ code: 1006, reason: "later transport drop" });

    await vi.advanceTimersByTimeAsync(499);
    expect(sockets).toHaveLength(4);
    await vi.advanceTimersByTimeAsync(1);
    await waitForSocketCount(sockets, 5);

    abort.abort();
    await running;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("supports configurable healthyDwellMs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T00:00:00Z"));

    const sockets: DingTalkWebSocketLike[] = [];
    const abort = new AbortController();
    const client = new DingTalkStreamClient({
      bindingId: "dingtalk-custom-dwell",
      clientId: "client-id",
      clientSecret: "client-secret",
      logger: silentLogger(),
      fetchImpl: makeEndpointFetch(),
      randomImpl: () => 0.5,
      healthyDwellMs: 1_500,
      connectTimeoutMs: 15_000,
      webSocketFactory: () => {
        const ws = makeSocket();
        sockets.push(ws);
        return ws;
      },
      onFrame: vi.fn(),
      onFatalError: vi.fn(async () => undefined),
    });

    const running = client.start(abort.signal);
    await waitForSocketCount(sockets, 1);

    // Close at 1,499ms (< 1,500ms) escalates to 1,000ms backoff.
    sockets[0]!.onopen?.({});
    await vi.advanceTimersByTimeAsync(1_499);
    sockets[0]!.onclose?.({ code: 1006, reason: "just short of dwell" });
    await vi.advanceTimersByTimeAsync(999);
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await waitForSocketCount(sockets, 2);

    // Close at 1,500ms (>= 1,500ms) resets to 500ms backoff.
    sockets[1]!.onopen?.({});
    await vi.advanceTimersByTimeAsync(1_500);
    sockets[1]!.onclose?.({ code: 1001, reason: "healthy dwell met" });
    await vi.advanceTimersByTimeAsync(499);
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    await waitForSocketCount(sockets, 3);

    abort.abort();
    await running;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("unrefs connect, dwell, and reconnect timers and clears all timers on close", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-28T00:00:00Z"));

    const originalSetTimeout = globalThis.setTimeout;
    const trackedTimers: Array<{
      readonly delayMs: number;
      readonly unref: ReturnType<typeof vi.fn>;
    }> = [];
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      callback: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = originalSetTimeout(callback, ms, ...args);
      const originalUnref =
        typeof handle.unref === "function" ? handle.unref.bind(handle) : null;
      const unrefSpy = vi.fn(() => {
        originalUnref?.();
        return handle;
      });
      (handle as { unref?: () => typeof handle }).unref = unrefSpy;
      trackedTimers.push({ delayMs: Number(ms ?? 0), unref: unrefSpy });
      return handle;
    }) as typeof setTimeout);

    // 1. Handshake phase: connectTimer unref'd and cleared on close().
    const handshakeSockets: DingTalkWebSocketLike[] = [];
    const handshakeAbort = new AbortController();
    const handshakeClient = new DingTalkStreamClient({
      bindingId: "dingtalk-timer-handshake",
      clientId: "client-id",
      clientSecret: "client-secret",
      logger: silentLogger(),
      fetchImpl: makeEndpointFetch(),
      randomImpl: () => 0.5,
      connectTimeoutMs: 12_345,
      webSocketFactory: () => {
        const ws = makeSocket();
        handshakeSockets.push(ws);
        return ws;
      },
      onFrame: vi.fn(),
      onFatalError: vi.fn(async () => undefined),
    });
    const handshakeRun = handshakeClient.start(handshakeAbort.signal);
    await waitForSocketCount(handshakeSockets, 1);
    expect(vi.getTimerCount()).toBe(1);
    const connectTimer = trackedTimers.find((t) => t.delayMs === 12_345);
    expect(connectTimer).toBeDefined();
    expect(connectTimer!.unref).toHaveBeenCalledTimes(1);
    handshakeClient.close();
    await handshakeRun;
    expect(vi.getTimerCount()).toBe(0);

    // 2. Open dwell phase: dwell timer unref'd and cleared on close().
    const dwellSockets: DingTalkWebSocketLike[] = [];
    const dwellAbort = new AbortController();
    const dwellClient = new DingTalkStreamClient({
      bindingId: "dingtalk-timer-dwell",
      clientId: "client-id",
      clientSecret: "client-secret",
      logger: silentLogger(),
      fetchImpl: makeEndpointFetch(),
      randomImpl: () => 0.5,
      connectTimeoutMs: 15_000,
      webSocketFactory: () => {
        const ws = makeSocket();
        dwellSockets.push(ws);
        return ws;
      },
      onFrame: vi.fn(),
      onFatalError: vi.fn(async () => undefined),
    });
    const dwellRun = dwellClient.start(dwellAbort.signal);
    await waitForSocketCount(dwellSockets, 1);
    dwellSockets[0]!.onopen?.({});
    expect(vi.getTimerCount()).toBe(1);
    const dwellTimer = trackedTimers.find((t) => t.delayMs === 5_000);
    expect(dwellTimer).toBeDefined();
    expect(dwellTimer!.unref).toHaveBeenCalledTimes(1);
    dwellClient.close();
    await dwellRun;
    expect(vi.getTimerCount()).toBe(0);

    // 3. Reconnect backoff sleep phase: reconnect timer unref'd and cleared on close().
    const reconnectSockets: DingTalkWebSocketLike[] = [];
    const reconnectAbort = new AbortController();
    const reconnectClient = new DingTalkStreamClient({
      bindingId: "dingtalk-timer-reconnect",
      clientId: "client-id",
      clientSecret: "client-secret",
      logger: silentLogger(),
      fetchImpl: makeEndpointFetch(),
      randomImpl: () => 0.5,
      connectTimeoutMs: 15_000,
      webSocketFactory: () => {
        const ws = makeSocket();
        reconnectSockets.push(ws);
        return ws;
      },
      onFrame: vi.fn(),
      onFatalError: vi.fn(async () => undefined),
    });
    const reconnectRun = reconnectClient.start(reconnectAbort.signal);
    await waitForSocketCount(reconnectSockets, 1);
    reconnectSockets[0]!.onclose?.({ code: 1006, reason: "network drop" });
    await Promise.resolve();
    await Promise.resolve();
    expect(vi.getTimerCount()).toBe(1);
    const reconnectTimer = trackedTimers.find((t) => t.delayMs === 1_000);
    expect(reconnectTimer).toBeDefined();
    expect(reconnectTimer!.unref).toHaveBeenCalledTimes(1);
    reconnectClient.close();
    await reconnectRun;
    expect(vi.getTimerCount()).toBe(0);
  });
});
