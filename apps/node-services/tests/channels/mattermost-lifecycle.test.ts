import { AirgapBlockedError } from "@linger/service-kit/airgap";
import { afterEach, describe, expect, it, vi } from "vitest";

interface AirgapHookState {
  activeListeners: number;
  onSubscribe: ((listener: (enabled: boolean) => void) => void) | undefined;
}

const airgapHookState: AirgapHookState = {
  activeListeners: 0,
  onSubscribe: undefined,
};

vi.mock("../../src/airgap-runtime.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/airgap-runtime.js")>();
  return {
    ...actual,
    onNodeAirgapChange: (listener: (enabled: boolean) => void) => {
      airgapHookState.activeListeners += 1;
      const off = actual.onNodeAirgapChange(listener);
      let removed = false;
      airgapHookState.onSubscribe?.(listener);
      return () => {
        if (removed) return;
        removed = true;
        airgapHookState.activeListeners -= 1;
        off();
      };
    },
  };
});

import {
  clearNodeAirgapLedger,
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
} from "../../src/airgap-runtime.js";
import {
  MATTERMOST_MAX_RETRY_ATTEMPTS_ENTRIES,
  MATTERMOST_RETRY_ATTEMPTS_TTL_MS,
  MattermostAdapter,
} from "../../src/channels/providers/mattermost/adapter.js";
import {
  MattermostWebSocketClient,
  type MattermostWebSocketLike,
} from "../../src/channels/providers/mattermost/ws-client.js";

const publicLookup = async () => [{ address: "8.8.8.8", family: 4 as const }];

interface TrackedSocket {
  readonly socket: MattermostWebSocketLike;
  readonly send: ReturnType<typeof vi.fn>;
  readonly close: ReturnType<typeof vi.fn>;
  readonly addEventListener: ReturnType<typeof vi.fn>;
  readonly removeEventListener: ReturnType<typeof vi.fn>;
  emit(
    type: "open" | "message" | "close" | "error",
    event?: { data?: unknown },
  ): void;
  listenerCount(): number;
}

function createTrackedSocket(options?: {
  readonly onSend?: (data: string) => void;
  readonly onClose?: () => void;
}): TrackedSocket {
  const listeners = new Map<string, Set<(event: { data?: unknown }) => void>>();
  const send = vi.fn((data: string) => {
    options?.onSend?.(data);
  });
  const close = vi.fn(() => {
    options?.onClose?.();
  });
  const addEventListener = vi.fn(
    (
      type: "open" | "message" | "close" | "error",
      listener: (event: { data?: unknown }) => void,
    ) => {
      let bucket = listeners.get(type);
      if (!bucket) {
        bucket = new Set();
        listeners.set(type, bucket);
      }
      bucket.add(listener);
    },
  );
  const removeEventListener = vi.fn(
    (
      type: "open" | "message" | "close" | "error",
      listener: (event: { data?: unknown }) => void,
    ) => {
      listeners.get(type)?.delete(listener);
    },
  );
  return {
    socket: {
      send,
      close,
      addEventListener,
      removeEventListener,
    },
    send,
    close,
    addEventListener,
    removeEventListener,
    emit(type, event = {}) {
      const snapshot = [...(listeners.get(type) ?? [])];
      for (const listener of snapshot) {
        listener(event);
      }
    },
    listenerCount() {
      let total = 0;
      for (const bucket of listeners.values()) {
        total += bucket.size;
      }
      return total;
    },
  };
}

interface TrackedAbortController {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  listenerCount(): number;
}

function createTrackedAbortController(): TrackedAbortController {
  const controller = new AbortController();
  const signal = controller.signal;
  const active = new Set<EventListenerOrEventListenerObject>();
  const origAdd = signal.addEventListener.bind(signal);
  const origRemove = signal.removeEventListener.bind(signal);
  const wrappedByOriginal = new Map<
    EventListenerOrEventListenerObject,
    EventListener
  >();

  signal.addEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ) => {
    if (!listener) return;
    if (type === "abort") {
      active.add(listener);
      const once = typeof options === "object" && options.once === true;
      const wrapped: EventListener = (event) => {
        if (once) {
          active.delete(listener);
          wrappedByOriginal.delete(listener);
        }
        if (typeof listener === "function") {
          listener(event);
        } else {
          listener.handleEvent(event);
        }
      };
      wrappedByOriginal.set(listener, wrapped);
      origAdd(type, wrapped, options);
      return;
    }
    origAdd(type, listener, options);
  }) as typeof signal.addEventListener;

  signal.removeEventListener = ((
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ) => {
    if (!listener) return;
    if (type === "abort") {
      active.delete(listener);
      const wrapped = wrappedByOriginal.get(listener);
      wrappedByOriginal.delete(listener);
      origRemove(type, wrapped ?? listener, options);
      return;
    }
    origRemove(type, listener, options);
  }) as typeof signal.removeEventListener;

  return {
    controller,
    signal,
    listenerCount: () => active.size,
  };
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

describe("MattermostWebSocketClient sync-abort and cleanup lifecycle", () => {
  afterEach(() => {
    airgapHookState.onSubscribe = undefined;
    airgapHookState.activeListeners = 0;
    resetNodeAirgapForTest();
    clearNodeAirgapLedger();
    vi.useRealTimers();
  });

  it("aborts cleanly without arming timers or attaching listeners when signal aborts during factory(url)", async () => {
    vi.useFakeTimers();
    const trackedSignal = createTrackedAbortController();
    const trackedSocket = createTrackedSocket();
    const client = new MattermostWebSocketClient({
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-secret-token",
      lookupImpl: publicLookup,
      signal: trackedSignal.signal,
      connectTimeoutMs: 15_000,
      factory: () => {
        trackedSignal.controller.abort();
        return trackedSocket.socket;
      },
      onEvent: () => undefined,
    });

    await expect(client.connect()).rejects.toThrow(
      "Mattermost WebSocket aborted",
    );
    await expect(client.waitUntilClosed()).resolves.toBeUndefined();

    expect(trackedSocket.close).toHaveBeenCalledTimes(1);
    expect(trackedSocket.addEventListener).not.toHaveBeenCalled();
    expect(trackedSocket.listenerCount()).toBe(0);
    expect(trackedSignal.listenerCount()).toBe(0);
    expect(airgapHookState.activeListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts cleanly without leaking listeners or timers when signal aborts during onNodeAirgapChange", async () => {
    vi.useFakeTimers();
    const trackedSignal = createTrackedAbortController();
    const trackedSocket = createTrackedSocket();
    airgapHookState.onSubscribe = () => {
      trackedSignal.controller.abort();
    };

    const client = new MattermostWebSocketClient({
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-secret-token",
      lookupImpl: publicLookup,
      signal: trackedSignal.signal,
      connectTimeoutMs: 15_000,
      factory: () => trackedSocket.socket,
      onEvent: () => undefined,
    });

    await expect(client.connect()).rejects.toThrow(
      "Mattermost WebSocket aborted",
    );
    await expect(client.waitUntilClosed()).resolves.toBeUndefined();

    expect(trackedSocket.close).toHaveBeenCalledTimes(1);
    expect(trackedSocket.addEventListener).not.toHaveBeenCalled();
    expect(trackedSocket.listenerCount()).toBe(0);
    expect(trackedSignal.listenerCount()).toBe(0);
    expect(airgapHookState.activeListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up airgap listener and socket when airgap triggers synchronously during onNodeAirgapChange", async () => {
    vi.useFakeTimers();
    const trackedSignal = createTrackedAbortController();
    const trackedSocket = createTrackedSocket();
    airgapHookState.onSubscribe = (listener) => {
      listener(true);
    };

    const client = new MattermostWebSocketClient({
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-secret-token",
      lookupImpl: publicLookup,
      signal: trackedSignal.signal,
      connectTimeoutMs: 15_000,
      factory: () => trackedSocket.socket,
      onEvent: () => undefined,
    });

    await expect(client.connect()).rejects.toBeInstanceOf(AirgapBlockedError);
    await expect(client.waitUntilClosed()).resolves.toBeUndefined();

    expect(trackedSocket.close).toHaveBeenCalledTimes(1);
    expect(trackedSocket.addEventListener).not.toHaveBeenCalled();
    expect(trackedSocket.listenerCount()).toBe(0);
    expect(trackedSignal.listenerCount()).toBe(0);
    expect(airgapHookState.activeListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("blocks and cleans up when Air-Gapped Mode activates synchronously inside factory(url)", async () => {
    vi.useFakeTimers();
    const trackedSignal = createTrackedAbortController();
    const trackedSocket = createTrackedSocket();

    const client = new MattermostWebSocketClient({
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-secret-token",
      lookupImpl: publicLookup,
      signal: trackedSignal.signal,
      connectTimeoutMs: 15_000,
      factory: () => {
        setNodeAirgapEnabled(true, "test", false);
        return trackedSocket.socket;
      },
      onEvent: () => undefined,
    });

    await expect(client.connect()).rejects.toBeInstanceOf(AirgapBlockedError);
    await expect(client.waitUntilClosed()).resolves.toBeUndefined();

    expect(trackedSocket.close).toHaveBeenCalledTimes(1);
    expect(trackedSocket.addEventListener).not.toHaveBeenCalled();
    expect(trackedSocket.listenerCount()).toBe(0);
    expect(trackedSignal.listenerCount()).toBe(0);
    expect(airgapHookState.activeListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("handles close() called during DNS lookup or factory(url) without opening or leaking resources", async () => {
    vi.useFakeTimers();
    const factoryDuringLookup = vi.fn(() => createTrackedSocket().socket);
    let resolveLookup: (() => void) | undefined;
    const clientDuringLookup = new MattermostWebSocketClient({
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-secret-token",
      lookupImpl: async () => {
        await new Promise<void>((resolve) => {
          resolveLookup = resolve;
        });
        return [{ address: "8.8.8.8", family: 4 as const }];
      },
      factory: factoryDuringLookup,
      onEvent: () => undefined,
    });

    const connecting = clientDuringLookup.connect();
    await vi.waitFor(() => {
      expect(resolveLookup).toBeDefined();
    });
    clientDuringLookup.close();
    resolveLookup?.();
    await expect(connecting).rejects.toThrow("Mattermost WebSocket closed");
    expect(factoryDuringLookup).not.toHaveBeenCalled();
    expect(airgapHookState.activeListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    const trackedSocket = createTrackedSocket();
    const factoryHolder: { client?: MattermostWebSocketClient } = {};
    const clientDuringFactory = new MattermostWebSocketClient({
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-secret-token",
      lookupImpl: publicLookup,
      factory: () => {
        factoryHolder.client?.close();
        return trackedSocket.socket;
      },
      onEvent: () => undefined,
    });
    factoryHolder.client = clientDuringFactory;
    await expect(clientDuringFactory.connect()).rejects.toThrow(
      "Mattermost WebSocket closed",
    );
    expect(trackedSocket.close).toHaveBeenCalledTimes(1);
    expect(trackedSocket.addEventListener).not.toHaveBeenCalled();
    expect(airgapHookState.activeListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears timers and all listeners on handshake timeout, mid-handshake abort, re-entrant close, and send error", async () => {
    vi.useFakeTimers();

    // 1. Handshake timeout
    const signalTimeout = createTrackedAbortController();
    const socketTimeout = createTrackedSocket();
    const clientTimeout = new MattermostWebSocketClient({
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-secret-token",
      lookupImpl: publicLookup,
      signal: signalTimeout.signal,
      connectTimeoutMs: 50,
      factory: () => socketTimeout.socket,
      onEvent: () => undefined,
    });
    const timeoutConnect = clientTimeout.connect();
    const timeoutExpectation = expect(timeoutConnect).rejects.toThrow(
      "Mattermost WebSocket handshake timed out",
    );
    await vi.advanceTimersByTimeAsync(60);
    await timeoutExpectation;
    await expect(clientTimeout.waitUntilClosed()).resolves.toBeUndefined();
    expect(socketTimeout.close).toHaveBeenCalledTimes(1);
    expect(socketTimeout.listenerCount()).toBe(0);
    expect(signalTimeout.listenerCount()).toBe(0);
    expect(airgapHookState.activeListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // 2. Mid-handshake signal abort cleans up timer and all listeners
    const signalMidAbort = createTrackedAbortController();
    const socketMidAbort = createTrackedSocket();
    const clientMidAbort = new MattermostWebSocketClient({
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-secret-token",
      lookupImpl: publicLookup,
      signal: signalMidAbort.signal,
      connectTimeoutMs: 15_000,
      factory: () => socketMidAbort.socket,
      onEvent: () => undefined,
    });
    const midAbortConnect = clientMidAbort.connect();
    await vi.waitFor(() => {
      expect(socketMidAbort.listenerCount()).toBe(4);
    });
    signalMidAbort.controller.abort();
    await expect(midAbortConnect).rejects.toThrow(
      "Mattermost WebSocket aborted",
    );
    await expect(clientMidAbort.waitUntilClosed()).resolves.toBeUndefined();
    expect(socketMidAbort.close).toHaveBeenCalledTimes(1);
    expect(socketMidAbort.listenerCount()).toBe(0);
    expect(signalMidAbort.listenerCount()).toBe(0);
    expect(airgapHookState.activeListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);

    // 3. Re-entrant close() triggered from socket.close() after successful auth
    const signalReentrant = createTrackedAbortController();
    const reentrantHolder: { client?: MattermostWebSocketClient } = {};
    const socketReentrant = createTrackedSocket({
      onClose: () => {
        reentrantHolder.client?.close();
      },
    });
    const clientReentrant = new MattermostWebSocketClient({
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-secret-token",
      lookupImpl: publicLookup,
      signal: signalReentrant.signal,
      connectTimeoutMs: 15_000,
      factory: () => socketReentrant.socket,
      onEvent: () => undefined,
    });
    reentrantHolder.client = clientReentrant;
    const reentrantConnect = clientReentrant.connect();
    await vi.waitFor(() => {
      expect(socketReentrant.listenerCount()).toBe(4);
    });
    socketReentrant.emit("open");
    socketReentrant.emit("message", {
      data: JSON.stringify({ seq_reply: 1, status: "OK" }),
    });
    await reentrantConnect;
    expect(vi.getTimerCount()).toBe(0);
    clientReentrant.close();
    clientReentrant.close();
    await expect(clientReentrant.waitUntilClosed()).resolves.toBeUndefined();
    expect(socketReentrant.close).toHaveBeenCalledTimes(1);
    expect(socketReentrant.listenerCount()).toBe(0);
    expect(signalReentrant.listenerCount()).toBe(0);
    expect(airgapHookState.activeListeners).toBe(0);

    // 3. Synchronous socket.send failure redacts token and leaves zero leaks
    const signalSendErr = createTrackedAbortController();
    const socketSendErr = createTrackedSocket({
      onSend: () => {
        throw new Error("socket write failed for mm-secret-token");
      },
    });
    const clientSendErr = new MattermostWebSocketClient({
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-secret-token",
      lookupImpl: publicLookup,
      signal: signalSendErr.signal,
      connectTimeoutMs: 15_000,
      factory: () => socketSendErr.socket,
      onEvent: () => undefined,
    });
    const sendErrConnect = clientSendErr.connect();
    const sendErrExpectation = expect(sendErrConnect).rejects.toThrow(
      "socket write failed for <redacted>",
    );
    await vi.waitFor(() => {
      expect(socketSendErr.listenerCount()).toBe(4);
    });
    socketSendErr.emit("open");
    await sendErrExpectation;
    expect(socketSendErr.close).toHaveBeenCalledTimes(1);
    expect(socketSendErr.listenerCount()).toBe(0);
    expect(signalSendErr.listenerCount()).toBe(0);
    expect(airgapHookState.activeListeners).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("MattermostAdapter bounded TTL #retryAttempts tracking", () => {
  afterEach(() => {
    airgapHookState.onSubscribe = undefined;
    airgapHookState.activeListeners = 0;
    resetNodeAirgapForTest();
    clearNodeAirgapLedger();
  });

  async function startAdapterHarness(options?: {
    readonly initialNowMs?: number;
  }) {
    const controller = new AbortController();
    let fakeNow = options?.initialNowMs ?? 1_700_000_000_000;
    let activeSocket: TrackedSocket | undefined;
    const deliveredIds: string[] = [];
    const inboundAttempts: string[] = [];
    const fileFetchCounts = new Map<string, number>();

    const fetchImpl: typeof fetch = async (input) => {
      const url = requestUrl(input);
      if (url.includes("/users/me")) return Response.json({ id: "bot-1" });
      if (url.includes("/channels/direct")) {
        return Response.json({ id: "dm-1", type: "D" });
      }
      if (url.includes("/files/")) {
        const match = /\/files\/([^/?]+)/u.exec(url);
        const fileId = match?.[1] ?? url;
        fileFetchCounts.set(fileId, (fileFetchCounts.get(fileId) ?? 0) + 1);
        return new Response("temporary upstream error", { status: 500 });
      }
      throw new Error(`unexpected URL ${url}`);
    };

    const adapter = new MattermostAdapter({
      bindingId: "mm-retry-bounds",
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-token",
      botId: "bot-1",
      remoteUserId: "owner-1",
      initialState: { channel_id: "dm-1" },
      logger: { log: vi.fn() } as never,
      fetchImpl,
      lookupImpl: publicLookup,
      nowMs: () => fakeNow,
      sleepImpl: async () => undefined,
      webSocketFactory: () => {
        activeSocket = createTrackedSocket();
        return activeSocket.socket;
      },
    });

    const runPromise = adapter.start({
      signal: controller.signal,
      onInbound: async (message) => {
        inboundAttempts.push(message.externalId);
        if (message.text.startsWith("throw-inbound")) {
          throw new Error("downstream inbound rejected");
        }
        if (message.text.startsWith("fail-inbound")) {
          return false;
        }
        deliveredIds.push(message.externalId);
        return true;
      },
      onStatus: async () => true,
    });

    await vi.waitFor(() => {
      expect(activeSocket?.listenerCount()).toBe(4);
    });
    activeSocket!.emit("open");
    activeSocket!.emit("message", {
      data: JSON.stringify({ seq_reply: 1, status: "OK" }),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));

    async function flushMicrotasks(): Promise<void> {
      for (let i = 0; i < 6; i += 1) {
        await Promise.resolve();
      }
    }

    async function emitMediaPost(
      postId: string,
      seq = 1,
      opts?: {
        readonly message?: string;
        readonly fileIds?: readonly string[];
      },
    ): Promise<void> {
      activeSocket!.emit("message", {
        data: JSON.stringify({
          event: "posted",
          seq,
          data: {
            channel_type: "D",
            post: JSON.stringify({
              id: postId,
              user_id: "owner-1",
              channel_id: "dm-1",
              message: opts?.message ?? `media ${postId}`,
              file_ids: opts?.fileIds ?? ["file-transient"],
            }),
          },
        }),
      });
      await flushMicrotasks();
    }

    async function emitInboundFailureBatch(
      prefix: string,
      count: number,
    ): Promise<void> {
      for (let i = 0; i < count; i += 1) {
        activeSocket!.emit("message", {
          data: JSON.stringify({
            event: "posted",
            seq: 1,
            data: {
              channel_type: "D",
              post: JSON.stringify({
                id: `${prefix}-${String(i)}`,
                user_id: "owner-1",
                channel_id: "dm-1",
                message: "fail-inbound",
              }),
            },
          }),
        });
      }
      await flushMicrotasks();
    }

    return {
      deliveredIds,
      inboundAttempts,
      fileFetchCounts,
      advanceMs(delta: number) {
        fakeNow += delta;
      },
      emitMediaPost,
      emitInboundFailureBatch,
      async stop() {
        controller.abort();
        await runPromise;
      },
    };
  }

  it("evicts expired retry attempts past TTL while preserving retry tracking for active events", async () => {
    const harness = await startAdapterHarness();
    try {
      // Active event within TTL delivers on its 3rd transient download attempt.
      await harness.emitMediaPost("active-1");
      await harness.emitMediaPost("active-1");
      expect(harness.deliveredIds).toEqual([]);
      harness.advanceMs(MATTERMOST_RETRY_ATTEMPTS_TTL_MS - 1_000);
      await harness.emitMediaPost("active-1");
      expect(harness.deliveredIds).toEqual(["active-1:1"]);

      // Event that fails twice, then ages past TTL, resets its retry counter to 1.
      await harness.emitMediaPost("stale-1");
      await harness.emitMediaPost("stale-1");
      expect(harness.deliveredIds).toEqual(["active-1:1"]);

      harness.advanceMs(MATTERMOST_RETRY_ATTEMPTS_TTL_MS + 1);
      await harness.emitMediaPost("stale-1");
      await harness.emitMediaPost("stale-1");
      expect(harness.deliveredIds).toEqual(["active-1:1"]);
      await harness.emitMediaPost("stale-1");
      expect(harness.deliveredIds).toEqual(["active-1:1", "stale-1:1"]);
    } finally {
      await harness.stop();
    }
  });

  it("caps #retryAttempts at max entries evicting oldest first and refreshes recency on retry", async () => {
    const harness = await startAdapterHarness();
    try {
      await harness.emitMediaPost("oldest-1");
      await harness.emitMediaPost("oldest-1");
      await harness.emitMediaPost("refreshed-1");
      await harness.emitMediaPost("kept-1");
      await harness.emitMediaPost("kept-1");
      expect(harness.deliveredIds).toEqual([]);

      // Inserting MAX - 2 distinct failing events pushes total entries to MAX + 1,
      // evicting oldest-1 while keeping refreshed-1 and kept-1 inside the cap.
      await harness.emitInboundFailureBatch(
        "fill",
        MATTERMOST_MAX_RETRY_ATTEMPTS_ENTRIES - 2,
      );

      // Retrying refreshed-1 moves it to the newest tail before one more insert
      // evicts kept-1 (now the oldest remaining entry).
      await harness.emitMediaPost("refreshed-1");
      await harness.emitInboundFailureBatch("extra", 1);

      // refreshed-1 retained its count (now 2 -> 3) and delivers immediately.
      await harness.emitMediaPost("refreshed-1");
      expect(harness.deliveredIds).toEqual(["refreshed-1:1"]);

      // oldest-1 and kept-1 were evicted, so each needs 3 fresh attempts.
      await harness.emitMediaPost("oldest-1");
      await harness.emitMediaPost("oldest-1");
      await harness.emitMediaPost("kept-1");
      await harness.emitMediaPost("kept-1");
      expect(harness.deliveredIds).toEqual(["refreshed-1:1"]);

      await harness.emitMediaPost("oldest-1");
      await harness.emitMediaPost("kept-1");
      expect(harness.deliveredIds).toEqual([
        "refreshed-1:1",
        "oldest-1:1",
        "kept-1:1",
      ]);
    } finally {
      await harness.stop();
    }
  });

  it("sweeps expired entries before evicting fresh active entries at capacity", async () => {
    const harness = await startAdapterHarness();
    try {
      const expiredBatchSize = 10;
      await harness.emitInboundFailureBatch("expired", expiredBatchSize);

      // Halfway through the TTL window, record a fresh active target and fill
      // the remaining capacity up to MAX.
      harness.advanceMs(Math.floor(MATTERMOST_RETRY_ATTEMPTS_TTL_MS / 2));
      await harness.emitMediaPost("fresh-keep");
      await harness.emitMediaPost("fresh-keep");
      await harness.emitInboundFailureBatch(
        "pad",
        MATTERMOST_MAX_RETRY_ATTEMPTS_ENTRIES - expiredBatchSize - 1,
      );

      // Expire only the initial batch; fresh-keep and pad-* remain within TTL.
      harness.advanceMs(Math.floor(MATTERMOST_RETRY_ATTEMPTS_TTL_MS / 2) + 10);
      await harness.emitInboundFailureBatch("new", expiredBatchSize);

      // Because expired entries were swept first, fresh-keep survived and
      // delivers on its 3rd attempt immediately.
      await harness.emitMediaPost("fresh-keep");
      expect(harness.deliveredIds).toEqual(["fresh-keep:1"]);
    } finally {
      await harness.stop();
    }
  });

  it("stops retrying permanently failing media events once the retry cap is reached regardless of degraded onInbound outcome", async () => {
    const harness = await startAdapterHarness();
    try {
      // 1. Degraded onInbound succeeds on attempt 3 -> marked completed; attempts 4..6 are ignored.
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await harness.emitMediaPost("perm-media-ok", 1, {
          fileIds: ["file-ok-1", "file-ok-2"],
        });
      }
      expect(harness.deliveredIds).toEqual(["perm-media-ok:1"]);
      expect(
        harness.inboundAttempts.filter((id) => id === "perm-media-ok:1"),
      ).toHaveLength(1);
      // Attempts 1 and 2 stop at file-ok-1; attempt 3 tries both files once and marks completed.
      expect(harness.fileFetchCounts.get("file-ok-1")).toBe(3);
      expect(harness.fileFetchCounts.get("file-ok-2")).toBe(1);

      // 2. Degraded onInbound returns false on attempt 3 -> must NOT reset retry counter to 1.
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await harness.emitMediaPost("perm-media-false", 1, {
          message: "fail-inbound media",
          fileIds: ["file-false"],
        });
      }
      expect(
        harness.inboundAttempts.filter((id) => id === "perm-media-false:1"),
      ).toHaveLength(1);
      expect(harness.fileFetchCounts.get("file-false")).toBe(3);

      // 3. Degraded onInbound throws/rejects on attempt 3 -> must NOT reset retry counter to 1.
      for (let attempt = 0; attempt < 6; attempt += 1) {
        await harness.emitMediaPost("perm-media-throw", 1, {
          message: "throw-inbound media",
          fileIds: ["file-throw"],
        });
      }
      expect(
        harness.inboundAttempts.filter((id) => id === "perm-media-throw:1"),
      ).toHaveLength(1);
      expect(harness.fileFetchCounts.get("file-throw")).toBe(3);
      expect(harness.deliveredIds).toEqual(["perm-media-ok:1"]);
    } finally {
      await harness.stop();
    }
  });
});
