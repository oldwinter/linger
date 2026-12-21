import { describe, expect, it, vi } from "vitest";

import {
  assertSafeDingTalkApiUrl,
  assertSafeDingTalkStreamUrl,
  DingTalkApiError,
  DingTalkPermanentError,
  dingTalkResponseError,
  parseDingTalkStreamFrame,
  redactDingTalkUrl,
} from "../../src/channels/providers/dingtalk/protocol.js";
import {
  hasUnclosedDingTalkFence,
  splitDingTalkPlainText,
} from "../../src/channels/providers/dingtalk/markdown.js";
import {
  dingtalkApiRequest,
  fetchDingTalkStreamEndpoint,
  postDingTalkMessage,
  sendDingTalkOutboundMedia,
  testDingTalkConnection,
} from "../../src/channels/providers/dingtalk/rest.js";
import { DingTalkStreamClient } from "../../src/channels/providers/dingtalk/stream-client.js";
import { DingTalkAdapter } from "../../src/channels/providers/dingtalk/adapter.js";
import {
  buildDingTalkInteractiveCard,
  dingTalkCardDecisionTag,
  parseDingTalkCardAction,
} from "../../src/channels/providers/dingtalk/cards.js";
import { matchesDingTalkCardIdentity } from "../../src/channels/providers/dingtalk/adapter-helpers.js";

describe("DingTalk Stream provider", () => {
  it("accepts only exact official API and Stream hosts", () => {
    expect(
      assertSafeDingTalkApiUrl(
        "https://api.dingtalk.com/v1.0/gateway/connections/open",
      ),
    ).toContain("api.dingtalk.com");
    expect(
      assertSafeDingTalkStreamUrl(
        "wss://wss-open-connection.dingtalk.com/stream",
      ),
    ).toContain("wss-open-connection.dingtalk.com");
    expect(() =>
      assertSafeDingTalkStreamUrl(
        "wss://tenant.wss-open-connection.dingtalk.com/stream",
      ),
    ).toThrow(DingTalkPermanentError);
    expect(() => assertSafeDingTalkStreamUrl("invalid")).toThrow(
      DingTalkPermanentError,
    );
  });

  it("redacts ticket and access token values before diagnostics", () => {
    const value = redactDingTalkUrl(
      "wss://wss-open-connection.dingtalk.com/s?ticket=secret-ticket&access_token=secret-token",
    );
    expect(value).not.toContain("secret-ticket");
    expect(value).not.toContain("secret-token");
  });

  it("keeps free text out of structured DingTalk error codes", () => {
    expect(dingTalkResponseError({ message: "invalid token" })).toBeUndefined();
    expect(
      dingTalkResponseError({ errmsg: "permission denied" }),
    ).toBeUndefined();
    expect(
      dingTalkResponseError({ code: "invalid_client", message: "details" }),
    ).toBe("invalid_client");
  });

  it("parses JSON frames and keeps fenced markdown chunks valid", () => {
    expect(
      parseDingTalkStreamFrame(
        '{"type":"SYSTEM","topic":"ping","messageId":"m1"}',
      ),
    ).toMatchObject({ type: "SYSTEM", topic: "ping" });
    const chunks = splitDingTalkPlainText(
      "before\n```ts\n" + "x".repeat(5000) + "\n```\nafter",
      120,
    );
    expect(chunks.length).toBeGreaterThan(20);
    expect(chunks.every((chunk) => chunk.length <= 120)).toBe(true);
    expect(chunks.every((chunk) => !hasUnclosedDingTalkFence(chunk))).toBe(
      true,
    );
    expect(chunks.join("\n")).toContain("after");
  });

  it("tests OAuth and gateway with structured success and failure", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "access-token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "ticket",
          }),
          { status: 200 },
        ),
      );
    const result = await testDingTalkConnection(
      { client_id: "client-id", client_secret: "client-secret" },
      undefined,
      { fetchImpl },
    );
    expect(result.ok).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const failed = await testDingTalkConnection(
      { client_id: "client-id", client_secret: "client-secret" },
      undefined,
      {
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(
            JSON.stringify({
              code: "InvalidParameter",
              message: "bad credentials",
            }),
            { status: 401 },
          ),
        ),
      },
    );
    expect(failed).toMatchObject({
      ok: false,
      errorCode: "DINGTALK_INVALID_CREDENTIALS",
    });
  });

  it("ACKs Stream system and callback frames before delivering callbacks", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "access-token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "ticket",
          }),
          { status: 200 },
        ),
      );
    const sent: string[] = [];
    const socket = {
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { readonly data: unknown }) => void) | null,
      onclose: null as
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null,
      onerror: null as ((event: unknown) => void) | null,
      readyState: 1,
      send: (value: string) => sent.push(value),
      close: vi.fn(),
    };
    const abort = new AbortController();
    const frames: unknown[] = [];
    const client = new DingTalkStreamClient({
      bindingId: "binding_mock",
      clientId: "client-id",
      clientSecret: "client-secret",
      logger: { log: vi.fn() } as never,
      fetchImpl,
      webSocketFactory: () => socket,
      connectTimeoutMs: 1000,
      onFrame: (frame) => frames.push(frame),
      onFatalError: vi.fn(async () => undefined),
    });
    const running = client.start(abort.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.onopen?.({});
    socket.onmessage?.({
      data: JSON.stringify({
        type: "SYSTEM",
        topic: "ping",
        messageId: "ping-1",
      }),
    });
    socket.onmessage?.({
      data: JSON.stringify({
        type: "CALLBACK",
        topic: "/v1.0/im/bot/messages/get",
        messageId: "callback-1",
        data: { conversationType: "1" },
      }),
    });
    abort.abort();
    await running;
    expect(sent).toEqual([
      JSON.stringify({ code: 200, messageId: "ping-1" }),
      JSON.stringify({ code: 200, messageId: "callback-1" }),
    ]);
    expect(frames).toHaveLength(1);
  });

  it("resets reconnect backoff after an established stream disconnects", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.toString()
            : input.url;
      if (url.includes("accessToken")) {
        return new Response(
          JSON.stringify({ accessToken: "token", expireIn: 7200 }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          endpoint: "wss://wss-open-connection.dingtalk.com/stream",
          ticket: "ticket",
        }),
        { status: 200 },
      );
    });
    const sockets: Array<{
      onopen: ((event: unknown) => void) | null;
      onmessage: ((event: { readonly data: unknown }) => void) | null;
      onclose:
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null;
      onerror: ((event: unknown) => void) | null;
      readyState: number;
      send: (value: string) => void;
      close: ReturnType<typeof vi.fn>;
    }> = [];
    const delays: number[] = [];
    const abort = new AbortController();
    const client = new DingTalkStreamClient({
      bindingId: "binding_backoff",
      clientId: "client-id",
      clientSecret: "client-secret",
      logger: { log: vi.fn() } as never,
      fetchImpl,
      randomImpl: () => 0.5,
      sleepImpl: async (ms) => {
        delays.push(ms);
        if (delays.length >= 3) {
          abort.abort();
        }
      },
      webSocketFactory: () => {
        const socket = {
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          readyState: 1,
          send: vi.fn(),
          close: vi.fn(),
        };
        sockets.push(socket);
        queueMicrotask(() => {
          if (sockets.length <= 2) {
            // Pre-open failure: escalates backoff (failures = 1, then 2).
            socket.onclose?.({ code: 1006, reason: "network drop" });
          } else {
            // Established connection disconnects later: resets backoff to base.
            socket.onopen?.({});
            socket.onclose?.({ code: 1001, reason: "going away" });
          }
        });
        return socket;
      },
      connectTimeoutMs: 1000,
      onFrame: vi.fn(),
      onFatalError: vi.fn(async () => undefined),
    });

    await client.start(abort.signal);
    expect(delays).toHaveLength(3);
    expect(delays[1]).toBeGreaterThan(delays[0]!);
    expect(delays[2]).toBeLessThan(delays[0]!);
  });

  it("rejects oversized outbound media before any physical fetch", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await sendDingTalkOutboundMedia({
      accessToken: "access-token",
      clientId: "client-id",
      userId: "user-id",
      bytes: new Uint8Array(31 * 1024 * 1024),
      filename: "mock.bin",
      fetchImpl,
    });
    expect(result).toMatchObject({
      ok: false,
      confirmedNotSent: true,
      errorCode: "DINGTALK_MEDIA_TOO_LARGE",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([20, 40, 80])(
    "strips an oversized fence wrapper at maxChars=%i",
    (maxChars) => {
      const chunks = splitDingTalkPlainText(
        "```typescript\n" + "x".repeat(5000) + "\n```",
        maxChars,
      );
      expect(chunks.length).toBeGreaterThan(50);
      expect(chunks.every((chunk) => chunk.length <= maxChars)).toBe(true);
      expect(chunks.every((chunk) => !hasUnclosedDingTalkFence(chunk))).toBe(
        true,
      );
      expect(chunks.join("\n")).toContain("x");
    },
  );

  it("treats a fetch rejection after dispatch as ambiguous", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new Error("socket closed"));
    await expect(
      postDingTalkMessage({
        accessToken: "mock-access-token-1234567890",
        clientId: "client-id",
        userId: "user-id",
        text: "hello",
        fetchImpl,
      }),
    ).rejects.toMatchObject({
      ambiguousDelivery: true,
      confirmedNotSent: false,
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it.each([200, 503])(
    "treats a non-idempotent response body over limit as ambiguous for HTTP %i",
    async (status) => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
        new Response("too large", {
          status,
          headers: { "content-length": String(4 * 1024 * 1024 + 1) },
        }),
      );
      await expect(
        postDingTalkMessage({
          accessToken: "access-token",
          clientId: "client-id",
          userId: "user-id",
          text: "hello",
          fetchImpl,
        }),
      ).rejects.toMatchObject({
        ambiguousDelivery: true,
        confirmedNotSent: false,
      });
    },
  );

  it("keeps an authoritative 4xx body-limit rejection confirmed not sent", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      new Response("too large", {
        status: 413,
        headers: { "content-length": String(4 * 1024 * 1024 + 1) },
      }),
    );
    await expect(
      postDingTalkMessage({
        accessToken: "access-token",
        clientId: "client-id",
        userId: "user-id",
        text: "hello",
        fetchImpl,
      }),
    ).rejects.toMatchObject({
      ambiguousDelivery: false,
      confirmedNotSent: true,
    });
  });

  it("maps gateway authentication and permission failures to permanent diagnostics", async () => {
    const gatewayUnauthorized = await testDingTalkConnection(
      { client_id: "client-id", client_secret: "client-secret" },
      undefined,
      {
        fetchImpl: vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ accessToken: "access-token" }), {
              status: 200,
            }),
          )
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ code: "InvalidToken" }), {
              status: 401,
            }),
          ),
      },
    );
    expect(gatewayUnauthorized).toMatchObject({
      ok: false,
      errorCode: "DINGTALK_INVALID_CREDENTIALS",
    });
    const gatewayForbidden = await testDingTalkConnection(
      { client_id: "client-id", client_secret: "client-secret" },
      undefined,
      {
        fetchImpl: vi
          .fn<typeof fetch>()
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ accessToken: "access-token" }), {
              status: 200,
            }),
          )
          .mockResolvedValueOnce(
            new Response(JSON.stringify({ code: "Forbidden" }), {
              status: 403,
            }),
          ),
      },
    );
    expect(gatewayForbidden).toMatchObject({
      ok: false,
      errorCode: "DINGTALK_PERMISSION_DENIED",
    });
  });

  it("keeps OAuth invalid_request and 429/5xx text transient", async () => {
    const makeResult = async (status: number, body: Record<string, unknown>) =>
      testDingTalkConnection(
        { client_id: "client-id", client_secret: "client-secret" },
        undefined,
        {
          fetchImpl: vi
            .fn<typeof fetch>()
            .mockResolvedValue(new Response(JSON.stringify(body), { status })),
        },
      );
    await expect(
      makeResult(400, { code: "invalid_request", message: "invalid token" }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "DINGTALK_CONNECTION_FAILED",
    });
    await expect(
      makeResult(400, { code: "invalidClientIdOrSecret" }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "DINGTALK_INVALID_CREDENTIALS",
    });
    await expect(
      makeResult(429, { message: "invalid token, try later" }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "DINGTALK_RATE_LIMITED",
    });
    await expect(
      makeResult(503, { message: "permission denied by temporary outage" }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "DINGTALK_SERVICE_UNAVAILABLE",
    });
  });

  it("redacts known credentials from provider error messages", async () => {
    const secret = "mock-client-secret-very-sensitive";
    const token = "mock-access-token-very-sensitive";
    await expect(
      dingtalkApiRequest({
        path: "/v1.0/test",
        accessToken: token,
        knownSecrets: [secret, token],
        body: { clientSecret: secret },
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(JSON.stringify({ message: `${secret} ${token}` }), {
            status: 400,
          }),
        ),
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(DingTalkApiError);
      expect(String(error)).not.toContain(secret);
      expect(String(error)).not.toContain(token);
      return true;
    });
  });

  it("redacts short key-value credentials and session webhook tokens", async () => {
    const secret = "s3cr3t";
    const webhook = "whk";
    await expect(
      dingtalkApiRequest({
        path: "/v1.0/test",
        accessToken: "tok",
        knownSecrets: [secret, webhook],
        fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(
          new Response(
            JSON.stringify({
              message: `client_secret=${secret} sessionWebhook: ${webhook}`,
            }),
            { status: 400 },
          ),
        ),
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(String(error)).not.toContain(secret);
      expect(String(error)).not.toContain(webhook);
      return true;
    });
  });

  it("keeps outer Stream frame IDs in inbound deduplication", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "access-token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "ticket",
          }),
          { status: 200 },
        ),
      );
    const socket = {
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { readonly data: unknown }) => void) | null,
      onclose: null as
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null,
      onerror: null as ((event: unknown) => void) | null,
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
    };
    const abort = new AbortController();
    const onInbound = vi.fn(async () => true);
    const adapter = new DingTalkAdapter({
      bindingId: "binding-mock",
      clientId: "client-id",
      clientSecret: "client-secret",
      remoteUserId: "owner-1",
      logger: { log: vi.fn() } as never,
      fetchImpl,
      webSocketFactory: () => socket,
    });
    const running = adapter.start({
      signal: abort.signal,
      onInbound,
      onStatus: vi.fn(async () => true),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.onopen?.({});
    const frame = JSON.stringify({
      type: "CALLBACK",
      topic: "/v1.0/im/bot/messages/get",
      eventId: "outer-only-id",
      data: {
        conversationType: "1",
        senderId: "owner-1",
        text: "hello",
      },
    });
    socket.onmessage?.({ data: frame });
    socket.onmessage?.({ data: frame });
    await vi.waitFor(() => expect(onInbound).toHaveBeenCalledTimes(1));
    abort.abort();
    await running;
  });

  it("rejects stale card versions and out-of-range question options", () => {
    const decisionId = "decision-mock";
    const tag = dingTalkCardDecisionTag(decisionId);
    const pending = {
      decisionId,
      decisionKind: "agent_change",
      kind: "question" as const,
      version: 2,
      title: "Question",
      questions: [
        {
          id: "q1",
          prompt: "Pick",
          input: "radio" as const,
          options: [{ id: "only", label: "Only", value: "only" }],
        },
      ],
      currentIndex: 0,
      answers: {},
    };
    const ref = {
      tag,
      decisionId,
      kind: "question" as const,
      version: 2,
      stepIndex: 0,
      messageId: "instance-1",
    };
    const stale = parseDingTalkCardAction(`qr:${tag}:1:0:0`)!;
    const future = parseDingTalkCardAction(`qr:${tag}:3:0:0`)!;
    const outOfRange = parseDingTalkCardAction(`qr:${tag}:2:0:1`)!;
    expect(
      matchesDingTalkCardIdentity(stale, ref, pending, "instance-1", String),
    ).toBe(false);
    expect(
      matchesDingTalkCardIdentity(future, ref, pending, "instance-1", String),
    ).toBe(false);
    expect(
      matchesDingTalkCardIdentity(
        outOfRange,
        ref,
        pending,
        "instance-1",
        String,
      ),
    ).toBe(false);
  });

  it("renders checkbox toggle buttons together with a qs submit button", () => {
    const card = buildDingTalkInteractiveCard(
      {
        decisionId: "decision-checkbox",
        kind: "question",
        version: 3,
        title: "Choose",
        questions: [
          {
            id: "q1",
            prompt: "Choose several",
            input: "checkbox",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
          },
        ],
        currentIndex: 0,
        answers: {},
      },
      new Set([1]),
      2,
    );
    const buttons = (card.cardData as { buttons: { action: string }[] })
      .buttons;
    expect(buttons.map((button) => button.action)).toEqual([
      `qt:${dingTalkCardDecisionTag("decision-checkbox")}:3:0:0:2`,
      `qt:${dingTalkCardDecisionTag("decision-checkbox")}:3:0:1:2`,
      `qs:${dingTalkCardDecisionTag("decision-checkbox")}:3:0:2`,
    ]);
  });

  it("tracks OAuth expireIn with a safety margin", async () => {
    const now = Date.now();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "token", expireIn: 120 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "ticket",
          }),
          { status: 200 },
        ),
      );
    const result = await fetchDingTalkStreamEndpoint({
      clientId: "client-id",
      clientSecret: "client-secret",
      fetchImpl,
    });
    expect(result.accessTokenExpiresAtMs).toBeGreaterThan(now + 80_000);
    expect(result.accessTokenExpiresAtMs).toBeLessThanOrEqual(now + 120_000);
  });

  it("accepts a first pairing callback and protects the greeting with both send guards", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "access-token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "ticket",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ processQueryKey: "greeting-id" }), {
          status: 200,
        }),
      );
    const socket = {
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { readonly data: unknown }) => void) | null,
      onclose: null as
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null,
      onerror: null as ((event: unknown) => void) | null,
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
    };
    const abort = new AbortController();
    const onClaimPairing = vi.fn(async () => ({
      claimed: true as const,
      remoteUserId: "owner-1",
    }));
    const beforeAttempt = vi.fn(async () => true);
    const adapter = new DingTalkAdapter({
      bindingId: "binding-mock",
      clientId: "client-id",
      clientSecret: "client-secret",
      logger: { log: vi.fn() } as never,
      fetchImpl,
      webSocketFactory: () => socket,
    });
    const running = adapter.start({
      signal: abort.signal,
      onInbound: vi.fn(async () => true),
      onStatus: vi.fn(async () => undefined),
      onClaimPairing,
      verifyBindingActive: beforeAttempt,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.onopen?.({});
    socket.onmessage?.({
      data: JSON.stringify({
        type: "CALLBACK",
        topic: "/v1.0/im/bot/messages/get",
        messageId: "pairing-message",
        data: {
          conversationType: "1",
          senderId: "owner-1",
          text: "ABC123",
        },
      }),
    });
    await vi.waitFor(() => expect(onClaimPairing).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect(beforeAttempt).toHaveBeenCalledTimes(2);
    abort.abort();
    await running;
  });

  it("returns after checkbox toggles and submits the latest selection on qs", async () => {
    const decisionId = "decision-checkbox-adapter";
    const tag = dingTalkCardDecisionTag(decisionId);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "access-token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "ticket",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    const socket = {
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { readonly data: unknown }) => void) | null,
      onclose: null as
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null,
      onerror: null as ((event: unknown) => void) | null,
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
    };
    const abort = new AbortController();
    const onCardAction = vi.fn(async () => "submitted" as const);
    const adapter = new DingTalkAdapter({
      bindingId: "binding-mock",
      clientId: "client-id",
      clientSecret: "client-secret",
      remoteUserId: "owner-1",
      initialPendingCard: {
        decisionId,
        kind: "question",
        version: 1,
        title: "Choose",
        questions: [
          {
            id: "q1",
            prompt: "Choose several",
            input: "checkbox",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
          },
        ],
        currentIndex: 0,
        answers: {},
      },
      initialState: {
        active_card_ref: {
          tag,
          decisionId,
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: "instance-1",
          selectedCheckboxes: [],
          selectionRevision: 0,
        },
      },
      logger: { log: vi.fn() } as never,
      fetchImpl,
      webSocketFactory: () => socket,
    });
    const onStatus = vi.fn(async () => true);
    const running = adapter.start({
      signal: abort.signal,
      onInbound: vi.fn(async () => true),
      onStatus,
      onCardAction,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.onopen?.({});
    const sendAction = (eventId: string, action: string) => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "CALLBACK",
          topic: "/v1.0/card/instances/callback",
          eventId,
          data: {
            conversationType: "1",
            senderId: "owner-1",
            action,
            cardInstanceId: "instance-1",
          },
        }),
      });
    };
    sendAction("toggle-event", `qt:${tag}:1:0:0:0`);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect(onCardAction).not.toHaveBeenCalled();
    sendAction("submit-event", `qs:${tag}:1:0:1`);
    await vi.waitFor(() => expect(onCardAction).toHaveBeenCalledTimes(1));
    expect(onCardAction).toHaveBeenCalledWith(
      expect.objectContaining({ decisionId, answerText: "1" }),
    );
    expect(onStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        adapterStatePatch: expect.objectContaining({
          active_card_ref: expect.objectContaining({ selectionRevision: 1 }),
        }),
      }),
    );
    abort.abort();
    await running;
  });

  it("rejects group card callbacks and mismatched card identity before actions", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "access-token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "ticket",
          }),
          { status: 200 },
        ),
      );
    const socket = {
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { readonly data: unknown }) => void) | null,
      onclose: null as
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null,
      onerror: null as ((event: unknown) => void) | null,
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
    };
    const abort = new AbortController();
    const onCardAction = vi.fn(async () => "submitted" as const);
    const shouldDefer = vi.fn(() => true);
    const decisionId = "decision-mock";
    const adapter = new DingTalkAdapter({
      bindingId: "binding-mock",
      clientId: "client-id",
      clientSecret: "client-secret",
      remoteUserId: "owner-1",
      initialPendingCard: {
        decisionId,
        decisionKind: "approval",
        kind: "approval",
        version: 1,
        title: "Approve",
      },
      initialState: {
        active_card_ref: {
          tag: dingTalkCardDecisionTag(decisionId),
          decisionId,
          kind: "approval",
          version: 1,
          messageId: "instance-1",
        },
      },
      logger: { log: vi.fn() } as never,
      fetchImpl,
      webSocketFactory: () => socket,
    });
    const abortable = adapter.start({
      signal: abort.signal,
      onInbound: vi.fn(async () => true),
      onStatus: vi.fn(async () => undefined),
      onCardAction,
      shouldDeferCardCallback: shouldDefer,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.onopen?.({});
    const sendCallback = (
      conversationType: string,
      tag: string,
      eventId: string,
    ) => {
      socket.onmessage?.({
        data: JSON.stringify({
          type: "CALLBACK",
          topic: "/v1.0/card/instances/callback",
          eventId,
          data: {
            conversationType,
            senderId: "owner-1",
            action: `ap:${tag}:1:1`,
            cardInstanceId: "instance-1",
          },
        }),
      });
    };
    sendCallback("2", dingTalkCardDecisionTag(decisionId), "group-event");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onCardAction).not.toHaveBeenCalled();
    sendCallback("1", "0000000000000000", "wrong-tag-event");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(onCardAction).not.toHaveBeenCalled();
    expect(shouldDefer).toHaveBeenCalled();
    sendCallback("1", dingTalkCardDecisionTag(decisionId), "valid-event");
    await vi.waitFor(() => expect(onCardAction).toHaveBeenCalledTimes(1));
    abort.abort();
    await abortable;
  });

  it("defers a callback while card state is missing and replays after hydration", async () => {
    const decisionId = "decision-deferred";
    const tag = dingTalkCardDecisionTag(decisionId);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "access-token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "ticket",
          }),
          { status: 200 },
        ),
      );
    const socket = {
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { readonly data: unknown }) => void) | null,
      onclose: null as
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null,
      onerror: null as ((event: unknown) => void) | null,
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
    };
    const abort = new AbortController();
    const shouldDefer = vi.fn(() => true);
    const onCardAction = vi.fn(async () => "submitted" as const);
    const adapter = new DingTalkAdapter({
      bindingId: "binding-mock",
      clientId: "client-id",
      clientSecret: "client-secret",
      remoteUserId: "owner-1",
      logger: { log: vi.fn() } as never,
      fetchImpl,
      webSocketFactory: () => socket,
    });
    const running = adapter.start({
      signal: abort.signal,
      onInbound: vi.fn(async () => true),
      onStatus: vi.fn(async () => true),
      onCardAction,
      shouldDeferCardCallback: shouldDefer,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.onopen?.({});
    socket.onmessage?.({
      data: JSON.stringify({
        type: "CALLBACK",
        topic: "/v1.0/card/instances/callback",
        eventId: "deferred-event",
        data: {
          conversationType: "1",
          senderId: "owner-1",
          action: `ap:${tag}:1:1`,
          cardInstanceId: "instance-1",
        },
      }),
    });
    await vi.waitFor(() => expect(shouldDefer).toHaveBeenCalledTimes(1));
    adapter.syncPendingCard({
      decisionId,
      decisionKind: "approval",
      kind: "approval",
      version: 1,
      title: "Approve",
    });
    adapter.syncAdapterCardState({
      active_card_ref: {
        tag,
        decisionId,
        kind: "approval",
        version: 1,
        messageId: "instance-1",
      },
    });
    await vi.waitFor(() => expect(onCardAction).toHaveBeenCalledTimes(1));
    abort.abort();
    await running;
  });

  it("defers a lock-time identity mismatch and replays after hydration", async () => {
    const decisionId = "decision-lock-deferred";
    const tag = dingTalkCardDecisionTag(decisionId);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "access-token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "ticket",
          }),
          { status: 200 },
        ),
      );
    const socket = {
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { readonly data: unknown }) => void) | null,
      onclose: null as
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null,
      onerror: null as ((event: unknown) => void) | null,
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
    };
    const abort = new AbortController();
    const pending = {
      decisionId,
      decisionKind: "approval" as const,
      kind: "approval" as const,
      version: 1,
      title: "Approve",
    };
    const onCardAction = vi.fn(async () => "submitted" as const);
    const shouldDefer = vi.fn(() => true);
    let versionReads = 0;
    const proxiedPending = new Proxy(pending, {
      get(target, property, receiver) {
        if (property === "version") {
          versionReads += 1;
          if (versionReads === 3)
            adapter.syncAdapterCardState({
              active_card_ref: {
                tag,
                decisionId,
                kind: "approval",
                version: 1,
                messageId: "stale-instance",
              },
            });
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const adapter = new DingTalkAdapter({
      bindingId: "binding-mock",
      clientId: "client-id",
      clientSecret: "client-secret",
      remoteUserId: "owner-1",
      initialPendingCard: proxiedPending,
      initialState: {
        active_card_ref: {
          tag,
          decisionId,
          kind: "approval",
          version: 1,
          messageId: "instance-1",
        },
      },
      logger: { log: vi.fn() } as never,
      fetchImpl,
      webSocketFactory: () => socket,
    });
    const running = adapter.start({
      signal: abort.signal,
      onInbound: vi.fn(async () => true),
      onStatus: vi.fn(async () => true),
      onCardAction,
      shouldDeferCardCallback: shouldDefer,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    socket.onopen?.({});
    socket.onmessage?.({
      data: JSON.stringify({
        type: "CALLBACK",
        topic: "/v1.0/card/instances/callback",
        eventId: "lock-deferred-event",
        data: {
          conversationType: "1",
          senderId: "owner-1",
          action: `ap:${tag}:1:1`,
          cardInstanceId: "instance-1",
        },
      }),
    });
    await vi.waitFor(() => expect(shouldDefer).toHaveBeenCalledTimes(1));
    expect(onCardAction).not.toHaveBeenCalled();
    adapter.syncAdapterCardState({
      active_card_ref: {
        tag,
        decisionId,
        kind: "approval",
        version: 1,
        messageId: "instance-1",
      },
    });
    await vi.waitFor(() => expect(onCardAction).toHaveBeenCalledTimes(1));
    abort.abort();
    await running;
  });

  it("rejects the old token after disconnect and start finally cleanup", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ accessToken: "access-token", expireIn: 120 }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "ticket",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    const socket = {
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { readonly data: unknown }) => void) | null,
      onclose: null as
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null,
      onerror: null as ((event: unknown) => void) | null,
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
    };
    const sleepImpl = vi.fn((_ms: number, signal?: AbortSignal) =>
      signal?.aborted
        ? Promise.resolve()
        : new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          ),
    );
    const abort = new AbortController();
    const adapter = new DingTalkAdapter({
      bindingId: "binding-mock",
      clientId: "client-id",
      clientSecret: "client-secret",
      remoteUserId: "owner-1",
      logger: { log: vi.fn() } as never,
      fetchImpl,
      webSocketFactory: () => socket,
      sleepImpl,
    });
    const running = adapter.start({
      signal: abort.signal,
      onInbound: vi.fn(async () => true),
      onStatus: vi.fn(async () => true),
    });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    socket.onopen?.({});
    await expect(
      adapter.sendText({ text: "before disconnect", roomSeq: 1 }),
    ).resolves.toMatchObject({ ok: true });
    socket.onclose?.({ code: 1000 });
    await vi.waitFor(() =>
      expect(
        adapter.sendText({ text: "after disconnect", roomSeq: 2 }),
      ).resolves.toMatchObject({
        ok: false,
        errorCode: "DINGTALK_NOT_CONNECTED",
      }),
    );
    abort.abort();
    await running;
    await expect(
      adapter.sendText({ text: "after stop", roomSeq: 3 }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: "DINGTALK_NOT_CONNECTED",
    });
  });

  it("redacts all provider credentials from inbound failure logs", async () => {
    const clientSecret = "client-secret-sensitive";
    const accessToken = "access-token-sensitive";
    const ticket = "ticket-sensitive";
    const sessionWebhook = "session-webhook-sensitive";
    const logs: Array<{ readonly fields?: Readonly<Record<string, unknown>> }> =
      [];
    const logger = {
      log: vi.fn(
        (
          _level: string,
          _event: string,
          fields?: Readonly<Record<string, unknown>>,
        ) => logs.push({ fields }),
      ),
      child: vi.fn(),
    } as never;
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket,
          }),
          { status: 200 },
        ),
      );
    const socket = {
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { readonly data: unknown }) => void) | null,
      onclose: null as
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null,
      onerror: null as ((event: unknown) => void) | null,
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
    };
    const abort = new AbortController();
    const adapter = new DingTalkAdapter({
      bindingId: "binding-mock",
      clientId: "client-id",
      clientSecret,
      remoteUserId: "owner-1",
      logger,
      fetchImpl,
      webSocketFactory: () => socket,
      sleepImpl: () => {
        throw new Error(
          `clientSecret=${clientSecret} access_token=${accessToken} ticket=${ticket} sessionWebhook=${sessionWebhook}`,
        );
      },
    });
    const running = adapter.start({
      signal: abort.signal,
      onInbound: vi.fn(async () => {
        throw new Error(
          `clientSecret=${clientSecret} access_token=${accessToken} ticket=${ticket} sessionWebhook=${sessionWebhook}`,
        );
      }),
      onStatus: vi.fn(async () => true),
    });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    socket.onopen?.({});
    socket.onmessage?.({
      data: JSON.stringify({
        type: "CALLBACK",
        topic: "/v1.0/im/bot/messages/get",
        eventId: "log-redaction-event",
        data: {
          conversationType: "1",
          senderId: "owner-1",
          text: "hello",
        },
      }),
    });
    await vi.waitFor(() => expect(logs.length).toBeGreaterThan(0));
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(clientSecret);
    expect(serialized).not.toContain(accessToken);
    expect(serialized).not.toContain(ticket);
    expect(serialized).not.toContain(sessionWebhook);
    abort.abort();
    await running;
  });

  it("resumes a persisted card redraw after Stream authentication on cold start", async () => {
    const decisionId = "decision-redraw";
    const tag = dingTalkCardDecisionTag(decisionId);
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ accessToken: "access-token" }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "ticket",
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValue(new Response(JSON.stringify({}), { status: 200 }));
    const socket = {
      onopen: null as ((event: unknown) => void) | null,
      onmessage: null as ((event: { readonly data: unknown }) => void) | null,
      onclose: null as
        | ((event: {
            readonly code?: number;
            readonly reason?: string;
          }) => void)
        | null,
      onerror: null as ((event: unknown) => void) | null,
      readyState: 1,
      send: vi.fn(),
      close: vi.fn(),
    };
    const abort = new AbortController();
    const adapter = new DingTalkAdapter({
      bindingId: "binding-mock",
      clientId: "client-id",
      clientSecret: "client-secret",
      remoteUserId: "owner-1",
      initialPendingCard: {
        decisionId,
        decisionKind: "approval",
        kind: "approval",
        version: 1,
        title: "Approve",
      },
      initialState: {
        active_card_ref: {
          tag,
          decisionId,
          kind: "approval",
          version: 1,
          messageId: "instance-1",
          selectionRevision: 0,
        },
        pending_card_redraw: {
          tag,
          decisionId,
          kind: "approval",
          version: 1,
          messageId: "instance-1",
          selectionRevision: 0,
        },
      },
      logger: { log: vi.fn() } as never,
      fetchImpl,
      webSocketFactory: () => socket,
    });
    const running = adapter.start({
      signal: abort.signal,
      onInbound: vi.fn(async () => true),
      onStatus: vi.fn(async () => true),
    });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(3));
    expect(fetchImpl.mock.calls[2]?.[0]).toContain("/v1.0/card/instances");
    abort.abort();
    await running;
  });
});
