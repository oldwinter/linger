import { describe, expect, it } from "vitest";

import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  FeishuAdapter,
  isFeishuCardActionForActiveRef,
} from "../../src/channels/providers/feishu/adapter.js";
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
