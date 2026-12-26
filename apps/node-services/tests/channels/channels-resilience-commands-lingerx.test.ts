import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isRateLimitRuntimeErrorCode,
  type ChannelProvider,
  type InboundChannelMessage,
} from "../../src/channels/adapter.js";
import { parseRunCommand } from "../../src/channels/inbound-commands-lingerx.js";
import {
  handleInboundChannelMessage,
  type InboundDeliveryContext,
  type InboundDeliveryRunner,
} from "../../src/channels/inbound-delivery.js";
import { deliverChannelEvent } from "../../src/channels/outbound-delivery.js";
import { isPermanentSendRejection } from "../../src/channels/outbound-delivery-helpers.js";
import { splitDingTalkPlainText } from "../../src/channels/providers/dingtalk/markdown.js";
import { splitFeishuPlainText } from "../../src/channels/providers/feishu/markdown.js";
import {
  FeishuWsClient,
  type FeishuWebSocketLike,
} from "../../src/channels/providers/feishu/ws-client.js";
import { splitCommonMarkMarkdown } from "../../src/channels/providers/markdown.js";
import { MatrixAdapter } from "../../src/channels/providers/matrix/adapter.js";
import { MattermostAdapter } from "../../src/channels/providers/mattermost/adapter.js";
import { createDefaultChannelProviderRegistry } from "../../src/channels/providers/registry.js";
import { splitSlackPlainText } from "../../src/channels/providers/slack/markdown.js";
import {
  SlackSocketClient,
  type SlackWebSocketLike,
} from "../../src/channels/providers/slack/socket-client.js";
import { TelegramBotAdapter } from "../../src/channels/providers/telegram/adapter.js";
import { WeChatClawBotAdapter } from "../../src/channels/providers/wechat-ilink.js";
import { uploadWeChatMediaToCdn } from "../../src/channels/providers/wechat-ilink-media.js";
import type {
  ChannelsTeamHubClient,
  ChannelRunSummary,
  InternalIMChannelOutboundEvent,
} from "../../src/channels/teamhub-client.js";

const TEST_TELEGRAM_TOKEN = "123456789:AAH_test_secret_token_ABCDEFGHIJKLMN";
const TEST_SLACK_APP_TOKEN =
  "xapp-1-A0123456789-0123456789012-abcdef0123456789";
const NOW_MS = Date.parse("2026-12-26T05:00:00Z");

function silentLogger() {
  return createJsonLogger({ service: "test", write: () => {} });
}

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasUnclosedFence(text: string): boolean {
  const openRe = /^ {0,3}(?:(`{3,})([^`\n]*)|(~{3,})([^\n]*))$/u;
  const closeBacktickRe = /^ {0,3}(`{3,})[ \t]*$/u;
  const closeTildeRe = /^ {0,3}(~{3,})[ \t]*$/u;
  let open: { readonly char: string; readonly size: number } | undefined;
  for (const rawLine of text.replace(/\r\n?/gu, "\n").split("\n")) {
    if (!open) {
      const m = openRe.exec(rawLine);
      const ticks = m?.[1] ?? m?.[3];
      if (ticks) open = { char: ticks[0]!, size: ticks.length };
      continue;
    }
    const closeMatch =
      open.char === "`"
        ? closeBacktickRe.exec(rawLine)?.[1]
        : closeTildeRe.exec(rawLine)?.[1];
    if (closeMatch && closeMatch.length >= open.size) {
      open = undefined;
    }
  }
  return open !== undefined;
}

function createCommandHarness(provider: ChannelProvider = "telegram") {
  const runner: InboundDeliveryRunner = {
    bindingId: "binding-1",
    ownerExternalId: "owner-1",
    roomId: "room-1",
    outboundRoomEpoch: 1,
    botUsername: "my_linger_bot",
    botId: "B123",
    anotherMeActorId: "agent-1",
    humanActorId: "human-1",
    outboundSeq: 10,
    pendingCard: undefined,
    controller: new AbortController(),
    handledCardExternalIds: new Set(),
    inboundIntents: new Map(),
    persistedInboundIntentIds: new Set(),
    initialOutboundSynced: true,
    adapter: {
      provider,
      capabilities: { maxTextChars: 2000, supportsTyping: false },
      start: async () => {},
      sendText: async () => ({ ok: true }),
    },
  };
  const runCommand = vi
    .fn<NonNullable<ChannelsTeamHubClient["runCommand"]>>()
    .mockResolvedValue({ ok: true, value: { runs: [] } });
  const reportStatus = vi
    .fn<ChannelsTeamHubClient["reportStatus"]>()
    .mockResolvedValue(true);
  const ingestInbound = vi
    .fn<ChannelsTeamHubClient["ingestInbound"]>()
    .mockResolvedValue({
      ok: true,
      value: { accepted: true, kind: "message" },
    });
  const sendNotice = vi
    .fn<InboundDeliveryContext["sendNotice"]>()
    .mockResolvedValue(undefined);
  const ctx: InboundDeliveryContext = {
    teamHub: {
      runCommand,
      reportStatus,
      ingestInbound,
      listEnabledBindings: async () => [],
      listOutbound: async () => undefined,
    },
    logger: silentLogger(),
    drainOutbound: vi.fn(),
    resetRunnerForRoomSwitch: vi.fn(),
    rememberHandledCard: vi.fn(),
    sendNotice,
    setTypingBestEffort: vi.fn(),
    tryHandlePendingCardReply: vi.fn(),
  };
  const deliver = (text: string, extra?: Partial<InboundChannelMessage>) =>
    handleInboundChannelMessage(
      runner,
      {
        externalId: "ev-1",
        senderExternalId: "owner-1",
        receivedAtMs: NOW_MS,
        text,
        ...extra,
      },
      ctx,
    );
  return {
    runner,
    ctx,
    runCommand,
    reportStatus,
    ingestInbound,
    sendNotice,
    deliver,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Dimension A: long-polling & persistent connection transient resilience", () => {
  it("A1: Telegram poll errors (HTTP 502 + TimeoutError) back off with jitter and reset after recovery", async () => {
    const controller = new AbortController();
    const sleeps: number[] = [];
    let attempt = 0;
    const fetchImpl: typeof fetch = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response("<html>502 Bad Gateway</html>", { status: 502 });
      }
      if (attempt === 2) {
        const timeoutErr = new DOMException(
          "The operation was aborted due to timeout",
          "TimeoutError",
        );
        throw timeoutErr;
      }
      if (attempt === 3) {
        return Response.json({ ok: true, result: [] });
      }
      if (attempt === 4) {
        return new Response("<html>502 Bad Gateway</html>", { status: 502 });
      }
      controller.abort();
      return Response.json({ ok: true, result: [] });
    });

    const adapter = new TelegramBotAdapter({
      bindingId: "tg-resilience",
      botToken: TEST_TELEGRAM_TOKEN,
      remoteUserId: "777",
      logger: silentLogger(),
      fetchImpl,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      randomImpl: () => 0.1,
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async () => true,
    });

    expect(sleeps).toHaveLength(3);
    // Jittered (random=0.1 -> factor 0.8) instead of rigid 2000/4000:
    expect(sleeps[0]).toBeLessThan(2_000);
    expect(sleeps[0]).toBeGreaterThanOrEqual(1_500);
    expect(sleeps[1]).toBeGreaterThan(sleeps[0]!);
    expect(sleeps[1]).toBeLessThan(4_000);
    // Reset to first-step jittered backoff immediately after healthy attempt 3:
    expect(sleeps[2]).toBe(sleeps[0]);
  });

  it("A2: SlackSocketClient resets reconnect backoff after an established connection drops or receives disconnect", async () => {
    const controller = new AbortController();
    const delays: number[] = [];
    let socketIndex = 0;
    const client = new SlackSocketClient({
      bindingId: "slack-backoff",
      appToken: TEST_SLACK_APP_TOKEN,
      logger: silentLogger(),
      randomImpl: () => 0.5,
      fetchImpl: async () =>
        Response.json({
          ok: true,
          url: "wss://wss-primary.slack.com/socket",
        }),
      sleepImpl: async (ms) => {
        delays.push(ms);
        if (delays.length >= 4) controller.abort();
      },
      webSocketFactory: () => {
        socketIndex += 1;
        const current = socketIndex;
        const socket: SlackWebSocketLike = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: vi.fn(),
          close: vi.fn(),
        };
        queueMicrotask(() => {
          if (current <= 2) {
            // Pre-open failure: escalates backoff (failures 1 -> 2).
            socket.onclose?.({ code: 1006, reason: "network drop" });
          } else if (current === 3) {
            // Established connection receives routine Slack refresh disconnect.
            socket.onopen?.({});
            socket.onmessage?.({
              data: JSON.stringify({
                type: "disconnect",
                reason: "refresh_requested",
              }),
            });
          } else {
            // Established connection later closes normally.
            socket.onopen?.({});
            socket.onclose?.({ code: 1001, reason: "going away" });
          }
        });
        return socket;
      },
      onEnvelope: () => undefined,
      onFatalError: async () => undefined,
    });

    await client.start(controller.signal);
    expect(delays).toHaveLength(4);
    expect(delays[1]).toBeGreaterThan(delays[0]!);
    // After established socket disconnects, backoff resets below the escalated delay.
    expect(delays[2]).toBeLessThan(delays[0]!);
    expect(delays[3]).toBeLessThan(delays[0]!);
  });

  it("A3: FeishuWsClient applies jittered backoff, resets failures after established open, and times out stalled handshakes", async () => {
    const controller = new AbortController();
    const delays: number[] = [];
    let socketIndex = 0;
    const client = new FeishuWsClient({
      bindingId: "feishu-backoff",
      region: "feishu",
      appId: "cli_mock",
      appSecret: "secret",
      logger: silentLogger(),
      fetchImpl: async () =>
        Response.json({ URL: "wss://msg-frontier.feishu.cn/ws" }),
      randomImpl: () => 0.1,
      connectTimeoutMs: 25,
      sleepImpl: async (ms) => {
        delays.push(ms);
        if (delays.length >= 3) controller.abort();
      },
      webSocketFactory: () => {
        socketIndex += 1;
        const current = socketIndex;
        const socket: FeishuWebSocketLike = {
          readyState: 0,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: vi.fn(),
          close: vi.fn(),
        };
        if (current === 1) {
          // Stalled handshake: neither onopen nor onclose fires -> connectTimeoutMs must trigger!
        } else if (current === 2) {
          queueMicrotask(() => {
            socket.onerror?.({ reason: "handshake failure" });
          });
        } else {
          queueMicrotask(() => {
            socket.onopen?.({});
            socket.onerror?.({ reason: "later transport drop" });
          });
        }
        return socket;
      },
      onData: () => undefined,
      onFatalError: () => undefined,
    });

    await client.start(controller.signal);
    expect(delays).toHaveLength(3);
    // Jittered base (1000 * 0.8 = 800) -> escalated (2000 * 0.8 = 1600) -> reset after open (800).
    expect(delays[0]).toBeLessThan(1_000);
    expect(delays[1]).toBeGreaterThan(delays[0]!);
    expect(delays[2]).toBe(delays[0]);
  });

  it("A4a: MattermostAdapter stays connected after WebSocket open, receives DMs, and reconnects with jittered backoff on drop", async () => {
    const controller = new AbortController();
    const publicLookup = async () => [
      { address: "8.8.8.8", family: 4 as const },
    ];
    const delays: number[] = [];
    const receivedTexts: string[] = [];
    const sockets: Array<{
      readonly close: ReturnType<typeof vi.fn>;
      readonly emit: (type: string, event?: { data?: unknown }) => void;
    }> = [];

    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/users/me")) return Response.json({ id: "bot-1" });
      if (url.includes("/channels/direct")) {
        return Response.json({ id: "dm-1", type: "D" });
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const adapter = new MattermostAdapter({
      bindingId: "mm-live",
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-token",
      botId: "bot-1",
      remoteUserId: "owner-1",
      initialState: { channel_id: "dm-1" },
      logger: silentLogger(),
      fetchImpl,
      lookupImpl: publicLookup,
      sleepImpl: async (ms: number) => {
        delays.push(ms);
      },
      randomImpl: () => 0.1,
      webSocketFactory: () => {
        const listeners = new Map<
          string,
          (event: { data?: unknown }) => void
        >();
        const close = vi.fn();
        const socket = {
          send: vi.fn(),
          close,
          addEventListener: (
            type: string,
            listener: (event: { data?: unknown }) => void,
          ) => {
            listeners.set(type, listener);
          },
          removeEventListener: (type: string) => {
            listeners.delete(type);
          },
        };
        sockets.push({
          close,
          emit: (type, event = {}) => listeners.get(type)?.(event),
        });
        return socket;
      },
    });

    const run = adapter.start({
      signal: controller.signal,
      onInbound: async (msg) => {
        receivedTexts.push(msg.text);
        return true;
      },
      onStatus: async () => true,
    });

    while (sockets.length < 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    sockets[0]!.emit("open");
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Must STILL be open — not self-closed right after open!
    expect(sockets[0]!.close).not.toHaveBeenCalled();

    sockets[0]!.emit("message", {
      data: JSON.stringify({
        event: "posted",
        seq: 1,
        data: {
          channel_type: "D",
          post: JSON.stringify({
            id: "post-live-1",
            user_id: "owner-1",
            channel_id: "dm-1",
            message: "hello from mobile",
          }),
        },
      }),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(receivedTexts).toEqual(["hello from mobile"]);

    // Drop the socket -> adapter must reconnect instead of exiting dead.
    sockets[0]!.emit("close");
    while (sockets.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(delays.length).toBeGreaterThanOrEqual(1);
    expect(delays[0]).toBeLessThan(2_000);

    sockets[1]!.emit("open");
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    await run;
    expect(sockets[1]!.close).toHaveBeenCalledTimes(1);
  });

  it("A4b: MatrixAdapter recovers from transient 502 sync failures with jittered backoff without exiting or dropping messages", async () => {
    const controller = new AbortController();
    const publicLookup = async () => [
      { address: "8.8.8.8", family: 4 as const },
    ];
    const delays: number[] = [];
    const received: string[] = [];
    let syncCalls = 0;

    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/account/whoami")) {
        return Response.json({ user_id: "@bot:example.test" });
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        syncCalls += 1;
        if (syncCalls === 1) {
          return new Response("Bad Gateway", { status: 502 });
        }
        if (syncCalls === 2) {
          return Response.json({
            next_batch: "batch-2",
            account_data: {
              events: [
                {
                  type: "m.direct",
                  content: { "@owner:example.test": ["!room:example.test"] },
                },
              ],
            },
            rooms: {
              join: {
                "!room:example.test": {
                  timeline: {
                    events: [
                      {
                        type: "m.room.message",
                        event_id: "$ev-recovered",
                        sender: "@owner:example.test",
                        origin_server_ts: NOW_MS,
                        content: { msgtype: "m.text", body: "after 502" },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        controller.abort();
        return Response.json({ next_batch: "batch-3" });
      }
      throw new Error(`unexpected URL ${url}`);
    });

    const adapter = new MatrixAdapter({
      bindingId: "mx-resilience",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      remoteUserId: "@owner:example.test",
      initialState: { room_id: "!room:example.test", sync_since: "batch-1" },
      logger: silentLogger(),
      fetchImpl,
      lookupImpl: publicLookup,
      sleepImpl: async (ms: number) => {
        delays.push(ms);
      },
      randomImpl: () => 0.1,
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async (msg) => {
        received.push(msg.text);
        return true;
      },
      onStatus: async () => true,
    });

    expect(syncCalls).toBeGreaterThanOrEqual(2);
    expect(delays).toHaveLength(1);
    expect(delays[0]).toBeLessThan(2_000);
    expect(received).toEqual(["after 502"]);
  });

  it("A5: WeChat respects AbortSignal on outbound send and treats CDN 429/408 as retryable", async () => {
    const abort = new AbortController();
    abort.abort();
    const fetchSpy = vi.fn<typeof fetch>();
    const adapter = new WeChatClawBotAdapter({
      bindingId: "wx-abort",
      botToken: "tok",
      remoteUserId: "u1@im.wechat",
      logger: silentLogger(),
      fetchImpl: fetchSpy,
    });

    const sendRes = await adapter.sendText({
      text: "should abort",
      roomSeq: 1,
      signal: abort.signal,
    });
    expect(sendRes).toMatchObject({
      ok: false,
      retryable: false,
      errorCode: "CHANNEL_ABORTED",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const cdn429 = await uploadWeChatMediaToCdn({
      bindingId: "wx-429",
      baseUrl: "https://ilinkai.weixin.qq.com",
      allowedOrigin: "https://ilinkai.weixin.qq.com",
      botToken: "tok",
      remoteUserId: "u1@im.wechat",
      media: {
        filename: "pic.png",
        mediaType: "image/png",
        bytes: new Uint8Array([1, 2, 3]),
        roomSeq: 1,
      },
      logger: silentLogger(),
      fetchImpl: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("getuploadurl")) {
          return Response.json({ ret: 0, upload_param: "p1" });
        }
        return new Response("Too Many Requests", { status: 429 });
      },
    });
    expect(cdn429).toMatchObject({
      ok: false,
      retryable: true,
      errorCode: "WECHAT_CDN_UPLOAD_FAILED",
    });

    // Long-poll transient failures use jittered exponential backoff and reset on recovery.
    const pollController = new AbortController();
    const pollSleeps: number[] = [];
    let pollStep = 0;
    const pollAdapter = new WeChatClawBotAdapter({
      bindingId: "wx-poll-jitter",
      botToken: "tok",
      remoteUserId: "u1@im.wechat",
      logger: silentLogger(),
      sleepImpl: async (ms) => {
        pollSleeps.push(ms);
      },
      randomImpl: () => 0.1,
      fetchImpl: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.includes("notifystart") || url.includes("notifystop")) {
          return Response.json({ ret: 0 });
        }
        pollStep += 1;
        if (pollStep === 1 || pollStep === 2) {
          return new Response("Bad Gateway", { status: 502 });
        }
        if (pollStep === 3) {
          return Response.json({ ret: 0, msgs: [] });
        }
        if (pollStep === 4) {
          return new Response("Service Unavailable", { status: 503 });
        }
        pollController.abort();
        return Response.json({ ret: 0, msgs: [] });
      },
    });
    await pollAdapter.start({
      signal: pollController.signal,
      onInbound: async () => true,
      onStatus: async () => true,
    });
    expect(pollSleeps).toHaveLength(3);
    expect(pollSleeps[0]).toBeLessThan(2_000);
    expect(pollSleeps[1]).toBeGreaterThan(pollSleeps[0]!);
    expect(pollSleeps[2]).toBe(pollSleeps[0]);
  });
});

describe("Dimension B: unified slash commands (/help, fullwidth IME, friendly status/stop)", () => {
  it.each(
    createDefaultChannelProviderRegistry()
      .list()
      .map((plugin) => plugin.provider),
  )(
    "B1: handles /help locally across all 8 server providers (%s) without calling LLM or runCommand",
    async (provider) => {
      const { deliver, sendNotice, runCommand, ingestInbound, reportStatus } =
        createCommandHarness(provider);
      expect(await deliver("/help")).toBe(true);
      expect(runCommand).not.toHaveBeenCalled();
      expect(ingestInbound).not.toHaveBeenCalled();
      expect(reportStatus).toHaveBeenCalledOnce();
      expect(sendNotice).toHaveBeenCalledOnce();
      const notice = sendNotice.mock.calls[0]![0];
      expect(notice).toContain("/status");
      expect(notice).toContain("/stop");
      expect(notice).toContain("/help");
      expect(notice).toContain("\u{1F44D}");
      expect(notice).toContain("\u{1F44E}");
    },
  );

  it("B2: recognizes fullwidth slash, fullwidth mention, ideographic spaces, and Telegram /help@BotName", () => {
    const { runner } = createCommandHarness("telegram");
    const msg = (text: string): InboundChannelMessage => ({
      externalId: "e1",
      senderExternalId: "owner-1",
      receivedAtMs: NOW_MS,
      text,
    });
    expect(parseRunCommand(msg("\uFF0Fstatus"), runner)).toBe("status");
    expect(parseRunCommand(msg("\uFF0FSTOP"), runner)).toBe("stop");
    expect(parseRunCommand(msg("\uFF0Fhelp"), runner)).toBe("help");
    expect(parseRunCommand(msg("\uFF20Linger\u3000\uFF0Fstop"), runner)).toBe(
      "stop",
    );
    expect(parseRunCommand(msg("/help@My_Linger_bot"), runner)).toBe("help");
    expect(parseRunCommand(msg("\uFF0Fstatus@my_linger_bot"), runner)).toBe(
      "status",
    );
    // Preserves strict boundary: non-Telegram @bot suffix still rejected.
    const slack = createCommandHarness("slack").runner;
    expect(parseRunCommand(msg("/help@my_linger_bot"), slack)).toBeUndefined();
    // Preserves strict boundary: trailing prose is never swallowed as command.
    expect(
      parseRunCommand(msg("\uFF0Fhelp me please"), runner),
    ).toBeUndefined();
  });

  it("B3: formats jargon-free /status with pending approval prompt, hides internal TeamHub name on error, and summarizes multi-run /stop honestly", async () => {
    vi.useFakeTimers({ now: NOW_MS });
    const { runner, deliver, runCommand, sendNotice } =
      createCommandHarness("telegram");

    const activeRun: ChannelRunSummary = {
      agent_name: "Linger",
      phase: "running",
      created_at: "2026-12-26T04:58:45Z",
      event_ordinal: 14,
      total_tokens: 900,
    };
    runner.pendingCard = {
      kind: "approval",
      decisionId: "dec-1",
      version: 1,
      title: "Send weekly email draft",
      decisionKind: "connector_write",
    };

    runCommand.mockResolvedValueOnce({
      ok: true,
      value: { runs: [activeRun] },
    });
    await deliver("/status", { externalId: "cmd-status-1" });
    const statusText = sendNotice.mock.calls[0]![0];
    expect(statusText).toContain("Linger");
    expect(statusText).toContain("1m 15s");
    expect(statusText).not.toContain("event 14");
    expect(statusText).toContain("Send weekly email draft");
    expect(statusText).toContain("\u{1F44D}");

    // Transport failure on /status must never expose internal "TeamHub" name.
    runCommand.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    await deliver("/status", { externalId: "cmd-status-err" });
    const errText = sendNotice.mock.calls[1]![0];
    expect(errText.toLowerCase()).not.toContain("teamhub");

    // Multi-run /stop summarizes all runs honestly instead of dropping runs[1..N].
    runCommand.mockResolvedValueOnce({
      ok: true,
      value: {
        runs: [
          {
            ...activeRun,
            agent_name: "Research",
            stop_status: "cancel_requested",
          },
          {
            ...activeRun,
            agent_name: "Writer",
            stop_status: "already_terminal",
          },
        ],
      },
    });
    await deliver("/stop", { externalId: "cmd-stop-multi" });
    const multiStopText = sendNotice.mock.calls[2]![0];
    expect(multiStopText).toContain("Research");
    expect(multiStopText).toContain("Writer");
    expect(multiStopText).toContain("already finished");

    // Idle /status with an active pending question still reminds the user.
    runner.pendingCard = {
      kind: "question",
      decisionId: "dec-q1",
      version: 1,
      title: "Choose deployment target",
      currentIndex: 0,
      answers: {},
      questions: [
        {
          id: "q1",
          prompt: "Target?",
          input: "radio",
          options: [{ id: "o1", label: "Staging" }],
        },
      ],
    };
    runCommand.mockResolvedValueOnce({ ok: true, value: { runs: [] } });
    await deliver("/status", {
      externalId: "cmd-status-q",
      providerTimestampMs: Number.NaN,
    });
    const idleQuestionStatus = sendNotice.mock.calls[3]![0];
    expect(idleQuestionStatus).toContain("No tasks are running right now.");
    expect(idleQuestionStatus).toContain("Choose deployment target");

    // Stranger /help must be silently dropped without persisting or replying.
    const strangerHarness = createCommandHarness("wechat");
    expect(
      await strangerHarness.deliver("/help", { senderExternalId: "stranger" }),
    ).toBe(false);
    expect(strangerHarness.sendNotice).not.toHaveBeenCalled();
    expect(strangerHarness.reportStatus).not.toHaveBeenCalled();
  });
});

describe("Dimension C: outbound chunking safety & failure degradation", () => {
  it("C1: splitCommonMarkMarkdown keeps closing fences on their own line and never splits UTF-16 surrogate pairs", () => {
    const code = `\`\`\`ts\n${"const value = 1234567890;\n".repeat(4)}\`\`\``;
    const codeChunks = splitCommonMarkMarkdown(code, 36);
    expect(codeChunks.length).toBeGreaterThan(1);
    for (const chunk of codeChunks) {
      expect(chunk.length).toBeLessThanOrEqual(36);
      expect(hasUnclosedFence(chunk)).toBe(false);
    }

    const emojiText = "\u{1F389}".repeat(25);
    const emojiChunks = splitCommonMarkMarkdown(emojiText, 11);
    expect(emojiChunks.join("")).toBe(emojiText);
    for (const chunk of emojiChunks) {
      expect(chunk.length).toBeLessThanOrEqual(11);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }

    // CommonMark §4.5: inline ```code``` on a line must NOT open a fenced block.
    const inlineBackticks = "```inline``` " + "word ".repeat(15) + "end";
    const inlineChunks = splitCommonMarkMarkdown(inlineBackticks, 28);
    expect(inlineChunks.join("")).toBe(inlineBackticks);
    for (const chunk of inlineChunks) {
      expect(chunk.length).toBeLessThanOrEqual(28);
    }
  });

  it("C2: Slack/DingTalk never drop code blocks when wrapperLength === limit; Feishu preserves surrogate/URL prefix; DingTalk handles inline backticks; WeChat splits fenced code cleanly", () => {
    // Exact boundary: openingLine "```typescript" (13) + "\n" + "\n" + "```" (3) = 18 === limit!
    const boundaryFence = "```typescript\nconst answer = 42;\n```";
    const slackChunks = splitSlackPlainText(boundaryFence, 18);
    expect(slackChunks.join("\n")).toContain("const answer = 42;");
    for (const chunk of slackChunks) {
      expect(chunk.length).toBeLessThanOrEqual(18);
      expect(hasUnclosedFence(chunk)).toBe(false);
    }

    const dingTalkBoundary = splitDingTalkPlainText(boundaryFence, 18);
    expect(dingTalkBoundary.join("\n")).toContain("const answer = 42;");
    for (const chunk of dingTalkBoundary) {
      expect(chunk.length).toBeLessThanOrEqual(18);
      expect(hasUnclosedFence(chunk)).toBe(false);
    }

    // DingTalk prose containing inline ``` before a real fenced code block.
    const inlineBackticksBeforeFence =
      "Use ``` for snippets:\n\n```js\nconsole.log('ok');\n```";
    const dingTalkInline = splitDingTalkPlainText(
      inlineBackticksBeforeFence,
      28,
    );
    expect(dingTalkInline.join("\n")).toContain("console.log('ok');");
    for (const chunk of dingTalkInline) {
      expect(chunk.length).toBeLessThanOrEqual(28);
      expect(hasUnclosedFence(chunk)).toBe(false);
    }

    // Feishu long emoji prefix before a code block must not split surrogate pairs.
    const feishuEmojiPrefix = `${"\u{1F680}".repeat(12)}\n\n\`\`\`\nhello\n\`\`\``;
    const feishuChunks = splitFeishuPlainText(feishuEmojiPrefix, 15);
    for (const chunk of feishuChunks) {
      expect(chunk.length).toBeLessThanOrEqual(15);
      expect(hasLoneSurrogate(chunk)).toBe(false);
      expect(hasUnclosedFence(chunk)).toBe(false);
    }

    // WeChat adapter exposes fence-safe splitText so long Markdown code blocks stay closed.
    const wechat = new WeChatClawBotAdapter({
      bindingId: "wx-md",
      botToken: "tok",
      logger: silentLogger(),
    });
    expect(typeof wechat.splitText).toBe("function");
    const longWeChatCode = `Intro\n\n\`\`\`ts\n${"const line = 1234567890;\n".repeat(200)}\`\`\``;
    const wechatChunks = wechat.splitText(longWeChatCode);
    expect(wechatChunks.length).toBeGreaterThan(1);
    for (const chunk of wechatChunks) {
      expect(chunk.length).toBeLessThanOrEqual(3800);
      expect(hasUnclosedFence(chunk)).toBe(false);
      expect(hasLoneSurrogate(chunk)).toBe(false);
    }
  });

  it("C3: classifies Feishu/DingTalk rate limits and skips permanent WeChat/Matrix/Mattermost 4xx rejections without deadlocking outbound queue", async () => {
    expect(isRateLimitRuntimeErrorCode("FEISHU_RATE_LIMITED")).toBe(true);
    expect(isRateLimitRuntimeErrorCode("DINGTALK_RATE_LIMITED")).toBe(true);
    expect(
      isPermanentSendRejection({
        ok: false,
        retryable: false,
        errorCode: "WECHAT_SEND_REJECTED",
      }),
    ).toBe(true);

    // Verify a permanent Matrix HTTP 400 advances the watermark instead of deadlocking forever.
    const publicLookup = async () => [
      { address: "8.8.8.8", family: 4 as const },
    ];
    const matrix = new MatrixAdapter({
      bindingId: "mx-perm",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      remoteUserId: "@owner:example.test",
      initialState: { room_id: "!room:example.test" },
      logger: silentLogger(),
      lookupImpl: publicLookup,
      fetchImpl: async () =>
        new Response(JSON.stringify({ errcode: "M_BAD_JSON", error: "bad" }), {
          status: 400,
        }),
    });
    const sendOutcome = await matrix.sendText({ text: "bad", roomSeq: 1 });
    expect(sendOutcome.ok).toBe(false);
    if (!sendOutcome.ok) {
      expect(isPermanentSendRejection(sendOutcome)).toBe(true);
    }

    const reportStatus = vi
      .fn<ChannelsTeamHubClient["reportStatus"]>()
      .mockResolvedValue(true);
    const runner = {
      bindingId: "mx-perm",
      adapter: matrix,
      roomId: "room-1",
      outboundRoomEpoch: 1,
      anotherMeActorId: "agent-1",
      humanActorId: "human-1",
      outboundSeq: 0,
      pendingCard: undefined,
      initialOutboundSynced: true,
    };
    const event: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "m-1",
      author_actor_id: "agent-1",
      message_kind: "conversation",
      raw_message: "bad payload",
    };
    const delivered = await deliverChannelEvent(
      runner,
      event,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          reportStatus,
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        setTypingBestEffort: () => undefined,
      },
      "room-1",
    );
    expect(delivered).toBe(true);
    expect(runner.outboundSeq).toBe(1);

    // Mattermost HTTP 400 is also classified as a permanent rejection.
    const mattermost = new MattermostAdapter({
      bindingId: "mm-perm",
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-token",
      remoteUserId: "owner-1",
      initialState: { channel_id: "dm-1" },
      logger: silentLogger(),
      lookupImpl: publicLookup,
      fetchImpl: async () =>
        new Response(JSON.stringify({ message: "message too invalid" }), {
          status: 400,
        }),
    });
    const mmOutcome = await mattermost.sendText({ text: "bad", roomSeq: 1 });
    expect(mmOutcome.ok).toBe(false);
    if (!mmOutcome.ok) {
      expect(isPermanentSendRejection(mmOutcome)).toBe(true);
    }

    // Trailing media failure preserves already-sent body text and degrades cleanly on permanent upload rejection.
    const sentTexts: string[] = [];
    let mediaAttempts = 0;
    const mediaRunner = {
      bindingId: "media-degrade",
      adapter: {
        provider: "telegram" as const,
        capabilities: {
          maxTextChars: 4096,
          supportsTyping: false,
          commitWatermarkAfterDelivery: true,
        },
        start: async () => undefined,
        sendText: async (msg: { readonly text: string }) => {
          sentTexts.push(msg.text);
          return { ok: true as const };
        },
        sendMedia: async () => {
          mediaAttempts += 1;
          if (mediaAttempts <= 2) {
            return {
              ok: false as const,
              retryable: true,
              errorCode: "TELEGRAM_NETWORK_ERROR",
            };
          }
          return {
            ok: false as const,
            retryable: false,
            permanentRejection: true,
            confirmedNotSent: true,
            errorCode: "TELEGRAM_SEND_REJECTED",
          };
        },
      },
      roomId: "room-media",
      outboundRoomEpoch: 1,
      anotherMeActorId: "agent-1",
      humanActorId: "human-1",
      outboundSeq: 0,
      pendingCard: undefined,
      initialOutboundSynced: true,
    };
    const mediaEvent: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "m-media",
      author_actor_id: "agent-1",
      message_kind: "conversation",
      raw_message: "Here is your report summary.",
      documents: [
        {
          document_id: "doc-1",
          filename: "report.pdf",
          media_type: "application/pdf",
        },
      ],
    };
    const mediaCtx = {
      teamHub: {
        listEnabledBindings: async () => [],
        reportStatus: vi.fn().mockResolvedValue(true),
        ingestInbound: async () => ({
          ok: true as const,
          value: { accepted: true, kind: "message" as const },
        }),
        listOutbound: async () => undefined,
        downloadDocument: async () => ({
          bytes: new Uint8Array([1, 2, 3]),
          filename: "report.pdf",
          mediaType: "application/pdf",
        }),
      },
      logger: silentLogger(),
      setTypingBestEffort: () => undefined,
    };

    // First attempt: body text is delivered once, transient 5xx media upload pauses without losing text.
    const firstAttempt = await deliverChannelEvent(
      mediaRunner,
      mediaEvent,
      mediaCtx,
      "room-media",
    );
    expect(firstAttempt).toBe(false);
    expect(sentTexts).toEqual(["Here is your report summary."]);
    expect(mediaRunner.outboundSeq).toBe(0);

    // Retry: body text is NOT duplicated; permanent media rejection falls back to a friendly link notice and advances watermark!
    const secondAttempt = await deliverChannelEvent(
      mediaRunner,
      mediaEvent,
      mediaCtx,
      "room-media",
    );
    expect(secondAttempt).toBe(true);
    expect(mediaRunner.outboundSeq).toBe(1);
    expect(sentTexts).toEqual([
      "Here is your report summary.",
      "Open Linger to view document: report.pdf",
    ]);
  });
});
