import { describe, expect, it, vi } from "vitest";

import {
  assertSafeDingTalkApiUrl,
  assertSafeDingTalkStreamUrl,
  DingTalkPermanentError,
  parseDingTalkStreamFrame,
  redactDingTalkUrl,
} from "../../src/channels/providers/dingtalk/protocol.js";
import {
  hasUnclosedDingTalkFence,
  splitDingTalkPlainText,
} from "../../src/channels/providers/dingtalk/markdown.js";
import {
  sendDingTalkOutboundMedia,
  testDingTalkConnection,
} from "../../src/channels/providers/dingtalk/rest.js";
import { DingTalkStreamClient } from "../../src/channels/providers/dingtalk/stream-client.js";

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
});
