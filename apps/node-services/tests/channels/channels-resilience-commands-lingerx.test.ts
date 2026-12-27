import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isRateLimitRuntimeErrorCode,
  type AdapterStatusUpdate,
  type ChannelProvider,
  type InboundChannelMessage,
} from "../../src/channels/adapter.js";
import { runConditionalAdapterStatusClear } from "../../src/channels/adapter-runtime-clear.js";
import {
  computeJitteredBackoffMs,
  graphemeSafeSliceLength,
  splitFenceSafeMarkdown,
} from "../../src/channels/channel-resilience-lingerx.js";
import {
  formatChannelRunReceipt,
  parseRunCommand,
} from "../../src/channels/inbound-commands-lingerx.js";
import {
  handleInboundChannelMessage,
  type InboundDeliveryContext,
  type InboundDeliveryRunner,
} from "../../src/channels/inbound-delivery.js";
import { deliverChannelEvent } from "../../src/channels/outbound-delivery.js";
import {
  isConfirmedNotSentOutcome,
  isPermanentSendRejection,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery-helpers.js";
import { DingTalkAdapter } from "../../src/channels/providers/dingtalk/adapter.js";
import type { DingTalkWebSocketLike } from "../../src/channels/providers/dingtalk/stream-client.js";
import { splitDingTalkPlainText } from "../../src/channels/providers/dingtalk/markdown.js";
import { sendDingTalkOutboundMedia } from "../../src/channels/providers/dingtalk/rest.js";
import { splitFeishuPlainText } from "../../src/channels/providers/feishu/markdown.js";
import {
  FeishuApiError,
  FeishuTransientError,
  mapFeishuSendError,
} from "../../src/channels/providers/feishu/rest.js";
import {
  FeishuPermanentError,
  FeishuWsClient,
  fetchFeishuWsEndpoint,
  type FeishuWebSocketLike,
} from "../../src/channels/providers/feishu/ws-client.js";
import { splitCommonMarkMarkdown } from "../../src/channels/providers/markdown.js";
import { MatrixAdapter } from "../../src/channels/providers/matrix/adapter.js";
import { MattermostAdapter } from "../../src/channels/providers/mattermost/adapter.js";
import { createDefaultChannelProviderRegistry } from "../../src/channels/providers/registry.js";
import { SlackAdapter } from "../../src/channels/providers/slack/adapter.js";
import { splitSlackPlainText } from "../../src/channels/providers/slack/markdown.js";
import { sendSlackOutboundMedia } from "../../src/channels/providers/slack/rest.js";
import {
  SlackSocketClient,
  type SlackWebSocketLike,
} from "../../src/channels/providers/slack/socket-client.js";
import { TelegramBotAdapter } from "../../src/channels/providers/telegram/adapter.js";
import { WeChatClawBotAdapter } from "../../src/channels/providers/wechat-ilink.js";
import {
  downloadWeChatMediaItem,
  uploadWeChatMediaToCdn,
} from "../../src/channels/providers/wechat-ilink-media.js";
import type {
  ChannelsTeamHubClient,
  ChannelRunSummary,
  InternalIMChannelOutboundEvent,
} from "../../src/channels/teamhub-client.js";

const TEST_TELEGRAM_TOKEN = "123456789:AAH_test_secret_token_ABCDEFGHIJKLMN";
const TEST_SLACK_APP_TOKEN =
  "xapp-1-A0123456789-0123456789012-abcdef0123456789";
const TEST_SLACK_BOT_TOKEN = "xoxb-1-test-bot-token";
const NOW_MS = Date.parse("2026-12-26T05:00:00Z");

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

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

  it("A2: SlackSocketClient requires hello + healthy dwell before resetting reconnect backoff (prevents 500ms flap storm)", async () => {
    const controller = new AbortController();
    const delays: number[] = [];
    let socketIndex = 0;
    let fakeNow = NOW_MS;
    const client = new SlackSocketClient({
      bindingId: "slack-backoff",
      appToken: TEST_SLACK_APP_TOKEN,
      logger: silentLogger(),
      randomImpl: () => 0.5,
      nowMs: () => fakeNow,
      healthyDwellMs: 5_000,
      fetchImpl: async () =>
        Response.json({
          ok: true,
          url: "wss://wss-primary.slack.com/socket",
        }),
      sleepImpl: async (ms) => {
        delays.push(ms);
        if (delays.length >= 5) controller.abort();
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
          if (current === 1) {
            // Bare open without hello -> immediately drops: must escalate (failures = 1).
            socket.onopen?.({});
            socket.onclose?.({ code: 1006, reason: "proxy flap" });
          } else if (current === 2) {
            // Hello arrives, but disconnects after only 50ms (< 5s dwell): must keep escalating (failures = 2).
            socket.onopen?.({});
            socket.onmessage?.({ data: JSON.stringify({ type: "hello" }) });
            fakeNow += 50;
            socket.onmessage?.({
              data: JSON.stringify({
                type: "disconnect",
                reason: "refresh_requested",
              }),
            });
          } else if (current === 3) {
            // Healthy session: hello + >= 5s dwell -> routine disconnect resets backoff (failures = 0).
            socket.onopen?.({});
            socket.onmessage?.({ data: JSON.stringify({ type: "hello" }) });
            fakeNow += 6_000;
            socket.onmessage?.({
              data: JSON.stringify({
                type: "disconnect",
                reason: "refresh_requested",
              }),
            });
          } else if (current === 4) {
            // Healthy session: hello + >= 5s dwell -> normal close resets backoff (failures = 0).
            socket.onopen?.({});
            socket.onmessage?.({ data: JSON.stringify({ type: "hello" }) });
            fakeNow += 6_000;
            socket.onclose?.({ code: 1001, reason: "going away" });
          } else {
            // Pre-open failure escalates again (failures = 1).
            socket.onclose?.({ code: 1006, reason: "network drop" });
          }
        });
        return socket;
      },
      onEnvelope: () => undefined,
      onFatalError: async () => undefined,
    });

    await client.start(controller.signal);
    expect(delays).toHaveLength(5);
    // Flap attempts 1 & 2 escalate instead of looping at 500ms.
    expect(delays[0]).toBe(1_000);
    expect(delays[1]).toBe(2_000);
    // Healthy sessions 3 & 4 reset to jittered base (500ms, never 0ms).
    expect(delays[2]).toBe(500);
    expect(delays[3]).toBe(500);
    expect(delays[4]).toBe(1_000);
  });

  it("A3: FeishuWsClient applies jittered backoff, prevents 0ms/flat flap storms, resets only after healthy dwell, and times out stalled handshakes", async () => {
    const controller = new AbortController();
    const delays: number[] = [];
    let socketIndex = 0;
    let fakeNow = NOW_MS;
    const client = new FeishuWsClient({
      bindingId: "feishu-backoff",
      region: "feishu",
      appId: "cli_mock",
      appSecret: "secret",
      logger: silentLogger(),
      fetchImpl: async () =>
        Response.json({ URL: "wss://msg-frontier.feishu.cn/ws" }),
      randomImpl: () => 0.1,
      nowMs: () => fakeNow,
      healthyDwellMs: 5_000,
      connectTimeoutMs: 25,
      sleepImpl: async (ms) => {
        delays.push(ms);
        if (delays.length >= 4) controller.abort();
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
          // Stalled handshake: connectTimeoutMs triggers -> failures = 1 (800ms).
        } else if (current === 2) {
          // Immediate code 1000 close right after onopen (< 5s dwell): must NOT 0ms tight-loop -> failures = 2 (1600ms).
          queueMicrotask(() => {
            socket.onopen?.({});
            fakeNow += 20;
            socket.onclose?.({ code: 1000, reason: "flap" });
          });
        } else if (current === 3) {
          // Immediate error right after onopen (< 5s dwell): must escalate -> failures = 3 (3200ms).
          queueMicrotask(() => {
            socket.onopen?.({});
            fakeNow += 20;
            socket.onerror?.({ reason: "flap error" });
          });
        } else {
          // Healthy session stays open >= 5s before error -> resets to attempt 1 (800ms).
          queueMicrotask(() => {
            socket.onopen?.({});
            fakeNow += 6_000;
            socket.onerror?.({ reason: "later transport drop" });
          });
        }
        return socket;
      },
      onData: () => undefined,
      onFatalError: () => undefined,
    });

    await client.start(controller.signal);
    expect(delays).toHaveLength(4);
    expect(delays[0]).toBeLessThan(1_000);
    expect(delays[1]).toBeGreaterThan(delays[0]!);
    expect(delays[2]).toBeGreaterThan(delays[1]!);
    expect(delays[3]).toBe(delays[0]);
  });

  it("A4a: MattermostAdapter waits for auth confirmation, stays connected to receive DMs, and reconnects with jittered backoff on drop", async () => {
    const controller = new AbortController();
    const publicLookup = async () => [
      { address: "8.8.8.8", family: 4 as const },
    ];
    const delays: number[] = [];
    const receivedTexts: string[] = [];
    let fakeNow = NOW_MS;
    const sockets: Array<{
      readonly send: ReturnType<typeof vi.fn>;
      readonly close: ReturnType<typeof vi.fn>;
      readonly emit: (type: string, event?: { data?: unknown }) => void;
    }> = [];

    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = requestUrl(input);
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
      nowMs: () => fakeNow,
      healthyDwellMs: 5_000,
      sleepImpl: async (ms: number) => {
        delays.push(ms);
      },
      randomImpl: () => 0.1,
      webSocketFactory: () => {
        const listeners = new Map<
          string,
          (event: { data?: unknown }) => void
        >();
        const send = vi.fn();
        const close = vi.fn();
        const socket = {
          send,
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
          send,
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
    expect(sockets[0]!.send).toHaveBeenCalledWith(
      JSON.stringify({
        seq: 1,
        action: "authentication_challenge",
        data: { token: "mm-token" },
      }),
    );
    sockets[0]!.emit("message", {
      data: JSON.stringify({ status: "OK", seq_reply: 1 }),
    });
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

    // Stay healthy before drop -> adapter reconnects with base jittered backoff.
    fakeNow += 6_000;
    sockets[0]!.emit("close");
    while (sockets.length < 2) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(delays.length).toBeGreaterThanOrEqual(1);
    expect(delays[0]).toBeLessThan(2_000);

    sockets[1]!.emit("open");
    sockets[1]!.emit("message", {
      data: JSON.stringify({ status: "OK", seq_reply: 1 }),
    });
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
    const stripFences = (chunks: readonly string[]) =>
      chunks
        .map((c) => c.replace(/^```[^\n]*\n/u, "").replace(/\n```$/u, ""))
        .join("");
    const slackChunks = splitSlackPlainText(boundaryFence, 18);
    expect(stripFences(slackChunks)).toContain("const answer = 42;");
    for (const chunk of slackChunks) {
      expect(chunk.length).toBeLessThanOrEqual(18);
      expect(hasUnclosedFence(chunk)).toBe(false);
    }

    const dingTalkBoundary = splitDingTalkPlainText(boundaryFence, 18);
    expect(stripFences(dingTalkBoundary)).toContain("const answer = 42;");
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

describe("R2 audit regressions: all 11 findings (P1-1, P2-1..P2-5, P3-1..P3-5)", () => {
  it("R2-P1-1: MatrixAdapter backs off on inbound rejection without hot-spinning and skips poison-pill events after bounded retries", async () => {
    const controller = new AbortController();
    const publicLookup = async () => [
      { address: "8.8.8.8", family: 4 as const },
    ];
    const sleeps: number[] = [];
    const seenSinceParams: Array<string | null> = [];
    const delivered: string[] = [];

    const fetchImpl: typeof fetch = vi.fn(async (input) => {
      const url = requestUrl(input);
      if (url.includes("/account/whoami")) {
        return Response.json({ user_id: "@bot:example.test" });
      }
      if (url.includes("/_matrix/client/v3/sync")) {
        const since = new URL(url).searchParams.get("since");
        seenSinceParams.push(since);
        if (since === "batch-0") {
          return Response.json({
            next_batch: "batch-1",
            rooms: {
              join: {
                "!room:example.test": {
                  state: {
                    events: [
                      {
                        type: "m.room.member",
                        state_key: "@bot:example.test",
                        content: { membership: "join" },
                      },
                      {
                        type: "m.room.member",
                        state_key: "@owner:example.test",
                        content: { membership: "join" },
                      },
                    ],
                  },
                  timeline: {
                    events: [
                      {
                        type: "m.room.message",
                        event_id: "$poison-ev",
                        sender: "@owner:example.test",
                        origin_server_ts: NOW_MS,
                        content: { msgtype: "m.text", body: "poison payload" },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (since === "batch-1") {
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
                        event_id: "$good-ev",
                        sender: "@owner:example.test",
                        origin_server_ts: NOW_MS + 1000,
                        content: { msgtype: "m.text", body: "healthy message" },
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
      bindingId: "mx-poison",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      remoteUserId: "@owner:example.test",
      initialState: { room_id: "!room:example.test", sync_since: "batch-0" },
      logger: silentLogger(),
      fetchImpl,
      lookupImpl: publicLookup,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      randomImpl: () => 0.5,
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async (msg) => {
        if (msg.externalId === "$poison-ev") return false;
        delivered.push(msg.text);
        return true;
      },
      onStatus: async () => true,
    });

    // Attempts 1 & 2 held since=batch-0 and slept with escalating backoff (zero hot spin).
    expect(seenSinceParams.slice(0, 3)).toEqual([
      "batch-0",
      "batch-0",
      "batch-0",
    ]);
    expect(sleeps).toHaveLength(2);
    expect(sleeps[0]).toBe(1_000);
    expect(sleeps[1]).toBe(2_000);
    // Attempt 3 skipped the poison pill and advanced since -> batch-1 -> delivered healthy message.
    expect(seenSinceParams[3]).toBe("batch-1");
    expect(delivered).toEqual(["healthy message"]);
  });

  it("R2-P2-1: splitFenceSafeMarkdown handles premature code-body closers, indented code fences, pseudo-opening plain splits, and randomized fuzz", () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly input: string;
      readonly limit: number;
      readonly expectExactPlainJoin?: boolean;
    }> = [
      {
        label: "body line with leading space + backticks",
        input: "```\n" + "a".repeat(19) + " ```\nhello\n```",
        limit: 28,
      },
      {
        label: "4-space indented backticks inside code block at tight limit",
        input: "```\n    ```\nbody\n```",
        limit: 12,
      },
      {
        label: "intra-line head matching closer inside code block",
        input: "```\n```notclosing\n```",
        limit: 11,
      },
      {
        label: "plain text ending with tilde run",
        input: "abc ~~~",
        limit: 4,
        expectExactPlainJoin: true,
      },
      {
        label: "plain text ending with backtick run",
        input: "hello ```",
        limit: 7,
        expectExactPlainJoin: true,
      },
      {
        label: "plain text with space before triple backticks near limit",
        input: "x".repeat(56) + " ``` example text here",
        limit: 60,
        expectExactPlainJoin: true,
      },
      {
        label: "tilde fence with backtick in info string colliding on body",
        input: "~~~a`b\n    ~~~\nbody\n~~~",
        limit: 14,
      },
      {
        label: "4-space indented plain text at limit 4",
        input: "    ```",
        limit: 4,
        expectExactPlainJoin: true,
      },
    ];

    for (const tc of cases) {
      const chunks = splitFenceSafeMarkdown(tc.input, tc.limit);
      expect(chunks.length, tc.label).toBeGreaterThan(0);
      if (tc.expectExactPlainJoin) {
        expect(chunks.join(""), tc.label).toBe(tc.input);
      }
      for (const chunk of chunks) {
        expect(
          chunk.length,
          `${tc.label}: ${JSON.stringify(chunk)}`,
        ).toBeLessThanOrEqual(tc.limit);
        expect(
          hasUnclosedFence(chunk),
          `${tc.label}: unclosed in ${JSON.stringify(chunk)}`,
        ).toBe(false);
        expect(
          hasLoneSurrogate(chunk),
          `${tc.label}: lone surrogate in ${JSON.stringify(chunk)}`,
        ).toBe(false);
      }
    }

    // Deterministic seeded fuzz across adversarial fence/space/emoji tokens.
    let seed = 0x5eed1234;
    const nextRand = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const tokens = [
      "```",
      "````",
      "~~~",
      "~~~~",
      " ",
      "  ",
      "   ",
      "    ",
      "\n",
      "a",
      "word",
      "ts",
      "`",
      "~",
      "\u{1F680}",
      "\u{1F44D}",
    ];
    const limits = [4, 7, 10, 12, 16, 26, 28, 60];
    for (let i = 0; i < 160; i += 1) {
      const tokenCount = 4 + Math.floor(nextRand() * 24);
      let input = "";
      for (let t = 0; t < tokenCount; t += 1) {
        input += tokens[Math.floor(nextRand() * tokens.length)]!;
      }
      const limit = limits[i % limits.length]!;
      const chunks = splitFenceSafeMarkdown(input, limit);
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(limit);
        expect(hasUnclosedFence(chunk)).toBe(false);
        expect(hasLoneSurrogate(chunk)).toBe(false);
      }
    }
  });

  it("R2-P2-2: Slack, DingTalk, and Feishu splitters keep fences balanced and preserve 4-space indented code lines", () => {
    const splitters: ReadonlyArray<{
      readonly name: string;
      readonly fn: (text: string, limit: number) => readonly string[];
    }> = [
      { name: "slack", fn: splitSlackPlainText },
      { name: "dingtalk", fn: splitDingTalkPlainText },
      { name: "feishu", fn: splitFeishuPlainText },
    ];

    const counterexampleA = "```\n" + "a".repeat(8) + "```\nhello\n```";
    const counterexampleB =
      "~~~\n~~~\n    ```\nword word word word word word word word\n````\n````";

    for (const splitter of splitters) {
      const chunksA = splitter.fn(counterexampleA, 16);
      expect(chunksA.length, `${splitter.name} A`).toBeGreaterThan(1);
      for (const chunk of chunksA) {
        expect(chunk.length, `${splitter.name} A`).toBeLessThanOrEqual(16);
        expect(hasUnclosedFence(chunk), `${splitter.name} A`).toBe(false);
        expect(hasLoneSurrogate(chunk), `${splitter.name} A`).toBe(false);
      }

      const chunksB = splitter.fn(counterexampleB, 26);
      expect(chunksB.length, `${splitter.name} B`).toBeGreaterThan(1);
      // 4-space indented code line must NOT be stripped into a 0-space opening fence.
      expect(
        chunksB.some((chunk) => chunk.includes("    ```")),
        `${splitter.name} B indentation`,
      ).toBe(true);
      for (const chunk of chunksB) {
        expect(chunk.length, `${splitter.name} B`).toBeLessThanOrEqual(26);
        expect(hasUnclosedFence(chunk), `${splitter.name} B`).toBe(false);
        expect(hasLoneSurrogate(chunk), `${splitter.name} B`).toBe(false);
      }
    }
  });

  it("R2-P2-3: repeated immediate disconnects after open never cause a 500ms Slack storm or 0ms Feishu tight loop", async () => {
    // Slack: 5 consecutive open + immediate disconnect (no hello) escalate strictly.
    const slackController = new AbortController();
    const slackDelays: number[] = [];
    const slackClient = new SlackSocketClient({
      bindingId: "slack-flap",
      appToken: TEST_SLACK_APP_TOKEN,
      logger: silentLogger(),
      randomImpl: () => 0.5,
      fetchImpl: async () =>
        Response.json({
          ok: true,
          url: "wss://wss-primary.slack.com/socket",
        }),
      sleepImpl: async (ms) => {
        slackDelays.push(ms);
        if (slackDelays.length >= 4) slackController.abort();
      },
      webSocketFactory: () => {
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
          socket.onopen?.({});
          socket.onmessage?.({
            data: JSON.stringify({ type: "disconnect", reason: "flap" }),
          });
        });
        return socket;
      },
      onEnvelope: () => undefined,
      onFatalError: async () => undefined,
    });
    await slackClient.start(slackController.signal);
    expect(slackDelays).toEqual([1_000, 2_000, 4_000, 8_000]);

    // Feishu: 4 consecutive open + immediate code 1000 close sleep and escalate every time.
    const feishuController = new AbortController();
    const feishuDelays: number[] = [];
    let feishuSockets = 0;
    const feishuClient = new FeishuWsClient({
      bindingId: "feishu-flap",
      region: "feishu",
      appId: "cli_mock",
      appSecret: "secret",
      logger: silentLogger(),
      randomImpl: () => 0.5,
      nowMs: () => NOW_MS,
      healthyDwellMs: 5_000,
      fetchImpl: async () =>
        Response.json({ URL: "wss://msg-frontier.feishu.cn/ws" }),
      sleepImpl: async (ms) => {
        feishuDelays.push(ms);
        if (feishuDelays.length >= 4) feishuController.abort();
      },
      webSocketFactory: () => {
        feishuSockets += 1;
        const socket: FeishuWebSocketLike = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: vi.fn(),
          close: vi.fn(),
        };
        queueMicrotask(() => {
          socket.onopen?.({});
          socket.onclose?.({ code: 1000, reason: "immediate close" });
        });
        return socket;
      },
      onData: () => undefined,
      onFatalError: () => undefined,
    });
    await feishuClient.start(feishuController.signal);
    expect(feishuSockets).toBe(4);
    expect(feishuDelays).toEqual([1_000, 2_000, 4_000, 8_000]);
  });

  it("R2-P2-4: MattermostAdapter reports MATTERMOST_AUTH_EXPIRED and stops on mid-run token revocation or WS auth failure", async () => {
    const publicLookup = async () => [
      { address: "8.8.8.8", family: 4 as const },
    ];

    // Case 1: Initial session succeeds, then token is revoked before reconnect.
    const c1 = new AbortController();
    const statuses1: AdapterStatusUpdate[] = [];
    let whoAmICalls = 0;
    let fakeNow = NOW_MS;
    const sockets1: Array<{
      readonly emit: (type: string, event?: { data?: unknown }) => void;
    }> = [];

    const adapter1 = new MattermostAdapter({
      bindingId: "mm-revoke",
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-token",
      botId: "bot-cached",
      remoteUserId: "owner-1",
      initialState: { channel_id: "dm-1" },
      logger: silentLogger(),
      lookupImpl: publicLookup,
      nowMs: () => fakeNow,
      healthyDwellMs: 5_000,
      sleepImpl: async () => undefined,
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.includes("/users/me")) {
          whoAmICalls += 1;
          if (whoAmICalls === 1) return Response.json({ id: "bot-cached" });
          return Response.json(
            { id: "api.context.session_expired.app_error" },
            { status: 401 },
          );
        }
        if (url.includes("/channels/direct")) {
          return Response.json({ id: "dm-1", type: "D" });
        }
        throw new Error(`unexpected URL ${url}`);
      },
      webSocketFactory: () => {
        const listeners = new Map<
          string,
          (event: { data?: unknown }) => void
        >();
        sockets1.push({
          emit: (type, event = {}) => listeners.get(type)?.(event),
        });
        return {
          send: vi.fn(),
          close: vi.fn(),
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
      },
    });

    const run1 = adapter1.start({
      signal: c1.signal,
      onInbound: async () => true,
      onStatus: async (u) => {
        statuses1.push(u);
        if (u.errorCode === "MATTERMOST_AUTH_EXPIRED") c1.abort();
        return true;
      },
    });
    while (sockets1.length < 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    sockets1[0]!.emit("open");
    sockets1[0]!.emit("message", {
      data: JSON.stringify({ status: "OK", seq_reply: 1 }),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    fakeNow += 6_000;
    sockets1[0]!.emit("close");
    await run1;

    expect(whoAmICalls).toBe(2);
    expect(sockets1).toHaveLength(1);
    expect(statuses1.at(-1)).toMatchObject({
      runtimeStatus: "auth_expired",
      errorCode: "MATTERMOST_AUTH_EXPIRED",
    });

    // Case 2: WS authentication_challenge returns status FAIL -> never reports connected, reports auth_expired immediately.
    const c2 = new AbortController();
    const statuses2: AdapterStatusUpdate[] = [];
    const adapter2 = new MattermostAdapter({
      bindingId: "mm-ws-fail",
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-token",
      remoteUserId: "owner-1",
      initialState: { channel_id: "dm-1" },
      logger: silentLogger(),
      lookupImpl: publicLookup,
      sleepImpl: async () => undefined,
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.includes("/users/me")) return Response.json({ id: "bot-1" });
        if (url.includes("/channels/direct")) {
          return Response.json({ id: "dm-1", type: "D" });
        }
        throw new Error(`unexpected URL ${url}`);
      },
      webSocketFactory: () => {
        const listeners = new Map<
          string,
          (event: { data?: unknown }) => void
        >();
        queueMicrotask(() => {
          listeners.get("open")?.({});
          listeners.get("message")?.({
            data: JSON.stringify({ status: "FAIL", seq_reply: 1 }),
          });
        });
        return {
          send: vi.fn(),
          close: vi.fn(),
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
      },
    });
    await adapter2.start({
      signal: c2.signal,
      onInbound: async () => true,
      onStatus: async (u) => {
        statuses2.push(u);
        if (u.errorCode === "MATTERMOST_AUTH_EXPIRED") c2.abort();
        return true;
      },
    });
    expect(statuses2.some((u) => u.runtimeStatus === "connected")).toBe(false);
    expect(statuses2.at(-1)).toMatchObject({
      runtimeStatus: "auth_expired",
      errorCode: "MATTERMOST_AUTH_EXPIRED",
    });
  });

  it("R2-P2-5: fetchFeishuWsEndpoint and FeishuWsClient treat HTTP 429 JSON, 429 HTML, and 408 JSON as transient retryable errors", async () => {
    await expect(
      fetchFeishuWsEndpoint({
        region: "feishu",
        appId: "cli_mock",
        appSecret: "secret",
        fetchImpl: async () =>
          new Response(JSON.stringify({ code: 99991400, msg: "rate limit" }), {
            status: 429,
            headers: { "retry-after": "3" },
          }),
      }),
    ).rejects.toBeInstanceOf(FeishuTransientError);

    await expect(
      fetchFeishuWsEndpoint({
        region: "feishu",
        appId: "cli_mock",
        appSecret: "secret",
        fetchImpl: async () =>
          new Response("<html><body>429 Too Many Requests</body></html>", {
            status: 429,
          }),
      }),
    ).rejects.toBeInstanceOf(FeishuTransientError);

    await expect(
      fetchFeishuWsEndpoint({
        region: "feishu",
        appId: "cli_mock",
        appSecret: "secret",
        fetchImpl: async () =>
          new Response(JSON.stringify({ msg: "timeout" }), { status: 408 }),
      }),
    ).rejects.toBeInstanceOf(FeishuTransientError);

    // Genuine 401 remains a permanent auth error.
    await expect(
      fetchFeishuWsEndpoint({
        region: "feishu",
        appId: "cli_mock",
        appSecret: "secret",
        fetchImpl: async () =>
          new Response(JSON.stringify({ code: 99991663 }), { status: 401 }),
      }),
    ).rejects.toBeInstanceOf(FeishuPermanentError);

    // End-to-end FeishuWsClient retries across 429 HTML -> 408 JSON -> 429 JSON (Retry-After: 4) -> 200 OK without calling onFatalError.
    const controller = new AbortController();
    const sleeps: number[] = [];
    const fatalErrors: FeishuPermanentError[] = [];
    let endpointCalls = 0;
    let connected = false;
    const client = new FeishuWsClient({
      bindingId: "feishu-429-408",
      region: "feishu",
      appId: "cli_mock",
      appSecret: "secret",
      logger: silentLogger(),
      randomImpl: () => 0.5,
      fetchImpl: async () => {
        endpointCalls += 1;
        if (endpointCalls === 1) {
          return new Response("<html>429 Too Many Requests</html>", {
            status: 429,
          });
        }
        if (endpointCalls === 2) {
          return Response.json({ msg: "request timeout" }, { status: 408 });
        }
        if (endpointCalls === 3) {
          return new Response(JSON.stringify({ msg: "slow down" }), {
            status: 429,
            headers: { "retry-after": "5" },
          });
        }
        return Response.json({ URL: "wss://msg-frontier.feishu.cn/ws" });
      },
      sleepImpl: async (ms) => {
        sleeps.push(ms);
      },
      webSocketFactory: () => {
        const socket: FeishuWebSocketLike = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: vi.fn(),
          close: vi.fn(),
        };
        queueMicrotask(() => {
          connected = true;
          socket.onopen?.({});
          controller.abort();
        });
        return socket;
      },
      onData: () => undefined,
      onFatalError: (err) => {
        fatalErrors.push(err);
      },
    });
    await client.start(controller.signal);
    expect(fatalErrors).toHaveLength(0);
    expect(connected).toBe(true);
    expect(sleeps).toHaveLength(3);
    expect(sleeps[2]).toBeGreaterThanOrEqual(5_000);
  });

  it("R2-P3-1: computeJitteredBackoffMs guards non-finite inputs and splitFenceSafeMarkdown enforces tiny-limit surrogate contract", () => {
    const nonFiniteCases = [
      { attempt: Number.NaN, baseMs: Number.NaN, maxMs: Number.NaN },
      {
        attempt: Number.POSITIVE_INFINITY,
        baseMs: Number.POSITIVE_INFINITY,
        maxMs: Number.NEGATIVE_INFINITY,
        jitterRatio: Number.NaN,
        minMs: Number.NaN,
        random: () => Number.NaN,
      },
      {
        attempt: 0,
        baseMs: -10,
        maxMs: -5,
        jitterRatio: Number.POSITIVE_INFINITY,
      },
    ];
    for (const opts of nonFiniteCases) {
      const value = computeJitteredBackoffMs(opts);
      expect(Number.isFinite(value)).toBe(true);
      expect(value).toBeGreaterThanOrEqual(1);
    }

    // limit=1: BMP splits cleanly to length 1; single astral surrogate pair preserves UTF-16 validity (length 2).
    expect(graphemeSafeSliceLength("abc", 1)).toBe(1);
    expect(graphemeSafeSliceLength("\u{1F600}a", 1)).toBe(2);
    expect(splitFenceSafeMarkdown("abc", 1)).toEqual(["a", "b", "c"]);
    const tinyEmoji = splitFenceSafeMarkdown("\u{1F600}a", 1);
    expect(tinyEmoji).toEqual(["\u{1F600}", "a"]);
    expect(tinyEmoji.every((c) => !hasLoneSurrogate(c))).toBe(true);

    // Fenced code with emoji at tight limit (bodyLimit = 1) must NOT silently overflow limit=9.
    const tightEmojiFence = splitFenceSafeMarkdown("```\n\u{1F600}\n```", 9);
    expect(tightEmojiFence.length).toBeGreaterThan(0);
    for (const chunk of tightEmojiFence) {
      expect(chunk.length).toBeLessThanOrEqual(9);
      expect(hasLoneSurrogate(chunk)).toBe(false);
      expect(hasUnclosedFence(chunk)).toBe(false);
    }
  });

  it("R2-P3-2: downloadWeChatMediaItem wires abortSignal and WeChatClawBotAdapter keeps unknown API ret/errcode retryable while marking HTTP 400 permanent", async () => {
    // Already-aborted signal skips fetch entirely.
    const preAborted = new AbortController();
    preAborted.abort();
    const fetchSpy = vi.fn<typeof fetch>();
    const skipped = await downloadWeChatMediaItem({
      bindingId: "wx-dl-abort",
      allowedOrigin: "https://ilinkai.weixin.qq.com",
      item: {
        type: 2,
        image_item: {
          media: { full_url: "https://novac2c.cdn.weixin.qq.com/c2c/img" },
        },
      },
      imageOrdinal: 1,
      logger: silentLogger(),
      fetchImpl: fetchSpy,
      abortSignal: preAborted.signal,
    });
    expect(skipped).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();

    // In-flight abort cancels fetch immediately via AbortSignal.any.
    const liveAbort = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const pendingDownload = downloadWeChatMediaItem({
      bindingId: "wx-dl-live-abort",
      allowedOrigin: "https://ilinkai.weixin.qq.com",
      item: {
        type: 2,
        image_item: {
          media: { full_url: "https://novac2c.cdn.weixin.qq.com/c2c/img" },
        },
      },
      imageOrdinal: 1,
      logger: silentLogger(),
      abortSignal: liveAbort.signal,
      fetchImpl: async (_input, init) => {
        seenSignal = init?.signal ?? undefined;
        await new Promise<void>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
        return new Response();
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    liveAbort.abort();
    expect(await pendingDownload).toBeUndefined();
    expect(seenSignal?.aborted).toBe(true);

    // Unknown/transient non-zero ret/errcode must stay retryable (never silently drop user messages).
    const transientAdapter = new WeChatClawBotAdapter({
      bindingId: "wx-ret-busy",
      botToken: "tok",
      remoteUserId: "u1@im.wechat",
      logger: silentLogger(),
      fetchImpl: async () =>
        Response.json({ ret: -1, errcode: 45009, errmsg: "system busy" }),
    });
    const busyOutcome = await transientAdapter.sendText({
      text: "hello",
      roomSeq: 1,
    });
    expect(busyOutcome).toMatchObject({
      ok: false,
      retryable: true,
      errorCode: "WECHAT_API_ERROR",
    });
    if (!busyOutcome.ok) {
      expect(isPermanentSendRejection(busyOutcome)).toBe(false);
    }

    // Confirmed HTTP 400 is marked permanentRejection: true.
    const permAdapter = new WeChatClawBotAdapter({
      bindingId: "wx-http-400",
      botToken: "tok",
      remoteUserId: "u1@im.wechat",
      logger: silentLogger(),
      fetchImpl: async () => new Response("Bad Request", { status: 400 }),
    });
    const permOutcome = await permAdapter.sendText({
      text: "hello",
      roomSeq: 1,
    });
    expect(permOutcome).toMatchObject({
      ok: false,
      retryable: false,
      permanentRejection: true,
      errorCode: "WECHAT_SEND_REJECTED",
    });
    if (!permOutcome.ok) {
      expect(isPermanentSendRejection(permOutcome)).toBe(true);
    }
  });

  it("R2-P3-3: formatChannelRunReceipt truncates long agent labels and pending titles without splitting UTF-16 surrogate pairs", () => {
    const receipt = formatChannelRunReceipt(
      "status",
      [
        {
          agent_name: `${"a".repeat(63)}\u{1F680}tail`,
          phase: "running",
          created_at: new Date(NOW_MS - 10_000).toISOString(),
          event_ordinal: 1,
        },
      ],
      {
        kind: "approval",
        decisionId: "dec-emoji",
        version: 1,
        title: `${"b".repeat(119)}\u{1F680}tail`,
        decisionKind: "connector_write",
      },
    );
    expect(hasLoneSurrogate(receipt)).toBe(false);
    expect(receipt).toContain("a".repeat(63));
    expect(receipt).toContain("b".repeat(119));
  });

  it("R2-P3-4: Feishu/Slack/DingTalk treat HTTP 408 as retryable and mark confirmed non-retryable 4xx as permanentRejection", async () => {
    const feishu408 = mapFeishuSendError(
      new FeishuApiError({
        endpoint: "messages",
        httpStatus: 408,
        confirmedNotSent: true,
      }),
    );
    expect(feishu408).toMatchObject({
      ok: false,
      retryable: true,
      errorCode: "FEISHU_NETWORK_ERROR",
    });
    if (!feishu408.ok) {
      expect(isPermanentSendRejection(feishu408)).toBe(false);
    }

    const slack400Adapter = new SlackAdapter({
      bindingId: "slack-400",
      appToken: TEST_SLACK_APP_TOKEN,
      botToken: TEST_SLACK_BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialState: { dm_channel_id: "D123" },
      logger: silentLogger(),
      fetchImpl: async () => new Response("Bad Request", { status: 400 }),
    });
    const slack400 = await slack400Adapter.sendText({
      text: "hello",
      roomSeq: 1,
    });
    expect(slack400).toMatchObject({
      ok: false,
      retryable: false,
      permanentRejection: true,
    });
    if (!slack400.ok) {
      expect(isPermanentSendRejection(slack400)).toBe(true);
    }

    const slack408Adapter = new SlackAdapter({
      bindingId: "slack-408",
      appToken: TEST_SLACK_APP_TOKEN,
      botToken: TEST_SLACK_BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialState: { dm_channel_id: "D123" },
      logger: silentLogger(),
      fetchImpl: async () => new Response("Request Timeout", { status: 408 }),
    });
    const slack408 = await slack408Adapter.sendText({
      text: "hello",
      roomSeq: 1,
    });
    // Non-idempotent Slack POST 408 stays ambiguous (never permanently dropped).
    expect(slack408).toMatchObject({
      ok: false,
      retryable: false,
      ambiguousDelivery: true,
      errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
    });
    if (!slack408.ok) {
      expect(isPermanentSendRejection(slack408)).toBe(false);
    }

    const slack401Adapter = new SlackAdapter({
      bindingId: "slack-401",
      appToken: TEST_SLACK_APP_TOKEN,
      botToken: TEST_SLACK_BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialState: { dm_channel_id: "D123" },
      logger: silentLogger(),
      fetchImpl: async () =>
        Response.json({ ok: false, error: "invalid_auth" }, { status: 401 }),
    });
    const slack401 = await slack401Adapter.sendText({
      text: "hello",
      roomSeq: 1,
    });
    expect(slack401.ok).toBe(false);
    if (!slack401.ok) {
      expect(isPermanentSendRejection(slack401)).toBe(false);
    }

    let dtSendStatus = 400;
    const dtController = new AbortController();
    let dtSocket: DingTalkWebSocketLike | undefined;
    const dingTalkAdapter = new DingTalkAdapter({
      bindingId: "dt-400-408",
      clientId: "cid",
      clientSecret: "csecret",
      remoteUserId: "u1",
      logger: silentLogger(),
      webSocketFactory: () => {
        dtSocket = {
          readyState: 1,
          onopen: null,
          onmessage: null,
          onclose: null,
          onerror: null,
          send: vi.fn<(data: string) => void>(),
          close: vi.fn<(code?: number, reason?: string) => void>(),
        };
        return dtSocket;
      },
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.includes("/oauth2/accessToken")) {
          return Response.json({
            accessToken: "dt-token-0123456789",
            expireIn: 7200,
          });
        }
        if (url.includes("/gateway/connections/open")) {
          return Response.json({
            endpoint: "wss://wss-open-connection.dingtalk.com/stream",
            ticket: "dt-ticket",
          });
        }
        return new Response(JSON.stringify({ message: "error" }), {
          status: dtSendStatus,
        });
      },
    });
    const dtRunning = dingTalkAdapter.start({
      signal: dtController.signal,
      onInbound: async () => true,
      onStatus: async () => true,
    });
    while (!dtSocket) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    dtSocket.onopen?.({});

    dtSendStatus = 400;
    const dt400 = await dingTalkAdapter.sendText({
      text: "hello",
      roomSeq: 1,
    });
    expect(dt400).toMatchObject({
      ok: false,
      retryable: false,
      permanentRejection: true,
    });
    if (!dt400.ok) {
      expect(isPermanentSendRejection(dt400)).toBe(true);
    }

    dtSendStatus = 408;
    const dt408 = await dingTalkAdapter.sendText({
      text: "hello",
      roomSeq: 2,
    });
    expect(dt408).toMatchObject({
      ok: false,
      retryable: true,
    });
    if (!dt408.ok) {
      expect(isPermanentSendRejection(dt408)).toBe(false);
    }

    dtSendStatus = 401;
    const dt401 = await dingTalkAdapter.sendText({
      text: "hello",
      roomSeq: 3,
    });
    expect(dt401.ok).toBe(false);
    if (!dt401.ok) {
      expect(isPermanentSendRejection(dt401)).toBe(false);
    }

    dtController.abort();
    await dtRunning;
  });

  it("R2-P3-5: adoptAuthoritativeFutureCooldown maps feishu, dingtalk, matrix, and mattermost to their own rate-limit codes", async () => {
    const expectedCodes: ReadonlyArray<readonly [ChannelProvider, string]> = [
      ["feishu", "FEISHU_RATE_LIMITED"],
      ["dingtalk", "DINGTALK_RATE_LIMITED"],
      ["matrix", "MATRIX_RATE_LIMITED"],
      ["mattermost", "MATTERMOST_RATE_LIMITED"],
    ];

    const futureCooldown = new Date(Date.now() + 60_000).toISOString();
    for (const [provider, expectedCode] of expectedCodes) {
      expect(isRateLimitRuntimeErrorCode(expectedCode)).toBe(true);
      const runner: OutboundRunnerState = {
        bindingId: `b-${provider}`,
        adapter: {
          provider,
          capabilities: { maxTextChars: 2000, supportsTyping: false },
          start: async () => undefined,
          sendText: async () => ({ ok: true as const }),
        },
        roomId: "room-1",
        anotherMeActorId: "agent-1",
        humanActorId: "human-1",
        outboundSeq: 0,
        pendingCard: undefined,
      };
      await runConditionalAdapterStatusClear(
        runner,
        {
          runtimeStatus: "connected",
          errorCode: null,
          cooldownUntil: null,
          conditionalRuntimeClear: true,
        },
        {
          teamHub: {
            reportStatus: async () => true,
          },
          buildReport: (next) => ({
            runtime_status: next.runtimeStatus,
          }),
          reportDetailed: async () => ({
            ok: true,
            runtimeCleared: false,
            runtimeState: {
              runtimeStatus: "cooldown",
              cooldownUntil: futureCooldown,
            },
          }),
        },
      );
      expect(runner.activeOutboundRateLimitErrorCode).toBe(expectedCode);
      expect(runner.activeOutboundRateLimitCooldownUntil).toBe(futureCooldown);
    }
  });
});

describe("R3 surgical regressions: remaining 1 P1 + 3 P3 residuals", () => {
  it("R3-P1-1: MatrixAdapter never drops thrown transient onInbound errors across >3 attempts and delivers once recovered (both steady-state and initial sync)", async () => {
    const publicLookup = async () => [
      { address: "8.8.8.8", family: 4 as const },
    ];

    // Part A: Steady-state inner sync loop (with initial sync_since) across 4 transient throws -> attempt 5 succeeds.
    const steadyController = new AbortController();
    const steadySleeps: number[] = [];
    const steadySince: Array<string | null> = [];
    const steadyDelivered: string[] = [];
    let steadyAttempts = 0;

    const steadyAdapter = new MatrixAdapter({
      bindingId: "mx-transient-steady",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      remoteUserId: "@owner:example.test",
      initialState: { room_id: "!room:example.test", sync_since: "batch-0" },
      logger: silentLogger(),
      lookupImpl: publicLookup,
      sleepImpl: async (ms) => {
        steadySleeps.push(ms);
      },
      randomImpl: () => 0.5,
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.includes("/account/whoami")) {
          return Response.json({ user_id: "@bot:example.test" });
        }
        if (url.includes("/_matrix/client/v3/sync")) {
          const since = new URL(url).searchParams.get("since");
          steadySince.push(since);
          if (since === "batch-0") {
            return Response.json({
              next_batch: "batch-1",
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
                          event_id: "$ev-outage",
                          sender: "@owner:example.test",
                          origin_server_ts: NOW_MS,
                          content: {
                            msgtype: "m.text",
                            body: "must survive teamhub restart",
                          },
                        },
                      ],
                    },
                  },
                },
              },
            });
          }
          steadyController.abort();
          return Response.json({ next_batch: "batch-2" });
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });

    await steadyAdapter.start({
      signal: steadyController.signal,
      onInbound: async (msg) => {
        steadyAttempts += 1;
        if (steadyAttempts <= 4) {
          throw new Error("TeamHub 503 restarting");
        }
        steadyDelivered.push(msg.text);
        return true;
      },
      onStatus: async () => true,
    });

    expect(steadyAttempts).toBe(5);
    expect(steadySince.slice(0, 5)).toEqual([
      "batch-0",
      "batch-0",
      "batch-0",
      "batch-0",
      "batch-0",
    ]);
    expect(steadySince[5]).toBe("batch-1");
    expect(steadySleeps).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(steadyDelivered).toEqual(["must survive teamhub restart"]);

    // Part B: Initial sync path (no sync_since) also preserves thrown transient errors across 4 throws -> attempt 5 succeeds.
    const initController = new AbortController();
    const initSleeps: number[] = [];
    const initSince: Array<string | null> = [];
    const initDelivered: string[] = [];
    let initAttempts = 0;

    const initAdapter = new MatrixAdapter({
      bindingId: "mx-transient-init",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      remoteUserId: "@owner:example.test",
      logger: silentLogger(),
      lookupImpl: publicLookup,
      sleepImpl: async (ms) => {
        initSleeps.push(ms);
      },
      randomImpl: () => 0.5,
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.includes("/account/whoami")) {
          return Response.json({ user_id: "@bot:example.test" });
        }
        if (url.includes("/_matrix/client/v3/sync")) {
          const since = new URL(url).searchParams.get("since");
          initSince.push(since);
          if (since === null) {
            return Response.json({
              next_batch: "batch-init",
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
                          event_id: "$ev-init-outage",
                          sender: "@owner:example.test",
                          origin_server_ts: NOW_MS,
                          content: {
                            msgtype: "m.text",
                            body: "initial sync preserved",
                          },
                        },
                      ],
                    },
                  },
                },
              },
            });
          }
          initController.abort();
          return Response.json({ next_batch: "batch-init-2" });
        }
        throw new Error(`unexpected URL ${url}`);
      },
    });

    await initAdapter.start({
      signal: initController.signal,
      onInbound: async (msg) => {
        initAttempts += 1;
        if (initAttempts <= 4) {
          throw new Error("TeamHub 503 during initial sync");
        }
        initDelivered.push(msg.text);
        return true;
      },
      onStatus: async () => true,
    });

    expect(initAttempts).toBe(5);
    expect(initSince.slice(0, 5)).toEqual([null, null, null, null, null]);
    expect(initSince[5]).toBe("batch-init");
    expect(initSleeps).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(initDelivered).toEqual(["initial sync preserved"]);
  });

  it("R3-P3-1: sendDingTalkOutboundMedia and sendSlackOutboundMedia enforce 408 and permanent 4xx parity", async () => {
    const dt408 = await sendDingTalkOutboundMedia({
      accessToken: "dt-token-0123456789",
      clientId: "cid",
      userId: "u1",
      filename: "report.pdf",
      mediaType: "application/pdf",
      bytes: new Uint8Array([1, 2, 3]),
      fetchImpl: async () =>
        new Response(JSON.stringify({ message: "timeout" }), { status: 408 }),
    });
    expect(dt408).toMatchObject({
      ok: false,
      retryable: true,
      errorCode: "DINGTALK_MEDIA_SEND_FAILED",
    });
    if (!dt408.ok) {
      expect(isPermanentSendRejection(dt408)).toBe(false);
    }

    const dt400 = await sendDingTalkOutboundMedia({
      accessToken: "dt-token-0123456789",
      clientId: "cid",
      userId: "u1",
      filename: "report.pdf",
      mediaType: "application/pdf",
      bytes: new Uint8Array([1, 2, 3]),
      fetchImpl: async () =>
        new Response(JSON.stringify({ message: "bad param" }), { status: 400 }),
    });
    expect(dt400).toMatchObject({
      ok: false,
      retryable: false,
      permanentRejection: true,
      errorCode: "DINGTALK_MEDIA_SEND_FAILED",
    });
    if (!dt400.ok) {
      expect(isPermanentSendRejection(dt400)).toBe(true);
    }

    const dt401 = await sendDingTalkOutboundMedia({
      accessToken: "dt-token-0123456789",
      clientId: "cid",
      userId: "u1",
      filename: "report.pdf",
      mediaType: "application/pdf",
      bytes: new Uint8Array([1, 2, 3]),
      fetchImpl: async () =>
        new Response(JSON.stringify({ message: "unauthorized" }), {
          status: 401,
        }),
    });
    expect(dt401.ok).toBe(false);
    if (!dt401.ok) {
      expect(isPermanentSendRejection(dt401)).toBe(false);
    }

    const slackMedia400 = await sendSlackOutboundMedia({
      botToken: TEST_SLACK_BOT_TOKEN,
      channel: "D123",
      filename: "report.pdf",
      mediaType: "application/pdf",
      bytes: new Uint8Array([1, 2, 3]),
      fetchImpl: async () =>
        Response.json(
          { ok: false, error: "invalid_arguments" },
          { status: 400 },
        ),
    });
    expect(slackMedia400).toMatchObject({
      ok: false,
      retryable: false,
      permanentRejection: true,
      errorCode: "SLACK_MEDIA_UPLOAD_FAILED",
    });
    if (!slackMedia400.ok) {
      expect(isPermanentSendRejection(slackMedia400)).toBe(true);
    }

    const slackMedia408 = await sendSlackOutboundMedia({
      botToken: TEST_SLACK_BOT_TOKEN,
      channel: "D123",
      filename: "report.pdf",
      mediaType: "application/pdf",
      bytes: new Uint8Array([1, 2, 3]),
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.includes("files.getUploadURLExternal")) {
          return Response.json({
            ok: true,
            upload_url: "https://files.slack.com/upload/v1/mock",
            file_id: "F123",
          });
        }
        if (url.includes("files.slack.com/upload")) {
          return new Response("ok", { status: 200 });
        }
        return new Response("Request Timeout", { status: 408 });
      },
    });
    expect(slackMedia408).toMatchObject({
      ok: false,
      retryable: false,
      ambiguousDelivery: true,
      errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
    });
    if (!slackMedia408.ok) {
      expect(isPermanentSendRejection(slackMedia408)).toBe(false);
    }

    const slackMedia401 = await sendSlackOutboundMedia({
      botToken: TEST_SLACK_BOT_TOKEN,
      channel: "D123",
      filename: "report.pdf",
      mediaType: "application/pdf",
      bytes: new Uint8Array([1, 2, 3]),
      fetchImpl: async () =>
        Response.json({ ok: false, error: "invalid_auth" }, { status: 401 }),
    });
    expect(slackMedia401.ok).toBe(false);
    if (!slackMedia401.ok) {
      expect(isPermanentSendRejection(slackMedia401)).toBe(false);
    }
  });

  it("R3-P3-2: isConfirmedNotSentOutcome recognizes MATRIX_RATE_LIMITED and MATTERMOST_RATE_LIMITED and adapters emit them on HTTP 429", async () => {
    expect(
      isConfirmedNotSentOutcome({ errorCode: "MATRIX_RATE_LIMITED" }),
    ).toBe(true);
    expect(
      isConfirmedNotSentOutcome({ errorCode: "MATTERMOST_RATE_LIMITED" }),
    ).toBe(true);

    const publicLookup = async () => [
      { address: "8.8.8.8", family: 4 as const },
    ];
    const matrix = new MatrixAdapter({
      bindingId: "mx-429",
      homeserverUrl: "https://matrix.example.test",
      accessToken: "mx-token",
      remoteUserId: "@owner:example.test",
      initialState: { room_id: "!room:example.test" },
      logger: silentLogger(),
      lookupImpl: publicLookup,
      fetchImpl: async () =>
        Response.json(
          { errcode: "M_LIMIT_EXCEEDED", error: "Too Many Requests" },
          { status: 429 },
        ),
    });
    const mxOutcome = await matrix.sendText({ text: "hello", roomSeq: 1 });
    expect(mxOutcome).toMatchObject({
      ok: false,
      retryable: true,
      confirmedNotSent: true,
      errorCode: "MATRIX_RATE_LIMITED",
    });
    if (!mxOutcome.ok) {
      expect(isPermanentSendRejection(mxOutcome)).toBe(false);
    }

    const mattermost = new MattermostAdapter({
      bindingId: "mm-429",
      serverUrl: "https://mattermost.example.test",
      accessToken: "mm-token",
      remoteUserId: "owner-1",
      initialState: { channel_id: "dm-1" },
      logger: silentLogger(),
      lookupImpl: publicLookup,
      fetchImpl: async () =>
        Response.json({ message: "rate limited" }, { status: 429 }),
    });
    const mmOutcome = await mattermost.sendText({ text: "hello", roomSeq: 1 });
    expect(mmOutcome).toMatchObject({
      ok: false,
      retryable: true,
      confirmedNotSent: true,
      errorCode: "MATTERMOST_RATE_LIMITED",
    });
    if (!mmOutcome.ok) {
      expect(isPermanentSendRejection(mmOutcome)).toBe(false);
    }
  });

  it.each([401, 403])(
    "R3-P3-3: MattermostAdapter mid-run token revocation (HTTP %i) transitions directly from connected to auth_expired without network-error flap or backoff sleep",
    async (revokeStatus) => {
      const publicLookup = async () => [
        { address: "8.8.8.8", family: 4 as const },
      ];
      const controller = new AbortController();
      const statuses: AdapterStatusUpdate[] = [];
      const sleeps: number[] = [];
      let whoAmICalls = 0;
      let fakeNow = NOW_MS;
      const sockets: Array<{
        readonly emit: (type: string, event?: { data?: unknown }) => void;
      }> = [];

      const adapter = new MattermostAdapter({
        bindingId: `mm-direct-revoke-${String(revokeStatus)}`,
        serverUrl: "https://mattermost.example.test",
        accessToken: "mm-token",
        remoteUserId: "owner-1",
        initialState: { channel_id: "dm-1" },
        logger: silentLogger(),
        lookupImpl: publicLookup,
        nowMs: () => fakeNow,
        healthyDwellMs: 5_000,
        sleepImpl: async (ms) => {
          sleeps.push(ms);
        },
        fetchImpl: async (input) => {
          const url = requestUrl(input);
          if (url.includes("/users/me")) {
            whoAmICalls += 1;
            if (whoAmICalls === 1) return Response.json({ id: "bot-1" });
            return Response.json(
              { message: "revoked" },
              { status: revokeStatus },
            );
          }
          if (url.includes("/channels/direct")) {
            return Response.json({ id: "dm-1", type: "D" });
          }
          throw new Error(`unexpected URL ${url}`);
        },
        webSocketFactory: () => {
          const listeners = new Map<
            string,
            (event: { data?: unknown }) => void
          >();
          sockets.push({
            emit: (type, event = {}) => listeners.get(type)?.(event),
          });
          return {
            send: vi.fn(),
            close: vi.fn(),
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
        },
      });

      const run = adapter.start({
        signal: controller.signal,
        onInbound: async () => true,
        onStatus: async (update) => {
          statuses.push(update);
          if (update.errorCode === "MATTERMOST_AUTH_EXPIRED") {
            controller.abort();
          }
          return true;
        },
      });

      while (sockets.length < 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      sockets[0]!.emit("open");
      sockets[0]!.emit("message", {
        data: JSON.stringify({ status: "OK", seq_reply: 1 }),
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      fakeNow += 6_000;
      sockets[0]!.emit("close");
      await run;

      expect(whoAmICalls).toBe(2);
      expect(sockets).toHaveLength(1);
      expect(sleeps).toHaveLength(0);
      expect(
        statuses.map((s) => `${s.runtimeStatus}:${s.errorCode ?? "null"}`),
      ).toEqual(["connected:null", "auth_expired:MATTERMOST_AUTH_EXPIRED"]);
    },
  );
});
