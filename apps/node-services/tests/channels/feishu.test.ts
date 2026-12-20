import { describe, expect, it } from "vitest";

import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  FeishuAdapter,
  isFeishuCardActionForActiveRef,
} from "../../src/channels/providers/feishu/adapter.js";
import type { AdapterRunContext } from "../../src/channels/adapter.js";
import {
  clearNodeAirgapLedger,
  getNodeAirgapSnapshot,
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
} from "../../src/airgap-runtime.js";
import {
  assertSafeFeishuApiUrl,
  assertSafeFeishuWsUrl,
  decodeFeishuFrame,
  encodeFeishuFrame,
  FeishuPermanentError,
  type FeishuFrame,
} from "../../src/channels/providers/feishu/protocol.js";
import {
  FeishuFragmentAssembler,
  FeishuWsClient,
  fetchFeishuWsEndpoint,
} from "../../src/channels/providers/feishu/ws-client.js";
import {
  extractFeishuPairingCode,
  hasUnclosedFeishuFence,
  splitFeishuPlainText,
} from "../../src/channels/providers/feishu/markdown.js";
import {
  FeishuApiError,
  mapFeishuSendError,
  feishuApiCall,
  readFeishuResponseBytes,
  TenantAccessTokenManager,
  testFeishuConnection,
  uploadFeishuMedia,
} from "../../src/channels/providers/feishu/rest.js";
import {
  feishuCardDecisionTag,
  parseFeishuCardAction,
} from "../../src/channels/providers/feishu/cards.js";

class CardTestSocket {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose: ((event: { readonly code?: number }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  send(): void {}

  close(code = 1000): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emit(payload: Record<string, unknown>, sequence = 1): void {
    this.onmessage?.({
      data: encodeFeishuFrame({
        seqId: sequence,
        logId: sequence + 1,
        service: 1,
        method: 1,
        headers: [{ key: "type", value: "event" }],
        payloadEncoding: "json",
        payloadType: "event",
        payload: new TextEncoder().encode(JSON.stringify(payload)),
      }),
    });
  }
}

function cardActionEvent(
  action: string,
  eventId: string,
  messageId: string,
): Record<string, unknown> {
  return {
    header: { event_type: "card.action.trigger", event_id: eventId },
    event: {
      chat_type: "p2p",
      operator: { open_id: "ou_owner" },
      message: { message_id: messageId, chat_type: "p2p" },
      action: { value: { action } },
    },
  };
}

function cardApiFetch(options?: {
  readonly failPatches?: number;
}): typeof fetch {
  let patchFailures = options?.failPatches ?? 0;
  return async (input: RequestInfo | URL) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    if (url.includes("callback/ws/endpoint"))
      return new Response(
        JSON.stringify({ URL: "wss://msg-frontier.feishu.cn/ws" }),
        { status: 200 },
      );
    if (url.includes("tenant_access_token"))
      return new Response(
        JSON.stringify({
          code: 0,
          data: { tenant_access_token: "token", expire: 7200 },
        }),
        { status: 200 },
      );
    if (url.includes("/messages/") && patchFailures > 0) {
      patchFailures -= 1;
      return new Response(JSON.stringify({ code: 500, msg: "temporary" }), {
        status: 500,
      });
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
  };
}

function createCardAdapter(options: {
  readonly pendingCard: PendingCardState;
  readonly activeRef?: Record<string, unknown>;
  readonly fetchImpl?: typeof fetch;
  readonly sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): {
  readonly adapter: FeishuAdapter;
  readonly socket: () => CardTestSocket | undefined;
} {
  let socket: CardTestSocket | undefined;
  const adapter = new FeishuAdapter({
    bindingId: "binding-card-test",
    appId: "cli_mock",
    appSecret: "secret",
    region: "feishu",
    remoteUserId: "ou_owner",
    initialPendingCard: options.pendingCard,
    ...(options.activeRef
      ? { initialState: { active_card_ref: options.activeRef } }
      : {}),
    logger: { log: () => undefined } as unknown as JsonLogger,
    fetchImpl: options.fetchImpl ?? cardApiFetch(),
    webSocketFactory: () => {
      socket = new CardTestSocket();
      return socket;
    },
    ...(options.sleepImpl ? { sleepImpl: options.sleepImpl } : {}),
  });
  return { adapter, socket: () => socket };
}

async function openCardAdapter(
  adapter: FeishuAdapter,
  getSocket: () => CardTestSocket | undefined,
  context: Omit<AdapterRunContext, "signal">,
): Promise<{
  readonly socket: CardTestSocket;
  readonly controller: AbortController;
  readonly running: Promise<void>;
}> {
  const controller = new AbortController();
  const running = adapter.start({ ...context, signal: controller.signal });
  while (!getSocket()) await Promise.resolve();
  const socket = getSocket();
  if (!socket) throw new Error("test WebSocket was not created");
  socket.open();
  return { socket, controller, running };
}

async function waitFor(
  predicate: () => boolean,
  message = "condition was not reached",
): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(message);
}

describe("Feishu protocol hardening", () => {
  it("round-trips pbbp2 frame fields and payload", () => {
    const frame: FeishuFrame = {
      seqId: 9,
      logId: 22,
      service: 1,
      method: 1,
      headers: [{ key: "type", value: "event" }],
      payloadEncoding: "json",
      payloadType: "event",
      payload: new TextEncoder().encode('{"ok":true}'),
      logIdNew: 23,
    };
    expect(decodeFeishuFrame(encodeFeishuFrame(frame))).toEqual(frame);
  });

  it("rejects cross-region and private endpoint redirects", () => {
    expect(() =>
      assertSafeFeishuApiUrl("https://open.larksuite.com/x", "feishu"),
    ).toThrow();
    expect(() =>
      assertSafeFeishuApiUrl("https://127.0.0.1/x", "feishu"),
    ).toThrow();
    expect(() =>
      assertSafeFeishuWsUrl("wss://evil.example/x", "lark"),
    ).toThrow();
    expect(
      assertSafeFeishuWsUrl("wss://msg-frontier.feishu.cn/ws", "feishu"),
    ).toContain("msg-frontier.feishu.cn");
    expect(() =>
      assertSafeFeishuWsUrl("wss://open.feishu.cn/ws", "feishu"),
    ).toThrow("untrusted long-connection URL");
    expect(() =>
      assertSafeFeishuWsUrl("wss://open.larksuite.com/ws", "lark"),
    ).toThrow("untrusted long-connection URL");
    expect(() =>
      assertSafeFeishuWsUrl("wss://tenant.msg-frontier.feishu.cn/ws", "feishu"),
    ).toThrow();
  });

  it("reassembles fragments with a bounded map", () => {
    const assembler = new FeishuFragmentAssembler({
      maxEntries: 1,
      maxBytes: 32,
      ttlMs: 10,
    });
    expect(
      assembler.add({ message_id: "m", sum: 2, seq: 1, payload: "world" }, 0),
    ).toBeUndefined();
    expect(
      assembler.add({ message_id: "m", sum: 2, seq: 0, payload: "hello " }, 1),
    ).toEqual(new TextEncoder().encode("hello world"));
    expect(
      assembler.add({ message_id: "old", sum: 2, seq: 0, payload: "x" }, 0),
    ).toBeUndefined();
    assembler.prune(11);
    expect(assembler.size).toBe(0);
  });

  it("turns an unsafe endpoint into a permanent configuration error", async () => {
    await expect(
      fetchFeishuWsEndpoint({
        region: "feishu",
        appId: "cli_mock",
        appSecret: "secret",
        fetchImpl: async () =>
          new Response(JSON.stringify({ URL: "wss://open.feishu.cn/ws" }), {
            status: 200,
          }),
      }),
    ).rejects.toMatchObject({
      name: "FeishuPermanentError",
      errorCode: "FEISHU_WS_URL_UNTRUSTED",
    });
  });

  it("stops reconnecting after a malformed non-empty endpoint URL", async () => {
    let reconnectCount = 0;
    let fatal: FeishuPermanentError | undefined;
    const client = new FeishuWsClient({
      bindingId: "binding-malformed",
      region: "feishu",
      appId: "cli_mock",
      appSecret: "secret",
      logger: { log: () => undefined } as unknown as JsonLogger,
      fetchImpl: async () =>
        new Response(JSON.stringify({ URL: "not-a-url" }), { status: 200 }),
      sleepImpl: async () => {
        reconnectCount += 1;
      },
      onData: () => undefined,
      onFatalError: (error) => {
        fatal = error;
      },
    });
    await client.start(new AbortController().signal);
    expect(reconnectCount).toBe(0);
    expect(fatal).toMatchObject({
      name: "FeishuPermanentError",
      errorCode: "FEISHU_WS_URL_UNTRUSTED",
    });
  });

  it("aborts an in-flight endpoint request as soon as Air-Gapped Mode turns on", async () => {
    resetNodeAirgapForTest();
    let started = false;
    const fetchImpl = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      started = true;
      await new Promise<void>((resolve) => {
        init?.signal?.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
      throw init?.signal?.reason ?? new DOMException("Aborted", "AbortError");
    }) as typeof fetch;
    const request = fetchFeishuWsEndpoint({
      region: "feishu",
      appId: "cli_mock",
      appSecret: "secret",
      fetchImpl,
    });
    while (!started) await Promise.resolve();
    setNodeAirgapEnabled(true, "test");
    await expect(request).rejects.toThrow("Air-Gapped Mode is active");
    expect(getNodeAirgapSnapshot().blocked_count).toBeGreaterThan(0);
    resetNodeAirgapForTest();
  });

  it("records WebSocket open, binary send and receive, error, close, and abort activity", async () => {
    resetNodeAirgapForTest();
    class MockSocket {
      readyState = 0;
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { readonly data: unknown }) => void) | null = null;
      onclose:
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null = null;
      onerror: ((event: unknown) => void) | null = null;
      sent: Uint8Array[] = [];

      open(): void {
        this.readyState = 1;
        this.onopen?.({});
      }

      send(data: string | ArrayBuffer | Uint8Array): void {
        this.sent.push(
          typeof data === "string"
            ? new TextEncoder().encode(data)
            : data instanceof Uint8Array
              ? data
              : new Uint8Array(data),
        );
      }

      close(code = 1000): void {
        this.readyState = 3;
        this.onclose?.({ code });
      }
    }

    let socket: MockSocket | undefined;
    const controller = new AbortController();
    const client = new FeishuWsClient({
      bindingId: "binding-mock",
      region: "feishu",
      appId: "cli_mock",
      appSecret: "secret",
      logger: { log: () => undefined } as unknown as JsonLogger,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ URL: "wss://msg-frontier.feishu.cn/ws" }),
          { status: 200 },
        ),
      webSocketFactory: () => {
        socket = new MockSocket();
        return socket;
      },
      onData: () => undefined,
      onFatalError: () => undefined,
    });
    const running = client.start(controller.signal);
    while (!socket) await Promise.resolve();
    socket.open();
    socket.onmessage?.({
      data: encodeFeishuFrame({
        seqId: 1,
        logId: 2,
        service: 1,
        method: 1,
        headers: [{ key: "type", value: "event" }],
        payloadEncoding: "json",
        payloadType: "event",
        payload: new TextEncoder().encode(
          JSON.stringify({ type: "event", event: "mock" }),
        ),
      }),
    });
    controller.abort();
    await running;
    socket.onerror?.({ reason: "mock transport failure" });
    socket.onclose?.({ code: 1006, reason: "mock transport failure" });
    const events = getNodeAirgapSnapshot().activity_events;
    expect(events.some((event) => event.state === "active")).toBe(true);
    expect(events.some((event) => event.sent > 0)).toBe(true);
    expect(events.some((event) => event.received > 0)).toBe(true);
    expect(events.some((event) => event.state === "cancelled")).toBe(true);
    clearNodeAirgapLedger();
  });

  it("accepts only six-character pairing codes and preserves URL boundaries", () => {
    expect(extractFeishuPairingCode("pair ABC-234")).toBe("ABC234");
    expect(extractFeishuPairingCode("ABC23")).toBeUndefined();
    const text = `before https://example.com/a/${"x".repeat(60)} after`;
    const chunks = splitFeishuPlainText(text, 32);
    expect(chunks.join(" ")).toContain("https://example.com/a/");
    expect(chunks.every((chunk) => chunk.length <= 64)).toBe(true);
  });

  it("recognizes CommonMark fences only with matching complete-line closers", () => {
    expect(hasUnclosedFeishuFence("```ts\nconst x = 1\n```\n")).toBe(false);
    expect(hasUnclosedFeishuFence("```ts\nconst x = 1\n~~~\n")).toBe(true);
    expect(hasUnclosedFeishuFence("```bad`info\ntext\n")).toBe(false);
    expect(hasUnclosedFeishuFence("  ~~~~\ntext\n  ~~~~   \n")).toBe(false);
    const chunks = splitFeishuPlainText("```\n" + "x".repeat(5000), 32);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.includes("```"))).toBe(true);
    expect(
      chunks.every((chunk) => hasUnclosedFeishuFence(chunk) === false),
    ).toBe(true);
  });
});

describe("Feishu delivery boundaries", () => {
  it("streams response bytes and cancels after the hard limit", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5, 6]));
        controller.close();
      },
    });
    await expect(
      readFeishuResponseBytes(new Response(stream), 4),
    ).rejects.toThrow("size limit");
  });

  it("keeps ambiguous POSTs distinct from confirmed zero-send failures", () => {
    const ambiguous = mapFeishuSendError(
      new FeishuApiError({
        endpoint: "/messages",
        httpStatus: 502,
        ambiguousDelivery: true,
      }),
    );
    expect(ambiguous).toMatchObject({
      errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
      ambiguousDelivery: true,
    });
    const rejected = mapFeishuSendError(
      new FeishuApiError({
        endpoint: "/messages",
        httpStatus: 429,
        confirmedNotSent: true,
      }),
    );
    expect(rejected).toMatchObject({
      errorCode: "FEISHU_RATE_LIMITED",
      confirmedNotSent: true,
    });
  });

  it("keeps caller abort ambiguous after a physical POST begins", async () => {
    const controller = new AbortController();
    let started = false;
    const fetchImpl = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      started = true;
      await new Promise<void>((resolve) => {
        init?.signal?.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
      throw init?.signal?.reason ?? new DOMException("Aborted", "AbortError");
    }) as typeof fetch;
    const request = feishuApiCall({
      region: "feishu",
      path: "/open-apis/im/v1/messages",
      method: "POST",
      accessToken: "token",
      body: { receive_id: "ou_mock", msg_type: "text", content: "hello" },
      activityKind: "text",
      abortSignal: controller.signal,
      fetchImpl,
    });
    while (!started) await Promise.resolve();
    controller.abort();
    await expect(request).rejects.toMatchObject({ ambiguousDelivery: true });
  });

  it("keeps media upload abort ambiguous after the physical fetch begins", async () => {
    const tokenFetch = (async () =>
      new Response(
        JSON.stringify({
          code: 0,
          data: { tenant_access_token: "token", expire: 7200 },
        }),
      )) as typeof fetch;
    const manager = new TenantAccessTokenManager({
      region: "feishu",
      appId: "cli_mock",
      appSecret: "secret",
      fetchImpl: tokenFetch,
    });
    await manager.get();
    const controller = new AbortController();
    let started = false;
    const uploadFetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      started = true;
      await new Promise<void>((resolve) => {
        init?.signal?.addEventListener("abort", () => resolve(), {
          once: true,
        });
      });
      throw init?.signal?.reason ?? new DOMException("Aborted", "AbortError");
    }) as typeof fetch;
    const request = uploadFeishuMedia({
      region: "feishu",
      tokenManager: manager,
      bytes: new Uint8Array([1, 2, 3]),
      filename: "mock.bin",
      kind: "file",
      fetchImpl: uploadFetch,
      signal: controller.signal,
    });
    while (!started) await Promise.resolve();
    controller.abort();
    await expect(request).rejects.toMatchObject({ ambiguousDelivery: true });
  });

  it("rejects outbound media before opening a physical upload", async () => {
    let calls = 0;
    const manager = new TenantAccessTokenManager({
      region: "feishu",
      appId: "cli_mock",
      appSecret: "secret",
      fetchImpl: async (_input, _init) => {
        calls += 1;
        return new Response(
          JSON.stringify({
            code: 0,
            data: { tenant_access_token: "token", expire: 7200 },
          }),
        );
      },
    });
    await expect(
      uploadFeishuMedia({
        region: "feishu",
        tokenManager: manager,
        bytes: new Uint8Array(30 * 1024 * 1024 + 1),
        filename: "too-large.bin",
        kind: "file",
        fetchImpl: async (_input, _init) => {
          calls += 1;
          return new Response();
        },
      }),
    ).rejects.toMatchObject({ confirmedNotSent: true, httpStatus: 413 });
    expect(calls).toBe(1);
  });
});

describe("Feishu card reference identity", () => {
  const question: PendingCardState = {
    kind: "question",
    decisionId: "decision-feishu",
    version: 3,
    title: "Choose one",
    currentIndex: 0,
    answers: {},
    questions: [
      {
        id: "q1",
        prompt: "Choose",
        input: "checkbox",
        options: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
      },
    ],
  };
  const activeRef = {
    tag: feishuCardDecisionTag(question.decisionId),
    decisionId: question.decisionId,
    kind: "question" as const,
    version: question.version,
    stepIndex: 0,
    messageId: "msg-card",
    selectionRevision: 0,
    selectedCheckboxes: [],
  };
  const radioQuestion: PendingCardState = {
    ...question,
    questions: [
      {
        id: "q1",
        prompt: "Choose",
        input: "radio",
        options: question.questions[0]?.options ?? [],
      },
    ],
  };

  it("hydrates the persisted active card reference before pending-card callbacks", () => {
    const adapter = new FeishuAdapter({
      bindingId: "binding-hydrated",
      appId: "cli_mock",
      appSecret: "secret",
      region: "feishu",
      remoteUserId: "ou_owner",
      initialPendingCard: question,
      initialState: { active_card_ref: activeRef },
      logger: { log: () => undefined } as unknown as JsonLogger,
    });
    expect(adapter.getPendingCardStatePatch(question)).toMatchObject({
      active_card_ref: {
        messageId: "msg-card",
        decisionId: question.decisionId,
        tag: activeRef.tag,
        selectionRevision: 0,
      },
    });
  });

  it("requires every active card identity field and rejects stale toggles", () => {
    const toggle = parseFeishuCardAction(`qt:${activeRef.tag}:3:0:1:0`)!;
    expect(
      isFeishuCardActionForActiveRef({
        activeRef,
        pendingCard: question,
        parsed: toggle,
        callbackMessageId: "msg-card",
        selectionRevision: 0,
      }),
    ).toBe(true);
    expect(
      isFeishuCardActionForActiveRef({
        activeRef,
        pendingCard: question,
        parsed: parseFeishuCardAction(`qt:${activeRef.tag}:3:1:1:0`)!,
        callbackMessageId: "msg-card",
        selectionRevision: 0,
      }),
    ).toBe(false);
    expect(
      isFeishuCardActionForActiveRef({
        activeRef,
        pendingCard: question,
        parsed: parseFeishuCardAction(`qt:${activeRef.tag}:3:0:1`)!,
        callbackMessageId: "msg-card",
        selectionRevision: 0,
      }),
    ).toBe(false);
    expect(
      isFeishuCardActionForActiveRef({
        activeRef,
        pendingCard: question,
        parsed: toggle,
        callbackMessageId: "other-card",
        selectionRevision: 0,
      }),
    ).toBe(false);
  });

  it("replays a deferred callback after cold-start card hydration", async () => {
    class MockSocket {
      readyState = 0;
      onopen: ((event: unknown) => void) | null = null;
      onmessage: ((event: { readonly data: unknown }) => void) | null = null;
      onclose: ((event: { readonly code?: number }) => void) | null = null;
      onerror: ((event: unknown) => void) | null = null;
      send(): void {}
      close(code = 1000): void {
        this.readyState = 3;
        this.onclose?.({ code });
      }
      open(): void {
        this.readyState = 1;
        this.onopen?.({});
      }
    }
    let socket: MockSocket | undefined;
    let deferredProbes = 0;
    let cardActions = 0;
    const adapter = new FeishuAdapter({
      bindingId: "binding-deferred",
      appId: "cli_mock",
      appSecret: "secret",
      region: "feishu",
      remoteUserId: "ou_owner",
      initialPendingCard: radioQuestion,
      logger: { log: () => undefined } as unknown as JsonLogger,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ URL: "wss://msg-frontier.feishu.cn/ws" }),
          {
            status: 200,
          },
        ),
      webSocketFactory: () => {
        socket = new MockSocket();
        return socket;
      },
      sleepImpl: async () => undefined,
    });
    const controller = new AbortController();
    const running = adapter.start({
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      shouldDeferCardCallback: () => {
        deferredProbes += 1;
        return true;
      },
      onCardAction: async () => {
        cardActions += 1;
        return "invalid";
      },
    });
    while (!socket) await Promise.resolve();
    socket.open();
    const tag = activeRef.tag;
    const deferredAction = parseFeishuCardAction(`qr:${tag}:3:0:0`)!;
    expect(
      isFeishuCardActionForActiveRef({
        activeRef,
        pendingCard: radioQuestion,
        parsed: deferredAction,
        callbackMessageId: "msg-card",
        selectionRevision: 0,
      }),
    ).toBe(true);
    socket.onmessage?.({
      data: encodeFeishuFrame({
        seqId: 1,
        logId: 2,
        service: 1,
        method: 1,
        headers: [{ key: "type", value: "event" }],
        payloadEncoding: "json",
        payloadType: "event",
        payload: new TextEncoder().encode(
          JSON.stringify({
            header: {
              event_type: "card.action.trigger",
              event_id: "evt-deferred",
            },
            event: {
              chat_type: "p2p",
              operator: { open_id: "ou_owner" },
              message: { message_id: "msg-card", chat_type: "p2p" },
              action: { value: { action: `qr:${tag}:3:0:0` } },
            },
          }),
        ),
      }),
    });
    adapter.syncAdapterCardState({ active_card_ref: activeRef });
    expect(adapter.getPendingCardStatePatch(radioQuestion)).toMatchObject({
      active_card_ref: activeRef,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(deferredProbes).toBe(1);
    expect(cardActions).toBe(1);
    controller.abort();
    await running;
  });

  it("defers a callback targeting Card B while a stale Card A ref is loaded", async () => {
    const staleRef = {
      ...activeRef,
      tag: feishuCardDecisionTag("decision-old"),
      decisionId: "decision-old",
      version: 2,
      messageId: "msg-old",
    };
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let probes = 0;
    let actions = 0;
    const fixture = createCardAdapter({
      pendingCard: radioQuestion,
      activeRef: staleRef,
      sleepImpl: async () => gate,
    });
    const opened = await openCardAdapter(fixture.adapter, fixture.socket, {
      onInbound: async () => true,
      onStatus: async () => true,
      shouldDeferCardCallback: () => {
        probes += 1;
        return true;
      },
      onCardAction: async () => {
        actions += 1;
        return "invalid";
      },
    });
    opened.socket.emit(
      cardActionEvent(`qr:${activeRef.tag}:3:0:0`, "evt-card-b", "msg-card"),
    );
    await waitFor(() => probes === 1);
    expect(actions).toBe(0);
    fixture.adapter.syncAdapterCardState({ active_card_ref: activeRef });
    release();
    await waitFor(() => actions === 1);
    expect(probes).toBe(1);
    opened.controller.abort();
    await opened.running;
  });

  it("increments deferred attempts and stops at the bounded retry limit", async () => {
    let probes = 0;
    const fixture = createCardAdapter({
      pendingCard: radioQuestion,
      sleepImpl: async () => undefined,
    });
    const opened = await openCardAdapter(fixture.adapter, fixture.socket, {
      onInbound: async () => true,
      onStatus: async () => true,
      shouldDeferCardCallback: () => {
        probes += 1;
        return true;
      },
      onCardAction: async () => "invalid",
    });
    opened.socket.emit(
      cardActionEvent(
        `qr:${activeRef.tag}:3:0:0`,
        "evt-never-hydrates",
        "msg-card",
      ),
    );
    await waitFor(() => probes === 6, `probes=${probes}`);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(probes).toBe(6);
    opened.controller.abort();
    await opened.running;
  });

  it("replays a transient card action error after the ACK", async () => {
    let actions = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blockFirstSleep = true;
    const fixture = createCardAdapter({
      pendingCard: radioQuestion,
      activeRef,
      sleepImpl: async () => {
        if (blockFirstSleep) {
          blockFirstSleep = false;
          await gate;
        }
      },
    });
    const opened = await openCardAdapter(fixture.adapter, fixture.socket, {
      onInbound: async () => true,
      onStatus: async () => true,
      onCardAction: async () => {
        actions += 1;
        return actions === 1 ? "error" : "invalid";
      },
    });
    opened.socket.emit(
      cardActionEvent(`qr:${activeRef.tag}:3:0:0`, "evt-transient", "msg-card"),
    );
    await waitFor(() => actions === 1);
    release();
    await waitFor(() => actions === 2);
    opened.controller.abort();
    await opened.running;
  });

  it("persists a checkbox toggle before changing local state or patching", async () => {
    let statusWrites = 0;
    let patchCalls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blockFirstSleep = true;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/messages/")) patchCalls += 1;
      return cardApiFetch()(input);
    }) as typeof fetch;
    const fixture = createCardAdapter({
      pendingCard: question,
      activeRef,
      fetchImpl,
      sleepImpl: async () => {
        if (blockFirstSleep) {
          blockFirstSleep = false;
          await gate;
        }
      },
    });
    const opened = await openCardAdapter(fixture.adapter, fixture.socket, {
      onInbound: async () => true,
      onStatus: async (update) => {
        if (!update.adapterStatePatch) return true;
        statusWrites += 1;
        return statusWrites > 1;
      },
    });
    opened.socket.emit(
      cardActionEvent(`qt:${activeRef.tag}:3:0:0:0`, "evt-toggle", "msg-card"),
    );
    await waitFor(() => statusWrites === 1);
    expect(
      fixture.adapter.getPendingCardStatePatch(question)?.active_card_ref,
    ).toMatchObject({ selectedCheckboxes: [], selectionRevision: 0 });
    expect(patchCalls).toBe(0);
    release();
    await waitFor(() => statusWrites === 2);
    await waitFor(() => patchCalls === 1);
    expect(
      fixture.adapter.getPendingCardStatePatch(question)?.active_card_ref,
    ).toMatchObject({ selectedCheckboxes: [0], selectionRevision: 1 });
    opened.controller.abort();
    await opened.running;
  });

  it("accepts an equivalent pending-card object replacement after persistence", async () => {
    let patchCalls = 0;
    let replaced = false;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/messages/")) patchCalls += 1;
      return cardApiFetch()(input, init);
    }) as typeof fetch;
    const fixture = createCardAdapter({
      pendingCard: question,
      activeRef,
      fetchImpl,
      sleepImpl: async () => undefined,
    });
    const opened = await openCardAdapter(fixture.adapter, fixture.socket, {
      onInbound: async () => true,
      onStatus: async (update) => {
        if (update.adapterStatePatch && !replaced) {
          replaced = true;
          fixture.adapter.syncPendingCard({
            ...question,
            title: "Equivalent readback",
          });
        }
        return true;
      },
    });
    opened.socket.emit(
      cardActionEvent(
        `qt:${activeRef.tag}:3:0:0:0`,
        "evt-equivalent",
        "msg-card",
      ),
    );
    await waitFor(() => patchCalls === 1, `patchCalls=${patchCalls}`);
    expect(
      fixture.adapter.getPendingCardStatePatch(question)?.active_card_ref,
    ).toMatchObject({ selectedCheckboxes: [0], selectionRevision: 1 });
    opened.controller.abort();
    await opened.running;
  });

  it("retries a failed PATCH and skips it after card identity changes", async () => {
    let patchCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/messages/")) {
        patchCalls += 1;
        if (patchCalls === 1)
          return new Response(JSON.stringify({ code: 500 }), { status: 500 });
      }
      return cardApiFetch()(input, init);
    }) as typeof fetch;
    const fixture = createCardAdapter({
      pendingCard: question,
      activeRef,
      fetchImpl,
      sleepImpl: async () => undefined,
    });
    const opened = await openCardAdapter(fixture.adapter, fixture.socket, {
      onInbound: async () => true,
      onStatus: async () => true,
    });
    opened.socket.emit(
      cardActionEvent(`qt:${activeRef.tag}:3:0:0:0`, "evt-patch", "msg-card"),
    );
    await waitFor(() => patchCalls === 2, `patchCalls=${patchCalls}`);
    expect(patchCalls).toBe(2);
    opened.controller.abort();
    await opened.running;

    let skippedCalls = 0;
    let releaseSkippedRetry!: () => void;
    const skippedRetryGate = new Promise<void>((resolve) => {
      releaseSkippedRetry = resolve;
    });
    const skippedFixture = createCardAdapter({
      pendingCard: question,
      activeRef,
      fetchImpl: async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/messages/")) skippedCalls += 1;
        if (url.includes("/messages/"))
          return new Response(JSON.stringify({ code: 500 }), { status: 500 });
        return cardApiFetch()(input);
      },
      sleepImpl: async (ms) => {
        if (ms >= 200) await skippedRetryGate;
      },
    });
    const skippedOpened = await openCardAdapter(
      skippedFixture.adapter,
      skippedFixture.socket,
      {
        onInbound: async () => true,
        onStatus: async () => true,
      },
    );
    skippedOpened.socket.emit(
      cardActionEvent(
        `qt:${activeRef.tag}:3:0:0:0`,
        "evt-patch-stale",
        "msg-card",
      ),
    );
    await waitFor(() => skippedCalls === 1);
    skippedFixture.adapter.syncPendingCard({
      ...question,
      decisionId: "decision-new",
    });
    releaseSkippedRetry();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(skippedCalls).toBe(1);
    skippedOpened.controller.abort();
    await skippedOpened.running;
  });

  it("patches a submitted card after supervisor-style clear and aborts on replacement", async () => {
    let patchCalls = 0;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("/messages/")) {
        patchCalls += 1;
        if (patchCalls === 1)
          return new Response(JSON.stringify({ code: 500 }), { status: 500 });
      }
      return cardApiFetch()(input, init);
    }) as typeof fetch;
    const submittedFixture = createCardAdapter({
      pendingCard: radioQuestion,
      activeRef,
      fetchImpl,
      sleepImpl: async () => undefined,
    });
    const submittedOpened = await openCardAdapter(
      submittedFixture.adapter,
      submittedFixture.socket,
      {
        onInbound: async () => true,
        onStatus: async () => true,
        onCardAction: async () => {
          submittedFixture.adapter.syncPendingCard(undefined);
          return "submitted";
        },
      },
    );
    submittedOpened.socket.emit(
      cardActionEvent(
        `qr:${activeRef.tag}:3:0:0`,
        "evt-submit-clear",
        "msg-card",
      ),
    );
    await waitFor(() => patchCalls === 2, `patchCalls=${patchCalls}`);
    submittedOpened.controller.abort();
    await submittedOpened.running;

    let aborted = false;
    let replacementPatchCalls = 0;
    let sleepStarted = false;
    let releaseSleep!: () => void;
    const sleepGate = new Promise<void>((resolve) => {
      releaseSleep = resolve;
    });
    const replacementFixture = createCardAdapter({
      pendingCard: radioQuestion,
      activeRef,
      fetchImpl: async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("/messages/")) replacementPatchCalls += 1;
        return cardApiFetch()(input);
      },
      sleepImpl: async (_ms, signal) => {
        sleepStarted = true;
        await new Promise<void>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              resolve();
            },
            { once: true },
          );
          void sleepGate.then(resolve);
        });
      },
    });
    const replacementOpened = await openCardAdapter(
      replacementFixture.adapter,
      replacementFixture.socket,
      {
        onInbound: async () => true,
        onStatus: async () => true,
        onCardAction: async () => {
          replacementFixture.adapter.syncPendingCard(undefined);
          return "submitted";
        },
      },
    );
    replacementOpened.socket.emit(
      cardActionEvent(
        `qr:${activeRef.tag}:3:0:0`,
        "evt-submit-abort",
        "msg-card",
      ),
    );
    await waitFor(() => sleepStarted);
    replacementFixture.adapter.syncPendingCard({
      ...radioQuestion,
      decisionId: "replacement-card",
    });
    await waitFor(() => aborted);
    expect(replacementPatchCalls).toBe(0);
    releaseSleep();
    replacementOpened.controller.abort();
    await replacementOpened.running;
  });

  it("deduplicates repeated card events before invoking the action handler", async () => {
    let actions = 0;
    const fixture = createCardAdapter({
      pendingCard: radioQuestion,
      activeRef,
    });
    const opened = await openCardAdapter(fixture.adapter, fixture.socket, {
      onInbound: async () => true,
      onStatus: async () => true,
      onCardAction: async () => {
        actions += 1;
        return "invalid";
      },
    });
    const event = cardActionEvent(
      `qr:${activeRef.tag}:3:0:0`,
      "evt-duplicate",
      "msg-card",
    );
    opened.socket.emit(event, 1);
    opened.socket.emit(event, 2);
    await waitFor(() => actions === 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(actions).toBe(1);
    opened.controller.abort();
    await opened.running;
  });
});

describe("Feishu REST connection", () => {
  it("single-flights tenant token refresh and tests bot info", async () => {
    let calls = 0;
    const fetchImpl = (async (input: RequestInfo | URL) => {
      calls += 1;
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("tenant_access_token"))
        return new Response(
          JSON.stringify({
            code: 0,
            data: { tenant_access_token: "token", expire: 7200 },
          }),
          { status: 200 },
        );
      return new Response(
        JSON.stringify({
          code: 0,
          data: { app_name: "Mock bot", open_id: "ou_mock" },
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    const manager = new TenantAccessTokenManager({
      region: "feishu",
      appId: "cli_mock",
      appSecret: "secret",
      fetchImpl,
    });
    expect(
      await Promise.all([manager.get(), manager.get(), manager.get()]),
    ).toEqual(["token", "token", "token"]);
    expect(calls).toBe(1);
    const result = await testFeishuConnection(
      { app_id: "cli_mock", app_secret: "secret" },
      { region: "feishu" },
      { fetchImpl },
    );
    expect(result).toMatchObject({
      ok: true,
      botId: "ou_mock",
      displayLabel: "Mock bot",
    });
    expect(calls).toBe(3);
  });
});
