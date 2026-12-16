import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import {
  clearNodeAirgapLedger,
  getNodeAirgapSnapshot,
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
} from "../../src/airgap-runtime.js";
import {
  assertSafeDiscordApiUrl,
  assertSafeDiscordCdnUrl,
  assertSafeDiscordGatewayUrl,
  computeDiscordBackoffMs,
  DISCORD_GATEWAY_OP,
  DISCORD_INTENT_DIRECT_MESSAGES,
  DISCORD_INTENT_MESSAGE_CONTENT,
  DISCORD_MAX_TEXT_CHARS,
  DISCORD_REQUIRED_INTENTS,
  DiscordBotAdapter,
  DiscordGatewayClient,
  extractDiscordBotIdFromToken,
  extractDiscordPairingCode,
  isValidDiscordBotToken,
  redactDiscordToken,
  splitDiscordText,
  testDiscordConnection,
  type DiscordWebSocketLike,
} from "../../src/channels/providers/discord/index.js";

const VALID_TOKEN = [
  Buffer.from("123456789012345678", "utf8").toString("base64url"),
  "TestTs",
  "SyntheticDiscordTokenFixture0123",
].join(".");

function silentLogger() {
  return createJsonLogger({ service: "channels-discord-test", level: "off" });
}

class FakeWebSocket implements DiscordWebSocketLike {
  readyState = 1;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose:
    | ((event: { readonly code?: number; readonly reason?: string }) => void)
    | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: Array<Record<string, unknown>> = [];
  readonly closedWith: Array<{
    readonly code?: number;
    readonly reason?: string;
  }> = [];

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code?: number, reason?: string): void {
    this.closedWith.push({
      ...(code !== undefined ? { code } : {}),
      ...(reason !== undefined ? { reason } : {}),
    });
    this.readyState = 3;
    const handler = this.onclose;
    if (handler) {
      queueMicrotask(() => {
        handler({
          ...(code !== undefined ? { code } : {}),
          ...(reason !== undefined ? { reason } : {}),
        });
      });
    }
  }

  emitOpen(): void {
    this.readyState = 1;
    this.onopen?.({});
  }

  emitMessage(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  emitClose(code: number, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
}

afterEach(() => {
  vi.useRealTimers();
  resetNodeAirgapForTest();
});

describe("Discord protocol validation, redaction, and allowlists", () => {
  it("validates diverse bot token shapes while rejecting whitespace, control chars, and huge garbage", () => {
    expect(isValidDiscordBotToken(VALID_TOKEN)).toBe(true);
    expect(isValidDiscordBotToken("  discord-v2-opaque-token-123456  ")).toBe(
      true,
    );
    expect(extractDiscordBotIdFromToken(VALID_TOKEN)).toBe(
      "123456789012345678",
    );

    for (const bad of [
      "",
      "   ",
      "short",
      "bad token with space",
      "bad\ntokenvalue",
      "bad\x00tokenvalue",
      "x".repeat(513),
    ]) {
      expect(isValidDiscordBotToken(bad), bad).toBe(false);
    }

    const scrubbed = redactDiscordToken(
      `Authorization: Bot ${VALID_TOKEN} failed with ${VALID_TOKEN}`,
      VALID_TOKEN,
    );
    expect(scrubbed).not.toContain(VALID_TOKEN);
    expect(scrubbed).toContain("Bot <redacted>");
  });

  it("enforces strict Discord API, Gateway, and CDN host allowlists", () => {
    expect(
      assertSafeDiscordApiUrl("https://discord.com/api/v10/users/@me"),
    ).toBe("https://discord.com/api/v10/users/@me");
    expect(() =>
      assertSafeDiscordApiUrl("http://discord.com/api/v10/users/@me"),
    ).toThrow();
    expect(() =>
      assertSafeDiscordApiUrl("https://evil.com/api/v10/users/@me"),
    ).toThrow();
    expect(() =>
      assertSafeDiscordApiUrl(
        "https://user:pass@discord.com/api/v10/users/@me",
      ),
    ).toThrow();
    expect(() =>
      assertSafeDiscordApiUrl("https://discord.com:8443/api/v10/users/@me"),
    ).toThrow();

    expect(assertSafeDiscordGatewayUrl("wss://gateway.discord.gg")).toBe(
      "wss://gateway.discord.gg/?v=10&encoding=json",
    );
    expect(
      assertSafeDiscordGatewayUrl("wss://gateway-us-east1-b.discord.gg"),
    ).toBe("wss://gateway-us-east1-b.discord.gg/?v=10&encoding=json");
    expect(
      assertSafeDiscordGatewayUrl("wss://us-east1-b.gateway.discord.gg"),
    ).toBe("wss://us-east1-b.gateway.discord.gg/?v=10&encoding=json");

    for (const badGw of [
      "ws://gateway.discord.gg",
      "wss://discord.gg",
      "wss://discord.gg.evil.com",
      "wss://a.b.discord.gg",
      "wss://evil.example.com",
      "wss://user:pass@gateway.discord.gg",
      "wss://gateway.discord.gg:8443",
    ]) {
      expect(() => assertSafeDiscordGatewayUrl(badGw), badGw).toThrow();
    }

    expect(
      assertSafeDiscordCdnUrl(
        "https://cdn.discordapp.com/attachments/1/2/a.png",
      ),
    ).toBe("https://cdn.discordapp.com/attachments/1/2/a.png");
    expect(
      assertSafeDiscordCdnUrl(
        "https://media.discordapp.net/attachments/1/2/a.png",
      ),
    ).toBe("https://media.discordapp.net/attachments/1/2/a.png");
    for (const badCdn of [
      "http://cdn.discordapp.com/a.png",
      "https://cdn.discordapp.com.evil.com/a.png",
      "https://127.0.0.1/a.png",
      "https://user:pass@cdn.discordapp.com/a.png",
    ]) {
      expect(() => assertSafeDiscordCdnUrl(badCdn), badCdn).toThrow();
    }
  });

  it("extracts valid 6-char pairing codes and ignores normal prose", () => {
    expect(extractDiscordPairingCode("KLM789")).toBe("KLM789");
    expect(extractDiscordPairingCode("klm-789")).toBe("KLM789");
    expect(extractDiscordPairingCode("/pair klm 789")).toBe("KLM789");
    expect(extractDiscordPairingCode("!pair KLM_789")).toBe("KLM789");
    expect(extractDiscordPairingCode("hello world")).toBeUndefined();
    expect(extractDiscordPairingCode("1")).toBeUndefined();
    expect(extractDiscordPairingCode("/pair")).toBeUndefined();
  });
});

describe("Discord 2000-char URL-safe & code-fence-aware splitting", () => {
  it("never slices a URL across chunk boundaries", () => {
    const url =
      "https://example.com/very/long/path/with/query?token=abc&ref=1234567890&section=overview";
    const prefix = `${"word ".repeat(390)}`;
    const input = `${prefix}${url} trailing words after link`;
    const chunks = splitDiscordText(input, DISCORD_MAX_TEXT_CHARS);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
    }
    expect(chunks.some((c) => c.includes(url))).toBe(true);
  });

  it("keeps short fenced code blocks intact and cleanly closes/reopens oversized code fences", () => {
    const prose = "Intro paragraph.\n".repeat(117);
    const shortBlock = "```ts\nconst answer = 42;\nconsole.log(answer);\n```";
    const shortChunks = splitDiscordText(
      `${prose}\n${shortBlock}`,
      DISCORD_MAX_TEXT_CHARS,
    );
    expect(shortChunks.length).toBe(2);
    expect(shortChunks[1]).toBe(shortBlock);

    const lines = Array.from(
      { length: 120 },
      (_, i) =>
        `const line_${String(i)} = "payload_value_${String(i).padStart(4, "0")}";`,
    );
    const bigFence = `\`\`\`ts\n${lines.join("\n")}\n\`\`\``;
    const bigChunks = splitDiscordText(bigFence, DISCORD_MAX_TEXT_CHARS);
    expect(bigChunks.length).toBeGreaterThanOrEqual(3);
    for (const chunk of bigChunks) {
      expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
      const fenceLines = chunk
        .split("\n")
        .filter((l) => /^`{3,}/.test(l.trim()));
      expect(fenceLines.length % 2).toBe(0);
      expect(chunk.startsWith("```ts\n")).toBe(true);
      expect(chunk.endsWith("\n```")).toBe(true);
    }
  });

  it("never splits multi-code-unit emoji graphemes", () => {
    const emojiText = "👨‍👩‍👧‍👦".repeat(60);
    const chunks = splitDiscordText(emojiText, 50);
    for (const c of chunks) {
      expect(c.length).toBeLessThanOrEqual(50);
      expect(c.includes("\uFFFD")).toBe(false);
    }
    expect(chunks.join("")).toBe(emojiText);
  });
});

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

describe("Discord REST connectivity test & Air-Gapped Mode", () => {
  it("verifies token via GET /api/v10/users/@me, reports Network Activity, and maps 401/403/429/airgap errors", async () => {
    clearNodeAirgapLedger();
    const calls: Array<{ url: string; auth: string | null }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      const url = requestUrl(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get("authorization") });
      return Response.json({
        id: "123456789012345678",
        username: "lingerx_bot",
        discriminator: "0",
        global_name: "LingerX Assistant",
      });
    };

    const ok = await testDiscordConnection(
      { bot_token: VALID_TOKEN },
      { fetchImpl: fetchMock },
    );
    expect(ok).toEqual({
      ok: true,
      botId: "123456789012345678",
      botUsername: "lingerx_bot",
      displayLabel: "LingerX Assistant",
    });
    expect(calls[0]?.url).toBe("https://discord.com/api/v10/users/@me");
    expect(calls[0]?.auth).toBe(`Bot ${VALID_TOKEN}`);

    const snap = getNodeAirgapSnapshot();
    expect(
      snap.activity_events.some(
        (ev) =>
          ev.source === "channel" &&
          ev.kind === "auth" &&
          ev.target === "discord.com" &&
          ev.state === "complete",
      ),
    ).toBe(true);

    const unauthorized = await testDiscordConnection(
      { bot_token: VALID_TOKEN },
      {
        fetchImpl: async () =>
          Response.json({ message: "401: Unauthorized" }, { status: 401 }),
      },
    );
    expect(unauthorized.ok).toBe(false);
    expect(unauthorized.errorCode).toBe("DISCORD_UNAUTHORIZED");

    const forbidden = await testDiscordConnection(
      { bot_token: VALID_TOKEN },
      {
        fetchImpl: async () =>
          Response.json({ message: "Missing Access" }, { status: 403 }),
      },
    );
    expect(forbidden.ok).toBe(false);
    expect(forbidden.errorCode).toBe("DISCORD_FORBIDDEN");

    const rateLimited = await testDiscordConnection(
      { bot_token: VALID_TOKEN },
      {
        fetchImpl: async () =>
          Response.json({ retry_after: 5 }, { status: 429 }),
      },
    );
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.errorCode).toBe("DISCORD_RATE_LIMITED");

    const networkErr = await testDiscordConnection(
      { bot_token: VALID_TOKEN },
      {
        fetchImpl: async () => {
          throw new Error(`connect ECONNREFUSED Bot ${VALID_TOKEN}`);
        },
      },
    );
    expect(networkErr.ok).toBe(false);
    expect(networkErr.errorCode).toBe("DISCORD_NETWORK_ERROR");
    expect(networkErr.message).not.toContain(VALID_TOKEN);

    // Air-Gapped Mode blocks test before any fetch.
    setNodeAirgapEnabled(true, "test", false);
    const spyFetch = vi.fn();
    const blocked = await testDiscordConnection(
      { bot_token: VALID_TOKEN },
      { fetchImpl: spyFetch as unknown as typeof fetch },
    );
    expect(blocked.ok).toBe(false);
    expect(blocked.errorCode).toBe("AIRGAP_BLOCKED");
    expect(spyFetch).not.toHaveBeenCalled();
  });
});

describe("DiscordGatewayClient state machine", () => {
  it("discovers /gateway/bot, identifies with minimal intents, heartbeats, detects zombie ACK loss, and RESUMEs via allowlisted resume_gateway_url", async () => {
    vi.useFakeTimers();
    const sockets: FakeWebSocket[] = [];
    const gatewayFetch = vi.fn(async () =>
      Response.json({ url: "wss://gateway.discord.gg" }),
    );
    const client = new DiscordGatewayClient({
      bindingId: "imc_dc_1",
      botToken: VALID_TOKEN,
      baseOrigin: "https://discord.com",
      logger: silentLogger(),
      fetchImpl: gatewayFetch,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      randomImpl: () => 0.5,
      sleepImpl: async () => undefined,
    });

    const readyEvents: Array<{ resumed: boolean; botUserId: string }> = [];
    const controller = new AbortController();
    const runPromise = client.run(controller.signal, {
      onReady: async (info) => {
        readyEvents.push({ resumed: info.resumed, botUserId: info.botUserId });
      },
      onDispatch: () => undefined,
      onFatalError: async () => undefined,
      onTransientError: async () => undefined,
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(sockets.length).toBe(1);
    const ws1 = sockets[0]!;
    expect(ws1.url).toBe("wss://gateway.discord.gg/?v=10&encoding=json");

    // HELLO -> sends IDENTIFY with ONLY DIRECT_MESSAGES | MESSAGE_CONTENT.
    ws1.emitOpen();
    ws1.emitMessage({
      op: DISCORD_GATEWAY_OP.HELLO,
      d: { heartbeat_interval: 1_000 },
    });
    expect(ws1.sent.length).toBe(1);
    expect(ws1.sent[0]).toMatchObject({
      op: DISCORD_GATEWAY_OP.IDENTIFY,
      d: {
        token: VALID_TOKEN,
        intents:
          DISCORD_INTENT_DIRECT_MESSAGES | DISCORD_INTENT_MESSAGE_CONTENT,
      },
    });
    expect(DISCORD_REQUIRED_INTENTS).toBe(36864);

    // READY stores session_id & validated resume_gateway_url.
    ws1.emitMessage({
      op: DISCORD_GATEWAY_OP.DISPATCH,
      s: 42,
      t: "READY",
      d: {
        session_id: "sess_abc",
        resume_gateway_url: "wss://gateway-us-east1-b.discord.gg",
        user: { id: "123456789012345678", username: "lingerx_bot" },
      },
    });
    expect(readyEvents).toEqual([
      { resumed: false, botUserId: "123456789012345678" },
    ]);

    // First jittered heartbeat fires (0.1 + 0.5 * 0.8 = 0.5 -> 500ms).
    await vi.advanceTimersByTimeAsync(500);
    expect(ws1.sent[1]).toEqual({ op: DISCORD_GATEWAY_OP.HEARTBEAT, d: 42 });

    // ACK arrives -> healthy.
    ws1.emitMessage({ op: DISCORD_GATEWAY_OP.HEARTBEAT_ACK, d: null });

    // Second heartbeat fires at +1000ms -> NO ACK arrives!
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ws1.sent[2]).toEqual({ op: DISCORD_GATEWAY_OP.HEARTBEAT, d: 42 });

    // Third tick at +1000ms detects zombie (missing ACK), closes with 4000, and RESUMEs on resume_gateway_url!
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ws1.closedWith[0]?.code).toBe(4000);
    expect(sockets.length).toBe(2);
    const ws2 = sockets[1]!;
    expect(ws2.url).toBe(
      "wss://gateway-us-east1-b.discord.gg/?v=10&encoding=json",
    );
    expect(gatewayFetch).toHaveBeenCalledTimes(1);

    ws2.emitOpen();
    ws2.emitMessage({
      op: DISCORD_GATEWAY_OP.HELLO,
      d: { heartbeat_interval: 1_000 },
    });
    expect(ws2.sent[0]).toEqual({
      op: DISCORD_GATEWAY_OP.RESUME,
      d: {
        token: VALID_TOKEN,
        session_id: "sess_abc",
        seq: 42,
      },
    });
    ws2.emitMessage({
      op: DISCORD_GATEWAY_OP.DISPATCH,
      s: 43,
      t: "RESUMED",
      d: {},
    });
    expect(readyEvents[1]).toEqual({
      resumed: true,
      botUserId: "123456789012345678",
    });

    // AbortSignal immediately closes WS with 1000 and leaves zero residual timers.
    controller.abort();
    await runPromise;
    expect(ws2.closedWith[0]?.code).toBe(1000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects untrusted resume_gateway_url and handles RECONNECT (op 7) & INVALID_SESSION (op 9)", async () => {
    const sockets: FakeWebSocket[] = [];
    const gatewayFetch = vi.fn(async () =>
      Response.json({ url: "wss://gateway.discord.gg" }),
    );
    const client = new DiscordGatewayClient({
      bindingId: "imc_dc_2",
      botToken: VALID_TOKEN,
      baseOrigin: "https://discord.com",
      logger: silentLogger(),
      fetchImpl: gatewayFetch,
      webSocketFactory: (url) => {
        const ws = new FakeWebSocket(url);
        sockets.push(ws);
        return ws;
      },
      sleepImpl: async () => undefined,
      invalidSessionDelayMs: 0,
    });

    const controller = new AbortController();
    const runPromise = client.run(controller.signal, {
      onReady: async () => undefined,
      onDispatch: () => undefined,
      onFatalError: async () => undefined,
      onTransientError: async () => undefined,
    });

    await new Promise((r) => setTimeout(r, 10));
    const ws1 = sockets[0]!;
    ws1.emitOpen();
    ws1.emitMessage({
      op: DISCORD_GATEWAY_OP.HELLO,
      d: { heartbeat_interval: 60_000 },
    });
    // Malicious resume_gateway_url MUST be ignored.
    ws1.emitMessage({
      op: DISCORD_GATEWAY_OP.DISPATCH,
      s: 7,
      t: "READY",
      d: {
        session_id: "sess_bad_resume",
        resume_gateway_url: "wss://attacker.evil.com/steal",
        user: { id: "123456789012345678" },
      },
    });
    // RECONNECT (op 7) falls back to /gateway/bot because resume_gateway_url was rejected.
    ws1.emitMessage({ op: DISCORD_GATEWAY_OP.RECONNECT, d: null });

    await new Promise((r) => setTimeout(r, 10));
    expect(sockets.length).toBe(2);
    expect(gatewayFetch).toHaveBeenCalledTimes(2);
    const ws2 = sockets[1]!;
    expect(ws2.url).toBe("wss://gateway.discord.gg/?v=10&encoding=json");
    ws2.emitOpen();
    ws2.emitMessage({
      op: DISCORD_GATEWAY_OP.HELLO,
      d: { heartbeat_interval: 60_000 },
    });
    ws2.emitMessage({
      op: DISCORD_GATEWAY_OP.DISPATCH,
      s: 9,
      t: "READY",
      d: {
        session_id: "sess_good",
        resume_gateway_url: "wss://gateway-us-east1-c.discord.gg",
        user: { id: "123456789012345678" },
      },
    });

    // INVALID_SESSION (op 9, d=false) clears session so next connect sends fresh IDENTIFY.
    ws2.emitMessage({ op: DISCORD_GATEWAY_OP.INVALID_SESSION, d: false });
    await new Promise((r) => setTimeout(r, 10));
    expect(sockets.length).toBe(3);
    const ws3 = sockets[2]!;
    ws3.emitOpen();
    ws3.emitMessage({
      op: DISCORD_GATEWAY_OP.HELLO,
      d: { heartbeat_interval: 60_000 },
    });
    expect(ws3.sent[0]?.op).toBe(DISCORD_GATEWAY_OP.IDENTIFY);

    controller.abort();
    await runPromise;
  });

  it("stops reconnecting immediately on non-recoverable close codes 4004, 4013, and 4014", async () => {
    for (const [code, expectedErrorCode, expectedStatus] of [
      [4004, "DISCORD_UNAUTHORIZED", "auth_expired"],
      [4013, "DISCORD_INVALID_INTENTS", "error"],
      [4014, "DISCORD_DISALLOWED_INTENTS", "error"],
    ] as const) {
      const sockets: FakeWebSocket[] = [];
      const fatalReports: Array<{ errorCode: string; runtimeStatus: string }> =
        [];
      const client = new DiscordGatewayClient({
        bindingId: `imc_dc_${String(code)}`,
        botToken: VALID_TOKEN,
        baseOrigin: "https://discord.com",
        logger: silentLogger(),
        fetchImpl: async () =>
          Response.json({ url: "wss://gateway.discord.gg" }),
        webSocketFactory: (url) => {
          const ws = new FakeWebSocket(url);
          sockets.push(ws);
          return ws;
        },
        sleepImpl: async () => undefined,
      });

      const controller = new AbortController();
      const runPromise = client.run(controller.signal, {
        onReady: async () => undefined,
        onDispatch: () => undefined,
        onFatalError: async (info) => {
          fatalReports.push({
            errorCode: info.errorCode,
            runtimeStatus: info.runtimeStatus,
          });
        },
        onTransientError: async () => undefined,
      });

      await new Promise((r) => setTimeout(r, 10));
      expect(sockets.length).toBe(1);
      sockets[0]!.emitClose(code, "fatal");
      await new Promise((r) => setTimeout(r, 20));

      // Must NOT reconnect in a loop!
      expect(sockets.length).toBe(1);
      expect(fatalReports).toEqual([
        { errorCode: expectedErrorCode, runtimeStatus: expectedStatus },
      ]);

      controller.abort();
      await runPromise;
    }
  });

  it("disconnects immediately over real WebSocketServer when Air-Gapped Mode turns ON", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    const closedCodes: number[] = [];
    wss.on("connection", (sock) => {
      sock.send(
        JSON.stringify({
          op: DISCORD_GATEWAY_OP.HELLO,
          d: { heartbeat_interval: 30_000 },
        }),
      );
      sock.on("message", (raw) => {
        const text =
          typeof raw === "string"
            ? raw
            : Buffer.isBuffer(raw)
              ? raw.toString("utf8")
              : Array.isArray(raw)
                ? Buffer.concat(raw).toString("utf8")
                : Buffer.from(raw).toString("utf8");
        const parsed = JSON.parse(text) as { op?: number };
        if (parsed.op === DISCORD_GATEWAY_OP.IDENTIFY) {
          sock.send(
            JSON.stringify({
              op: DISCORD_GATEWAY_OP.DISPATCH,
              s: 1,
              t: "READY",
              d: {
                session_id: "live_sess",
                user: { id: "123456789012345678", username: "live_bot" },
              },
            }),
          );
        }
      });
      sock.on("close", (code) => {
        closedCodes.push(code);
      });
    });

    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const wsOrigin = `ws://127.0.0.1:${String(port)}`;

    try {
      const adapter = new DiscordBotAdapter({
        bindingId: "imc_dc_live_airgap",
        botToken: VALID_TOKEN,
        baseOriginOverride: "http://127.0.0.1:9999",
        allowedGatewayOriginOverride: wsOrigin,
        logger: silentLogger(),
        fetchImpl: async () => Response.json({ url: wsOrigin }),
      });

      let connectedResolve!: () => void;
      const connectedPromise = new Promise<void>((r) => {
        connectedResolve = r;
      });
      const controller = new AbortController();
      const startPromise = adapter.start({
        signal: controller.signal,
        onInbound: async () => true,
        onStatus: async (update) => {
          if (update.runtimeStatus === "connected") connectedResolve();
        },
      });

      await connectedPromise;

      // Toggle Air-Gapped Mode ON -> immediately severs live Gateway WS with code 1000!
      setNodeAirgapEnabled(true, "test", false);
      await startPromise;
      await new Promise((r) => setTimeout(r, 30));

      expect(closedCodes).toContain(1000);
      const sendBlocked = await adapter.sendText({
        text: "should not leave device",
        roomSeq: 1,
      });
      expect(sendBlocked).toMatchObject({
        ok: false,
        errorCode: "AIRGAP_BLOCKED",
      });
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("computes bounded exponential backoff with jitter", () => {
    expect(computeDiscordBackoffMs(1, () => 0)).toBe(1_500);
    expect(computeDiscordBackoffMs(1, () => 0.5)).toBe(2_000);
    expect(computeDiscordBackoffMs(1, () => 1)).toBe(2_500);
    expect(computeDiscordBackoffMs(10, () => 0.5)).toBe(60_000);
  });
});
