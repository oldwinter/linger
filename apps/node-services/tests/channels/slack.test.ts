import { createJsonLogger } from "@linger/service-kit/node";
import { describe, expect, it } from "vitest";

import {
  assertSafeSlackApiUrl,
  assertSafeSlackFileUrl,
  assertSafeSlackWsUrl,
  isValidSlackAppToken,
  isValidSlackBotToken,
  redactSlackToken,
} from "../../src/channels/providers/slack/protocol.js";
import { SlackSocketClient } from "../../src/channels/providers/slack/socket-client.js";
import {
  buildSlackCardBlocks,
  parseSlackCardAction,
} from "../../src/channels/providers/slack/cards.js";
import {
  extractSlackPairingCode,
  hasUnclosedSlackFence,
  splitSlackPlainText,
} from "../../src/channels/providers/slack/markdown.js";
import {
  downloadSlackAttachment,
  fetchSlackSocketUrl,
  postSlackMessage,
  sendSlackOutboundMedia,
} from "../../src/channels/providers/slack/rest.js";
import { createDefaultChannelProviderRegistry } from "../../src/channels/providers/registry.js";

const APP_TOKEN = "xapp-1-test-app-token";
const BOT_TOKEN = "xoxb-1-test-bot-token";

function jsonResponse(
  value: unknown,
  status = 200,
  headers?: HeadersInit,
): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function approvalCard() {
  return {
    kind: "approval" as const,
    decisionId: "decision_01JZXSLACKTEST",
    version: 2,
    title: "Allow this action?",
    decisionKind: "connector_write",
  };
}

describe("Slack Socket Mode provider", () => {
  it("validates token prefixes and redacts token values", () => {
    expect(isValidSlackAppToken(APP_TOKEN)).toBe(true);
    expect(isValidSlackBotToken(BOT_TOKEN)).toBe(true);
    expect(isValidSlackAppToken("xoxb-wrong")).toBe(false);
    expect(isValidSlackBotToken("xapp-wrong")).toBe(false);
    expect(isValidSlackBotToken("xoxb-has space")).toBe(false);
    expect(redactSlackToken(BOT_TOKEN)).not.toContain(BOT_TOKEN);
  });

  it("strictly allows official API, files, and Socket Mode hosts", () => {
    expect(assertSafeSlackApiUrl("https://slack.com/api/auth.test")).toContain(
      "https://slack.com/",
    );
    expect(
      assertSafeSlackFileUrl("https://files.slack.com/files-pri/a"),
    ).toContain("files.slack.com");
    expect(
      assertSafeSlackWsUrl("wss://wss-primary.slack.com/socket"),
    ).toContain("wss-primary.slack.com");
    for (const value of [
      "http://slack.com/api/auth.test",
      "https://evil.slack.com/api/auth.test",
      "https://files.slack.com.evil.test/a",
      "https://user:pass@files.slack.com/a",
      "wss://slack.com/socket",
      "wss://wss-primary.slack.com:8443/socket",
      "wss://wss-primary.slack.com.evil.test/socket",
      "wss://wss-evil.slack.com/socket",
    ]) {
      expect(() =>
        value.startsWith("wss:")
          ? assertSafeSlackWsUrl(value)
          : value.includes("files.slack.com")
            ? assertSafeSlackFileUrl(value)
            : assertSafeSlackApiUrl(value),
      ).toThrowError(/Slack/);
    }
  });

  it("splits long fenced content into bounded, closed blocks", () => {
    const chunks = splitSlackPlainText("```\n" + "x".repeat(5000), 64);
    expect(chunks.length).toBeGreaterThan(1);
    expect(
      chunks.every((chunk) => chunk.length <= 64 && chunk.length > 0),
    ).toBe(true);
    expect(chunks.every((chunk) => !hasUnclosedSlackFence(chunk))).toBe(true);
    expect(
      splitSlackPlainText("x".repeat(120), 1).every(
        (chunk) => chunk.length <= 1,
      ),
    ).toBe(true);
  });

  it("extracts only six-character pairing codes", () => {
    expect(extractSlackPairingCode("pair abc-234")).toBe("ABC234");
    expect(extractSlackPairingCode("ABC234")).toBe("ABC234");
    expect(extractSlackPairingCode("12345")).toBeUndefined();
    expect(extractSlackPairingCode("👍")).toBeUndefined();
  });

  it("builds compact Block Kit actions and parses their identity", () => {
    const blocks = buildSlackCardBlocks(approvalCard());
    const actions = blocks.find((block) => block.type === "actions");
    const elements = Array.isArray(actions?.elements) ? actions.elements : [];
    expect(elements).toHaveLength(2);
    const actionId = (elements[0] as { action_id: string }).action_id;
    expect(parseSlackCardAction(actionId)).toMatchObject({
      kind: "approval",
      version: 2,
    });
  });

  it("registers Slack without changing the shared provider registry contract", () => {
    const plugin = createDefaultChannelProviderRegistry().get("slack");
    expect(plugin?.provider).toBe("slack");
    expect(plugin?.airgapTargetHost).toBe("slack.com");
  });

  it("classifies post-send transport failure as ambiguous delivery", async () => {
    await expect(
      postSlackMessage({
        botToken: BOT_TOKEN,
        channel: "D123",
        text: "hello",
        fetchImpl: async () => {
          throw new Error("stub transport failure");
        },
      }),
    ).rejects.toMatchObject({
      name: "SlackApiError",
      ambiguousDelivery: true,
      confirmedNotSent: false,
    });
  });

  it("classifies an HTTP 200 Slack ok:false response as confirmed not sent", async () => {
    await expect(
      postSlackMessage({
        botToken: BOT_TOKEN,
        channel: "D123",
        text: "hello",
        fetchImpl: async () =>
          jsonResponse({ ok: false, error: "channel_not_found" }),
      }),
    ).rejects.toMatchObject({
      name: "SlackApiError",
      confirmedNotSent: true,
      ambiguousDelivery: false,
      slackCode: "channel_not_found",
    });
  });

  it("maps permanent Socket Mode authentication errors before reconnect", async () => {
    await expect(
      fetchSlackSocketUrl({
        appToken: APP_TOKEN,
        fetchImpl: async () =>
          jsonResponse({ ok: false, error: "invalid_auth" }),
      }),
    ).rejects.toMatchObject({
      name: "SlackPermanentError",
      errorCode: "SLACK_INVALID_APP_TOKEN",
    });
  });

  it("treats a websocket handshake timeout as transient", async () => {
    let fatalCalls = 0;
    const controller = new AbortController();
    const client = new SlackSocketClient({
      bindingId: "binding_mock",
      appToken: APP_TOKEN,
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      connectTimeoutMs: 5,
      sleepImpl: async () => controller.abort(),
      fetchImpl: async () =>
        jsonResponse({ ok: true, url: "wss://wss-primary.slack.com/socket" }),
      webSocketFactory: () => ({
        readyState: 0,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
        send: () => undefined,
        close: () => undefined,
      }),
      onEnvelope: () => undefined,
      onFatalError: async () => {
        fatalCalls += 1;
      },
    });
    await client.start(controller.signal);
    expect(fatalCalls).toBe(0);
  });

  it("rejects oversized inbound attachments before opening a reader", async () => {
    let readerCalls = 0;
    const body = {
      getReader: () => {
        readerCalls += 1;
        return {
          read: async () => ({ done: true }),
          releaseLock: () => undefined,
        };
      },
    } as unknown as ReadableStream<Uint8Array>;
    await expect(
      downloadSlackAttachment({
        botToken: BOT_TOKEN,
        file: {
          url_private_download: "https://files.slack.com/files-pri/mock",
        },
        fetchImpl: async () =>
          ({
            ok: true,
            status: 200,
            type: "basic",
            headers: new Headers({
              "content-length": String(20 * 1024 * 1024 + 1),
            }),
            body,
          }) as unknown as Response,
      }),
    ).rejects.toMatchObject({
      name: "SlackPermanentError",
      errorCode: "SLACK_MEDIA_TOO_LARGE",
    });
    expect(readerCalls).toBe(0);
  });

  it("rejects oversized outbound media before any physical fetch", async () => {
    let fetches = 0;
    const result = await sendSlackOutboundMedia({
      botToken: BOT_TOKEN,
      channel: "D123",
      bytes: new Uint8Array(30 * 1024 * 1024 + 1),
      filename: "too-large.bin",
      fetchImpl: async () => {
        fetches += 1;
        return new Response(JSON.stringify({ ok: true }));
      },
    });
    expect(result).toMatchObject({
      ok: false,
      confirmedNotSent: true,
      errorCode: "SLACK_MEDIA_TOO_LARGE",
    });
    expect(fetches).toBe(0);
  });
});
