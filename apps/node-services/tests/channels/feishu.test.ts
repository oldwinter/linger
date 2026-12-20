import { describe, expect, it } from "vitest";

import {
  assertSafeFeishuApiUrl,
  assertSafeFeishuWsUrl,
  decodeFeishuFrame,
  encodeFeishuFrame,
  type FeishuFrame,
} from "../../src/channels/providers/feishu/protocol.js";
import { FeishuFragmentAssembler } from "../../src/channels/providers/feishu/ws-client.js";
import {
  extractFeishuPairingCode,
  hasUnclosedFeishuFence,
  splitFeishuPlainText,
} from "../../src/channels/providers/feishu/markdown.js";
import {
  FeishuApiError,
  mapFeishuSendError,
  readFeishuResponseBytes,
  TenantAccessTokenManager,
  testFeishuConnection,
  uploadFeishuMedia,
} from "../../src/channels/providers/feishu/rest.js";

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
