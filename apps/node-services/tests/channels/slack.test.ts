import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PendingCardState } from "@linger/service-kit/channel-bridge";

import {
  assertSafeSlackApiUrl,
  assertSafeSlackFileUrl,
  assertSafeSlackWsUrl,
  isValidSlackAppToken,
  isValidSlackBotToken,
  redactSlackToken,
} from "../../src/channels/providers/slack/protocol.js";
import type {
  AdapterRunContext,
  AdapterStatusUpdate,
} from "../../src/channels/adapter.js";
import {
  deliverChannelEvent,
  parseOutboundEventProgress,
  type OutboundDeliveryContext,
} from "../../src/channels/outbound-delivery.js";
import {
  sendMediaWithRetry,
  shouldPauseOnSendFailure,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery-helpers.js";
import {
  reconcilePendingQuestionDeliveryCommit,
  type PendingCardReplyRunner,
} from "../../src/channels/pending-question-wal.js";
import {
  executeRunnerPairingClaim,
  handleRunnerAdapterStatus,
  runSupervisorDrainLoop,
  type SupervisorDrainDeps,
  type SupervisorDrainRunner,
} from "../../src/channels/supervisor-drain.js";
import { hydrateInitialRunnerStartupState } from "../../src/channels/supervisor-room-state.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
  StatusReportOutcome,
} from "../../src/channels/teamhub-client.js";
import { SlackAdapter } from "../../src/channels/providers/slack/adapter.js";
import { SlackSocketClient } from "../../src/channels/providers/slack/socket-client.js";
import {
  buildSlackCardBlocks,
  parseSlackCardAction,
  slackCardDecisionTag,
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
  testSlackConnection,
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

function checkboxCard(): Extract<
  PendingCardState,
  { readonly kind: "question" }
> {
  return {
    kind: "question",
    decisionId: "decision_checkbox_slack",
    version: 2,
    title: "Choose items",
    currentIndex: 0,
    answers: {},
    questions: [
      {
        id: "items",
        prompt: "Choose items",
        input: "checkbox",
        options: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
      },
    ],
  };
}

class SlackTestSocket {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onclose:
    | ((event: { readonly code?: number; readonly reason?: string }) => void)
    | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];

  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  emit(envelope: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(envelope) });
  }
}

async function waitForCondition(
  predicate: () => boolean,
  message = "condition not reached",
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(message);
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

  it("classifies non-idempotent HTTP 5xx and 408 responses with ok:false JSON as ambiguous delivery", async () => {
    for (const status of [500, 503, 408]) {
      await expect(
        postSlackMessage({
          botToken: BOT_TOKEN,
          channel: "D123",
          text: "hello",
          fetchImpl: async () =>
            jsonResponse({ ok: false, error: "internal_error" }, status),
        }),
      ).rejects.toMatchObject({
        name: "SlackApiError",
        httpStatus: status,
        ambiguousDelivery: true,
        confirmedNotSent: false,
      });
    }
  });

  it("pauses non-idempotent sends on proxy HTML or JSON without ok", async () => {
    for (const response of [
      new Response("<html>bad gateway</html>", { status: 502 }),
      jsonResponse({ proxy: "did not return Slack envelope" }, 502),
      jsonResponse({ message: "bad gateway" }, 500),
    ]) {
      await expect(
        postSlackMessage({
          botToken: BOT_TOKEN,
          channel: "D123",
          text: "hello",
          fetchImpl: async () => response,
        }),
      ).rejects.toMatchObject({
        name: "SlackApiError",
        ambiguousDelivery: true,
        confirmedNotSent: false,
      });
    }
  });

  it("stops a 429 retry when disarming the physical-send intent conflicts", async () => {
    await expect(
      postSlackMessage({
        botToken: BOT_TOKEN,
        channel: "D123",
        text: "hello",
        fetchImpl: async () =>
          jsonResponse({ ok: true, error: "rate_limited" }, 429, {
            "retry-after": "1",
          }),
        disarmPhysicalSend: async () => "conflict",
      }),
    ).rejects.toMatchObject({
      name: "SlackApiError",
      intentCasConflict: true,
      confirmedNotSent: true,
    });
  });

  it("preserves structured App Token diagnostics in connection tests", async () => {
    let calls = 0;
    const result = await testSlackConnection(
      { app_token: APP_TOKEN, bot_token: BOT_TOKEN },
      undefined,
      {
        fetchImpl: async () => {
          calls += 1;
          return calls === 1
            ? jsonResponse({
                ok: true,
                user_id: "UBOT",
                user: "mock-bot",
                team: "Mock",
              })
            : jsonResponse({ ok: false, error: "missing_scope" });
        },
      },
    );
    expect(result).toMatchObject({
      ok: false,
      errorCode: "SLACK_MISSING_SCOPE",
      message: expect.stringContaining("connections:write"),
    });
  });

  it("checks binding authorization before DM lookup and media upload", async () => {
    let calls = 0;
    const beforeAttempt = async () => false;
    await expect(
      postSlackMessage({
        botToken: BOT_TOKEN,
        channel: "D123",
        text: "hello",
        beforeAttempt,
        fetchImpl: async () => {
          calls += 1;
          return jsonResponse({ ok: true });
        },
      }),
    ).rejects.toMatchObject({ confirmedNotSent: true });
    expect(calls).toBe(0);
    const media = await sendSlackOutboundMedia({
      botToken: BOT_TOKEN,
      channel: "D123",
      bytes: new Uint8Array([1, 2, 3]),
      filename: "mock.txt",
      beforeAttempt,
      fetchImpl: async () => {
        calls += 1;
        return jsonResponse({
          ok: true,
          upload_url: "https://files.slack.com/upload/mock",
          file_id: "F123",
        });
      },
    });
    expect(media).toMatchObject({
      ok: false,
      confirmedNotSent: true,
      errorCode: "SLACK_MEDIA_UPLOAD_FAILED",
    });
    expect(calls).toBe(0);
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

  it("treats a top-level link_disabled disconnect as permanent and closes once", async () => {
    let socket: SlackTestSocket | undefined;
    let fatalCalls = 0;
    const controller = new AbortController();
    const client = new SlackSocketClient({
      bindingId: "binding_mock",
      appToken: APP_TOKEN,
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl: async () =>
        jsonResponse({ ok: true, url: "wss://wss-primary.slack.com/socket" }),
      webSocketFactory: () => {
        socket = new SlackTestSocket();
        return socket;
      },
      onEnvelope: () => undefined,
      onFatalError: async () => {
        fatalCalls += 1;
        controller.abort();
      },
    });
    const running = client.start(controller.signal);
    await waitForCondition(() => socket !== undefined);
    socket?.open();
    socket?.emit({ type: "disconnect", reason: "link_disabled" });
    await running;
    expect(fatalCalls).toBe(1);
    expect(socket?.sent).toHaveLength(0);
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

  it("classifies streamed oversized non-idempotent responses by HTTP class", async () => {
    const oversizedResponse = (status: number): Response =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(4 * 1024 * 1024 + 1));
            controller.close();
          },
        }),
        { status },
      );

    for (const status of [500, 502]) {
      await expect(
        postSlackMessage({
          botToken: BOT_TOKEN,
          channel: "D123",
          text: "oversized response",
          fetchImpl: async () => oversizedResponse(status),
        }),
      ).rejects.toMatchObject({
        ambiguousDelivery: true,
        confirmedNotSent: false,
      });
    }
    await expect(
      postSlackMessage({
        botToken: BOT_TOKEN,
        channel: "D123",
        text: "oversized response",
        fetchImpl: async () => oversizedResponse(400),
      }),
    ).rejects.toMatchObject({
      ambiguousDelivery: false,
      confirmedNotSent: true,
    });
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

  it("marks media completeUploadExternal HTTP 429 ambiguous without disarming or retrying", async () => {
    let calls = 0;
    let disarmCalls = 0;
    let rateLimitedSec: number | undefined;
    const result = await sendSlackOutboundMedia({
      botToken: BOT_TOKEN,
      channel: "D123",
      bytes: new Uint8Array([1, 2, 3]),
      filename: "mock.txt",
      disarmPhysicalSend: async () => {
        disarmCalls += 1;
        return "conflict";
      },
      onRateLimit: (retryAfterSec) => {
        rateLimitedSec = retryAfterSec;
      },
      fetchImpl: async (input) => {
        calls += 1;
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith("files.getUploadURLExternal"))
          return jsonResponse({
            ok: true,
            upload_url: "https://files.slack.com/upload/mock",
            file_id: "F123",
          });
        if (url.includes("files.slack.com/upload")) return new Response(null);
        return jsonResponse({ ok: true }, 429, { "retry-after": "1" });
      },
    });
    expect(disarmCalls).toBe(0);
    expect(rateLimitedSec).toBe(1);
    expect(result).toMatchObject({
      ok: false,
      ambiguousDelivery: true,
      retryable: false,
      confirmedNotSent: false,
      errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
      cooldownSec: 1,
    });
    expect(calls).toBe(3);
  });
});

describe("Slack Round 2 card and retry hardening", () => {
  function createCardAdapter(options: {
    readonly pendingCard: PendingCardState;
    readonly activeRef?: Record<string, unknown>;
    readonly fetchImpl?: typeof fetch;
  }): SlackAdapter {
    return new SlackAdapter({
      bindingId: "binding_mock",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialPendingCard: options.pendingCard,
      ...(options.activeRef
        ? { initialState: { active_card_ref: options.activeRef } }
        : {}),
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl: options.fetchImpl,
      sleepImpl: async () => undefined,
    });
  }

  it("stores a deferred card receipt and activates it only after sync", async () => {
    const first = approvalCard();
    const second: PendingCardState = {
      ...first,
      decisionId: "decision_second_slack",
      version: 3,
      title: "Second card",
    };
    const adapter = createCardAdapter({
      pendingCard: first,
      fetchImpl: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith("/api/conversations.open"))
          return jsonResponse({ ok: true, channel: { id: "DOWNER" } });
        return jsonResponse({ ok: true, ts: "1710000000.200" });
      },
    });
    const outcome = await adapter.sendCard({
      state: second,
      signal: new AbortController().signal,
      deferActivation: true,
    } as never);
    expect(outcome.ok).toBe(true);
    expect(adapter.getPendingCardStatePatch(second)).toBeUndefined();
    adapter.syncPendingCard(second);
    expect(adapter.getPendingCardStatePatch(second)).toMatchObject({
      active_card_ref: {
        decisionId: second.decisionId,
        messageId: "1710000000.200",
        version: second.version,
      },
    });
  });

  it("hydrates a sent-question WAL active ref before activating the recovered card", async () => {
    const first = {
      kind: "question" as const,
      decisionId: "decision_wal_slack",
      version: 2,
      title: "Choose",
      currentIndex: 0,
      answers: {},
      questions: [
        {
          id: "first",
          prompt: "First",
          input: "radio" as const,
          options: [{ id: "one", label: "One" }],
        },
        {
          id: "second",
          prompt: "Second",
          input: "radio" as const,
          options: [{ id: "two", label: "Two" }],
        },
      ],
    } satisfies PendingCardState;
    const next = { ...first, currentIndex: 1, answers: { first: "one" } };
    const activeCardRef = {
      tag: slackCardDecisionTag(first.decisionId),
      decisionId: first.decisionId,
      kind: "question" as const,
      version: first.version,
      stepIndex: 1,
      messageId: "1710000000.500",
      channel: "DOWNER",
      selectedCheckboxes: [],
      selectionRevision: 0,
    };
    const adapter = createCardAdapter({
      pendingCard: first,
      activeRef: {
        ...activeCardRef,
        stepIndex: 0,
        messageId: "1710000000.400",
      },
    });
    const wal = {
      phase: "sent_question" as const,
      decisionId: first.decisionId,
      version: first.version,
      stepIndex: 1,
      questionIndex: 1,
      sourceExternalId: "slack-wal-source",
      sentChunks: 1,
      cardSent: true,
      roomId: "room_slack",
      roomSeq: 4,
      messageId: activeCardRef.messageId,
      sentMessageId: activeCardRef.messageId,
      sendPatch: { active_card_ref: activeCardRef },
      nextState: next,
    };
    const runner: PendingCardReplyRunner = {
      bindingId: "binding_mock",
      adapter,
      roomId: "room_slack",
      persistedOutboundRoomId: "room_slack",
      outboundRoomEpoch: 0,
      anotherMeActorId: "another-me",
      humanActorId: "human",
      outboundSeq: 4,
      pendingCard: first,
      pendingQuestionDelivery: wal,
    };
    const reports: InternalIMChannelStatusReport[] = [];
    const result = await reconcilePendingQuestionDeliveryCommit(runner, {
      teamHub: {
        reportStatus: async (
          _bindingId: string,
          report: InternalIMChannelStatusReport,
        ) => {
          reports.push(report);
          return true;
        },
      } as never,
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      rememberHandledCard: () => undefined,
      sendNotice: async () => undefined,
      setTypingBestEffort: () => undefined,
      onBindingRevoked: () => undefined,
    });
    expect(result).toBe("committed");
    expect(reports[0]).toMatchObject({
      adapter_state_patch: { active_card_ref: activeCardRef },
    });
    expect(runner.initialActiveCardRef).toMatchObject(activeCardRef);
    expect(adapter.getPendingCardStatePatch(next)).toMatchObject({
      active_card_ref: {
        decisionId: activeCardRef.decisionId,
        messageId: activeCardRef.messageId,
        stepIndex: activeCardRef.stepIndex,
      },
    });
  });

  it("hydrates a persisted checkbox redraw marker and clears it after update", async () => {
    const pending = checkboxCard();
    const ref = {
      tag: slackCardDecisionTag(pending.decisionId),
      decisionId: pending.decisionId,
      kind: "question",
      version: pending.version,
      stepIndex: 0,
      messageId: "1710000000.300",
      channel: "DOWNER",
      selectedCheckboxes: [1],
      selectionRevision: 1,
    };
    let updates = 0;
    let markerCleared = false;
    const adapter = new SlackAdapter({
      bindingId: "binding_mock",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialPendingCard: pending,
      initialState: {
        active_card_ref: ref,
        pending_card_redraw: {
          messageId: ref.messageId,
          channel: ref.channel,
          selectionRevision: ref.selectionRevision,
        },
      },
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.includes("chat.update")) updates += 1;
        return jsonResponse({ ok: true, ts: ref.messageId });
      },
    });
    const controller = new AbortController();
    const context: AdapterRunContext = {
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async (update) => {
        if (update.adapterStatePatch?.pending_card_redraw === null)
          markerCleared = true;
        return true;
      },
    };
    const running = adapter.start(context);
    await waitForCondition(() => updates === 1);
    await waitForCondition(() => markerCleared);
    controller.abort();
    await running;
  });

  it("keeps a newer redraw marker when an older chat.update completes", async () => {
    const pending = checkboxCard();
    const ref = {
      tag: slackCardDecisionTag(pending.decisionId),
      decisionId: pending.decisionId,
      kind: "question" as const,
      version: pending.version,
      stepIndex: 0,
      messageId: "1710000000.350",
      channel: "DOWNER",
      selectedCheckboxes: [0],
      selectionRevision: 1,
    };
    let updates = 0;
    let statusCalls = 0;
    let raced = false;
    const adapter = new SlackAdapter({
      bindingId: "binding_mock",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialPendingCard: pending,
      initialState: {
        active_card_ref: ref,
        pending_card_redraw: {
          messageId: ref.messageId,
          channel: ref.channel,
          decisionId: ref.decisionId,
          kind: ref.kind,
          version: ref.version,
          stepIndex: ref.stepIndex,
          selectionRevision: ref.selectionRevision,
        },
      },
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl: async () => {
        updates += 1;
        return jsonResponse({ ok: true, ts: ref.messageId });
      },
    });
    const nextRef = {
      ...ref,
      selectionRevision: 2,
      selectedCheckboxes: [0, 1],
    };
    const controller = new AbortController();
    const context: AdapterRunContext = {
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async (update) => {
        if (update.adapterStatePatch?.pending_card_redraw !== null) return true;
        statusCalls += 1;
        if (!raced) {
          raced = true;
          adapter.syncAdapterCardState({
            active_card_ref: nextRef,
            pending_card_redraw: {
              messageId: nextRef.messageId,
              channel: nextRef.channel,
              decisionId: nextRef.decisionId,
              kind: nextRef.kind,
              version: nextRef.version,
              stepIndex: nextRef.stepIndex,
              selectionRevision: nextRef.selectionRevision,
            },
          });
          controller.abort();
        }
        return true;
      },
    };
    const running = adapter.start(context);
    await waitForCondition(() => updates >= 1);
    await waitForCondition(() => updates >= 1 && statusCalls >= 1);
    expect(raced).toBe(true);
    controller.abort();
    await running;
  });

  it("accepts same-card checkbox double clicks and an immediate old-revision submit", async () => {
    const pending = checkboxCard();
    const messageId = "1710000000.400";
    const channel = "DOWNER";
    const ref = {
      tag: slackCardDecisionTag(pending.decisionId),
      decisionId: pending.decisionId,
      kind: "question" as const,
      version: pending.version,
      stepIndex: 0,
      messageId,
      channel,
      selectedCheckboxes: [],
      selectionRevision: 0,
    };
    const socket = new SlackTestSocket();
    let statusWrites = 0;
    const submittedAnswers: string[] = [];
    const adapter = new SlackAdapter({
      bindingId: "binding_mock",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialPendingCard: pending,
      initialState: { active_card_ref: ref, dm_channel_id: channel },
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        return url.endsWith("apps.connections.open")
          ? jsonResponse({
              ok: true,
              url: "wss://wss-primary.slack.com/socket",
            })
          : jsonResponse({ ok: true, ts: messageId });
      },
      webSocketFactory: () => socket,
      sleepImpl: async () => undefined,
    });
    const controller = new AbortController();
    const action = (value: string, envelopeId: string) => ({
      type: "interactive",
      envelope_id: envelopeId,
      payload: {
        type: "block_actions",
        user: { id: "UOWNER" },
        channel: { id: channel },
        message: { ts: messageId },
        actions: [{ action_id: value, action_ts: envelopeId }],
      },
    });
    const context: AdapterRunContext = {
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async () => {
        statusWrites += 1;
        return true;
      },
      onCardAction: async ({ answerText }) => {
        submittedAnswers.push(answerText);
        return "submitted";
      },
    };
    const running = adapter.start(context);
    await waitForCondition(() => socket?.onmessage != null);
    socket.open();
    const tag = slackCardDecisionTag(pending.decisionId);
    socket.emit(action(`qt:${tag}:2:0:0:0`, "a1"));
    socket.emit(action(`qt:${tag}:2:0:1:0`, "a2"));
    await waitForCondition(() => statusWrites >= 3);
    socket.emit(action(`qs:${tag}:2:0:0`, "submit"));
    await waitForCondition(() => submittedAnswers.length === 1);
    expect(submittedAnswers).toEqual(["1,2"]);
    controller.abort();
    await running;
  });

  it("rejects a queued old callback after the pending card advances", async () => {
    const first = checkboxCard();
    const next = {
      ...first,
      currentIndex: 1,
      questions: [
        ...first.questions,
        {
          id: "next",
          prompt: "Choose more items",
          input: "checkbox" as const,
          options: [
            { id: "c", label: "C" },
            { id: "d", label: "D" },
          ],
        },
      ],
    } satisfies PendingCardState;
    const messageId = "1710000000.425";
    const channel = "DOWNER";
    const ref = {
      tag: slackCardDecisionTag(first.decisionId),
      decisionId: first.decisionId,
      kind: "question" as const,
      version: first.version,
      stepIndex: 0,
      messageId,
      channel,
      selectedCheckboxes: [],
      selectionRevision: 0,
    };
    const socket = new SlackTestSocket();
    let submitStarted = false;
    let releaseSubmit!: (result: "submitted") => void;
    let cardStatusWrites = 0;
    const adapter = new SlackAdapter({
      bindingId: "binding_mock",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialPendingCard: first,
      initialState: { active_card_ref: ref, dm_channel_id: channel },
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        return url.endsWith("apps.connections.open")
          ? jsonResponse({
              ok: true,
              url: "wss://wss-primary.slack.com/socket",
            })
          : jsonResponse({ ok: true, ts: messageId });
      },
      webSocketFactory: () => socket,
      sleepImpl: async () => undefined,
    });
    const controller = new AbortController();
    const action = (value: string, envelopeId: string) => ({
      type: "interactive",
      envelope_id: envelopeId,
      payload: {
        type: "block_actions",
        user: { id: "UOWNER" },
        channel: { id: channel },
        message: { ts: messageId },
        actions: [{ action_id: value, action_ts: envelopeId }],
      },
    });
    const context: AdapterRunContext = {
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async (update) => {
        if (update.adapterStatePatch?.active_card_ref) cardStatusWrites += 1;
        return true;
      },
      onCardAction: async () => {
        submitStarted = true;
        return new Promise<"submitted">((resolve) => {
          releaseSubmit = resolve;
        });
      },
    };
    const running = adapter.start(context);
    await waitForCondition(() => socket.onmessage != null);
    socket.open();
    const tag = slackCardDecisionTag(first.decisionId);
    socket.emit(action(`qs:${tag}:2:0:0`, "submit-old"));
    await waitForCondition(() => submitStarted);
    socket.emit(action(`qt:${tag}:2:0:0:0`, "toggle-old"));
    adapter.syncPendingCard(next);
    releaseSubmit("submitted");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cardStatusWrites).toBe(0);
    expect(adapter.getPendingCardStatePatch(next)).toMatchObject({
      active_card_ref: {
        decisionId: first.decisionId,
        stepIndex: 1,
        selectedCheckboxes: [],
        selectionRevision: 0,
      },
    });
    controller.abort();
    await running;
  });

  it("does not requeue an aborted old chat.update over a newer checkbox revision", async () => {
    const pending = checkboxCard();
    const messageId = "1710000000.450";
    const channel = "DOWNER";
    const ref = {
      tag: slackCardDecisionTag(pending.decisionId),
      decisionId: pending.decisionId,
      kind: "question" as const,
      version: pending.version,
      stepIndex: 0,
      messageId,
      channel,
      selectedCheckboxes: [],
      selectionRevision: 0,
    };
    const socket = new SlackTestSocket();
    const updateBodies: Record<string, unknown>[] = [];
    let firstUpdateStarted = false;
    let statusWrites = 0;
    const adapter = new SlackAdapter({
      bindingId: "binding_mock",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialPendingCard: pending,
      initialState: { active_card_ref: ref, dm_channel_id: channel },
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl: async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (!url.includes("chat.update"))
          return jsonResponse({
            ok: true,
            url: "wss://wss-primary.slack.com/socket",
          });
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        updateBodies.push(body);
        if (updateBodies.length === 1) {
          firstUpdateStarted = true;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new Error("old update aborted")),
            );
          });
        }
        return jsonResponse({ ok: true });
      },
      webSocketFactory: () => socket,
      sleepImpl: async () => undefined,
    });
    const controller = new AbortController();
    const action = (value: string, envelopeId: string) => ({
      type: "interactive",
      envelope_id: envelopeId,
      payload: {
        type: "block_actions",
        user: { id: "UOWNER" },
        channel: { id: channel },
        message: { ts: messageId },
        actions: [{ action_id: value, action_ts: envelopeId }],
      },
    });
    const context: AdapterRunContext = {
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async () => {
        statusWrites += 1;
        return true;
      },
    };
    const running = adapter.start(context);
    await waitForCondition(() => socket.onmessage != null);
    socket.open();
    const tag = slackCardDecisionTag(pending.decisionId);
    socket.emit(action(`qt:${tag}:2:0:0:0`, "a1"));
    await waitForCondition(() => firstUpdateStarted && statusWrites >= 2);
    socket.emit(action(`qt:${tag}:2:0:1:0`, "a2"));
    await waitForCondition(() => updateBodies.length >= 2);
    expect(updateBodies.at(-1)?.blocks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          elements: expect.arrayContaining([
            expect.objectContaining({
              text: expect.objectContaining({
                text: expect.stringContaining("✓ 2."),
              }),
            }),
          ]),
        }),
      ]),
    );
    controller.abort();
    await running;
  });
});

describe("Slack outbound media 429 WAL disarm and cooldown sync (Issue #1919)", () => {
  function requestUrl(input: RequestInfo | URL): string {
    return typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  }

  function createMediaAdapter(fetchImpl: typeof fetch): SlackAdapter {
    return new SlackAdapter({
      bindingId: "binding_mock",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialState: { dm_channel_id: "DOWNER" },
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl,
      sleepImpl: async () => undefined,
    });
  }

  function createRunner(adapter: SlackAdapter): OutboundRunnerState {
    return {
      bindingId: "binding_mock",
      adapter,
      roomId: "room_slack",
      anotherMeActorId: "another-me",
      humanActorId: "human",
      outboundSeq: 1,
      pendingCard: undefined,
    };
  }

  it("disarms armed WAL intent and syncs Retry-After cooldown on files.upload 429", async () => {
    let beforePhysicalSendCalls = 0;
    let disarmCalls = 0;
    let uploadCalls = 0;
    let getUrlCalls = 0;
    const adapter = createMediaAdapter(async (input) => {
      const url = requestUrl(input);
      if (url.endsWith("files.getUploadURLExternal")) {
        getUrlCalls += 1;
        return jsonResponse({
          ok: true,
          upload_url: "https://files.slack.com/upload/mock",
          file_id: "F123",
        });
      }
      if (url.includes("files.slack.com/upload")) {
        uploadCalls += 1;
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "25" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const outcome = await adapter.sendMedia({
      filename: "report.pdf",
      mediaType: "application/pdf",
      bytes: new Uint8Array([1, 2, 3]),
      roomSeq: 1,
      beforePhysicalSend: async () => {
        beforePhysicalSendCalls += 1;
        return true;
      },
      disarmPhysicalSend: async () => {
        disarmCalls += 1;
        return "disarmed";
      },
    });

    expect(beforePhysicalSendCalls).toBe(1);
    expect(disarmCalls).toBe(1);
    expect(getUrlCalls).toBe(1);
    expect(uploadCalls).toBe(1);
    expect(outcome).toMatchObject({
      ok: false,
      retryable: true,
      confirmedNotSent: true,
      ambiguousDelivery: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 25,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.cooldownUntil).toBeTruthy();
      expect(shouldPauseOnSendFailure(outcome)).toBe(true);
    }

    const preflight = adapter.canSend();
    expect(preflight).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });
    if (!preflight.ok) {
      expect(preflight.cooldownSec).toBeGreaterThanOrEqual(24);
      expect(preflight.cooldownSec).toBeLessThanOrEqual(25);
    }
  });

  it("blocks sendMediaWithRetry second attempt via cooldown and preserves pause semantics after files.upload 429", async () => {
    let beforePhysicalSendCalls = 0;
    let disarmCalls = 0;
    let getUrlCalls = 0;
    let uploadCalls = 0;
    const adapter = createMediaAdapter(async (input) => {
      const url = requestUrl(input);
      if (url.endsWith("files.getUploadURLExternal")) {
        getUrlCalls += 1;
        return jsonResponse({
          ok: true,
          upload_url: "https://files.slack.com/upload/mock",
          file_id: "F123",
        });
      }
      if (url.includes("files.slack.com/upload")) {
        uploadCalls += 1;
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "20" },
        });
      }
      throw new Error(`unexpected fetch: ${url}`);
    });

    const outcome = await sendMediaWithRetry(
      createRunner(adapter),
      {
        filename: "report.pdf",
        mediaType: "application/pdf",
        bytes: new Uint8Array([1, 2, 3]),
        roomSeq: 1,
      },
      undefined,
      async () => {
        beforePhysicalSendCalls += 1;
        return true;
      },
      async () => {
        disarmCalls += 1;
        return "disarmed";
      },
    );

    expect(beforePhysicalSendCalls).toBe(1);
    expect(disarmCalls).toBe(1);
    expect(getUrlCalls).toBe(1);
    expect(uploadCalls).toBe(1);
    expect(outcome).toMatchObject({
      ok: false,
      confirmedNotSent: true,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });
    if (!outcome.ok) {
      expect(outcome.cooldownSec).toBeGreaterThanOrEqual(19);
      expect(outcome.cooldownSec).toBeLessThanOrEqual(20);
      expect(shouldPauseOnSendFailure(outcome)).toBe(true);
    }
    expect(adapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });
  });

  it("applies bounded fallback cooldown when files.upload 429 omits or sends extreme Retry-After", async () => {
    const cases: readonly {
      readonly label: string;
      readonly headers?: HeadersInit;
      readonly expectedCooldownSec: number;
    }[] = [
      { label: "missing header", expectedCooldownSec: 15 },
      {
        label: "invalid header",
        headers: { "retry-after": "not-a-number" },
        expectedCooldownSec: 15,
      },
      {
        label: "zero header",
        headers: { "retry-after": "0" },
        expectedCooldownSec: 1,
      },
      {
        label: "over-cap header",
        headers: { "retry-after": "180" },
        expectedCooldownSec: 60,
      },
    ];

    for (const testCase of cases) {
      let disarmCalls = 0;
      const adapter = createMediaAdapter(async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("files.getUploadURLExternal"))
          return jsonResponse({
            ok: true,
            upload_url: "https://files.slack.com/upload/mock",
            file_id: "F123",
          });
        return new Response("rate limited", {
          status: 429,
          ...(testCase.headers ? { headers: testCase.headers } : {}),
        });
      });

      const outcome = await adapter.sendMedia({
        filename: `${testCase.label}.bin`,
        bytes: new Uint8Array([1, 2]),
        roomSeq: 1,
        beforePhysicalSend: async () => true,
        disarmPhysicalSend: async () => {
          disarmCalls += 1;
          return "disarmed";
        },
      });

      expect(disarmCalls, testCase.label).toBe(1);
      expect(outcome, testCase.label).toMatchObject({
        ok: false,
        retryable: true,
        confirmedNotSent: true,
        errorCode: "SLACK_RATE_LIMITED",
        runtimeStatus: "cooldown",
        cooldownSec: testCase.expectedCooldownSec,
      });
      const preflight = adapter.canSend();
      expect(preflight, testCase.label).toMatchObject({
        ok: false,
        errorCode: "SLACK_RATE_LIMITED",
        runtimeStatus: "cooldown",
      });
      if (!preflight.ok) {
        expect(preflight.cooldownSec, testCase.label).toBeGreaterThanOrEqual(
          Math.max(1, testCase.expectedCooldownSec - 1),
        );
        expect(preflight.cooldownSec, testCase.label).toBeLessThanOrEqual(
          testCase.expectedCooldownSec,
        );
      }
    }
  });

  it("does not shorten an existing longer cooldown on files.upload or sendText 429", async () => {
    const adapter = createMediaAdapter(async (input) => {
      const url = requestUrl(input);
      if (url.endsWith("files.getUploadURLExternal"))
        return jsonResponse({
          ok: true,
          upload_url: "https://files.slack.com/upload/mock",
          file_id: "F123",
        });
      // Simulate a longer cooldown recorded while the upload was in flight.
      adapter.syncRateLimitUntil(Date.now() + 50_000);
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "5" },
      });
    });

    const outcome = await adapter.sendMedia({
      filename: "report.pdf",
      bytes: new Uint8Array([1, 2]),
      roomSeq: 1,
      beforePhysicalSend: async () => true,
      disarmPhysicalSend: async () => "disarmed",
    });

    expect(outcome).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });
    if (!outcome.ok) {
      expect(outcome.cooldownSec).toBeGreaterThanOrEqual(48);
    }
    const preflight = adapter.canSend();
    expect(preflight.ok).toBe(false);
    if (!preflight.ok) {
      expect(preflight.cooldownSec).toBeGreaterThanOrEqual(48);
    }

    const textAdapter = createMediaAdapter(async () => {
      textAdapter.syncRateLimitUntil(Date.now() + 45_000);
      return jsonResponse({ ok: false, error: "ratelimited" }, 429, {
        "retry-after": "3",
      });
    });
    const textOutcome = await textAdapter.sendText({
      text: "hello",
      roomSeq: 1,
      beforePhysicalSend: async () => true,
      disarmPhysicalSend: async () => "disarmed",
    });
    expect(textOutcome).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });
    const textPreflight = textAdapter.canSend();
    expect(textPreflight.ok).toBe(false);
    if (!textPreflight.ok) {
      expect(textPreflight.cooldownSec).toBeGreaterThanOrEqual(43);
    }
  });

  it("propagates intentCasConflict and still records cooldown when files.upload 429 disarm conflicts or throws", async () => {
    const modes: readonly {
      readonly label: string;
      readonly headers?: HeadersInit;
      readonly expectedCooldownSec: number;
      readonly disarm: () => Promise<
        boolean | "disarmed" | "conflict" | "transient_failed"
      >;
    }[] = [
      {
        label: "conflict with Retry-After",
        headers: { "retry-after": "22" },
        expectedCooldownSec: 22,
        disarm: async () => "conflict",
      },
      {
        label: "transient_failed without Retry-After",
        expectedCooldownSec: 15,
        disarm: async () => "transient_failed",
      },
      {
        label: "false return with Retry-After",
        headers: { "retry-after": "10" },
        expectedCooldownSec: 10,
        disarm: async () => false,
      },
      {
        label: "thrown error with Retry-After",
        headers: { "retry-after": "18" },
        expectedCooldownSec: 18,
        disarm: async () => {
          throw new Error("teamhub cas error");
        },
      },
    ];

    for (const mode of modes) {
      let uploadCalls = 0;
      const adapter = createMediaAdapter(async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("files.getUploadURLExternal"))
          return jsonResponse({
            ok: true,
            upload_url: "https://files.slack.com/upload/mock",
            file_id: "F123",
          });
        uploadCalls += 1;
        return new Response("rate limited", {
          status: 429,
          ...(mode.headers ? { headers: mode.headers } : {}),
        });
      });

      const outcome = await sendMediaWithRetry(
        createRunner(adapter),
        {
          filename: "report.pdf",
          bytes: new Uint8Array([1, 2, 3]),
          roomSeq: 1,
        },
        undefined,
        async () => true,
        mode.disarm,
      );

      expect(uploadCalls, mode.label).toBe(1);
      expect(outcome, mode.label).toMatchObject({
        ok: false,
        intentCasConflict: true,
        retryable: false,
        confirmedNotSent: false,
        ambiguousDelivery: false,
      });
      const preflight = adapter.canSend();
      expect(preflight, mode.label).toMatchObject({
        ok: false,
        errorCode: "SLACK_RATE_LIMITED",
        runtimeStatus: "cooldown",
      });
      if (!preflight.ok) {
        expect(preflight.cooldownSec, mode.label).toBeGreaterThanOrEqual(
          Math.max(1, mode.expectedCooldownSec - 1),
        );
        expect(preflight.cooldownSec, mode.label).toBeLessThanOrEqual(
          mode.expectedCooldownSec,
        );
      }
    }
  });

  it("syncs cooldown on files.getUploadURLExternal and files.completeUploadExternal 429", async () => {
    let preSendArmCalls = 0;
    let preSendDisarmCalls = 0;
    const getUrlAdapter = createMediaAdapter(async () =>
      jsonResponse({ ok: false, error: "ratelimited" }, 429, {
        "retry-after": "12",
      }),
    );
    const getUrlOutcome = await getUrlAdapter.sendMedia({
      filename: "doc.txt",
      bytes: new Uint8Array([1]),
      roomSeq: 1,
      beforePhysicalSend: async () => {
        preSendArmCalls += 1;
        return true;
      },
      disarmPhysicalSend: async () => {
        preSendDisarmCalls += 1;
        return "disarmed";
      },
    });
    expect(preSendArmCalls).toBe(0);
    expect(preSendDisarmCalls).toBe(0);
    expect(getUrlOutcome).toMatchObject({
      ok: false,
      retryable: true,
      confirmedNotSent: true,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 12,
    });
    expect(getUrlAdapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });

    let completeDisarmCalls = 0;
    const completeAdapter = createMediaAdapter(async (input) => {
      const url = requestUrl(input);
      if (url.endsWith("files.getUploadURLExternal"))
        return jsonResponse({
          ok: true,
          upload_url: "https://files.slack.com/upload/mock",
          file_id: "F123",
        });
      if (url.includes("files.slack.com/upload")) return new Response(null);
      return jsonResponse({ ok: false, error: "ratelimited" }, 429, {
        "retry-after": "17",
      });
    });
    const completeOutcome = await completeAdapter.sendMedia({
      filename: "doc.txt",
      bytes: new Uint8Array([1]),
      roomSeq: 1,
      beforePhysicalSend: async () => true,
      disarmPhysicalSend: async () => {
        completeDisarmCalls += 1;
        return "disarmed";
      },
    });
    expect(completeDisarmCalls).toBe(0);
    expect(completeOutcome).toMatchObject({
      ok: false,
      retryable: false,
      confirmedNotSent: false,
      ambiguousDelivery: true,
      errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
      cooldownSec: 17,
    });
    const completePreflight = completeAdapter.canSend();
    expect(completePreflight).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });
    if (!completePreflight.ok) {
      expect(completePreflight.cooldownSec).toBeGreaterThanOrEqual(16);
      expect(completePreflight.cooldownSec).toBeLessThanOrEqual(17);
    }
  });

  it("keeps armed WAL intent intact without disarming on ambiguous files.upload 5xx, 408, or transport errors", async () => {
    const failures: readonly {
      readonly label: string;
      readonly respond: () => Promise<Response>;
    }[] = [
      {
        label: "HTTP 500",
        respond: async () => new Response("server error", { status: 500 }),
      },
      {
        label: "HTTP 502",
        respond: async () => new Response("bad gateway", { status: 502 }),
      },
      {
        label: "HTTP 408",
        respond: async () => new Response("request timeout", { status: 408 }),
      },
      {
        label: "transport error",
        respond: async () => {
          throw new Error("socket hang up");
        },
      },
    ];

    for (const failure of failures) {
      let armedCalls = 0;
      let disarmCalls = 0;
      let uploadCalls = 0;
      const adapter = createMediaAdapter(async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("files.getUploadURLExternal"))
          return jsonResponse({
            ok: true,
            upload_url: "https://files.slack.com/upload/mock",
            file_id: "F123",
          });
        uploadCalls += 1;
        return failure.respond();
      });

      const outcome = await sendMediaWithRetry(
        createRunner(adapter),
        {
          filename: "report.pdf",
          bytes: new Uint8Array([1, 2, 3]),
          roomSeq: 1,
        },
        undefined,
        async () => {
          armedCalls += 1;
          return true;
        },
        async () => {
          disarmCalls += 1;
          return "disarmed";
        },
      );

      expect(armedCalls, failure.label).toBe(1);
      expect(disarmCalls, failure.label).toBe(0);
      expect(uploadCalls, failure.label).toBe(1);
      expect(outcome, failure.label).toMatchObject({
        ok: false,
        ambiguousDelivery: true,
        confirmedNotSent: false,
        retryable: false,
        errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
      });
      expect(adapter.canSend(), failure.label).toEqual({ ok: true });
    }
  });

  it("populates fallback retryAfterSec on SlackApiError for headerless HTTP 429", async () => {
    await expect(
      postSlackMessage({
        botToken: BOT_TOKEN,
        channel: "D123",
        text: "hello",
        fetchImpl: async () =>
          jsonResponse({ ok: false, error: "ratelimited" }, 429),
      }),
    ).rejects.toMatchObject({
      name: "SlackApiError",
      httpStatus: 429,
      retryAfterSec: 15,
      confirmedNotSent: true,
    });

    let disarmCalls = 0;
    const httpDate = new Date(Date.now() + 30_000).toUTCString();
    const dateAdapter = createMediaAdapter(async (input) => {
      const url = requestUrl(input);
      if (url.endsWith("files.getUploadURLExternal"))
        return jsonResponse({
          ok: true,
          upload_url: "https://files.slack.com/upload/mock",
          file_id: "F123",
        });
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": httpDate },
      });
    });
    const dateOutcome = await dateAdapter.sendMedia({
      filename: "http-date.bin",
      bytes: new Uint8Array([1]),
      roomSeq: 1,
      beforePhysicalSend: async () => true,
      disarmPhysicalSend: async () => {
        disarmCalls += 1;
        return "disarmed";
      },
    });
    expect(disarmCalls).toBe(1);
    expect(dateOutcome).toMatchObject({
      ok: false,
      retryable: true,
      confirmedNotSent: true,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });
    if (!dateOutcome.ok) {
      expect(dateOutcome.cooldownSec).toBeGreaterThanOrEqual(28);
      expect(dateOutcome.cooldownSec).toBeLessThanOrEqual(31);
    }
  });
});

describe("Slack outbound media Round 1 adversarial WAL and cooldown closure (PR #1968)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function requestUrl(input: RequestInfo | URL): string {
    return typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  }

  interface SlackDeliveryHarness {
    readonly adapter: SlackAdapter;
    readonly runner: OutboundRunnerState;
    readonly ctx: OutboundDeliveryContext;
    readonly reports: InternalIMChannelStatusReport[];
    readonly scheduledRetries: number[];
    readonly db: {
      adapterState: Record<string, unknown>;
      roomId: string;
      roomSeq: number;
      roomEpoch: number;
      runtimeStatus: InternalIMChannelBinding["runtime_status"];
      runtimeErrorCode: string | undefined;
      cooldownUntil: string | undefined;
    };
  }

  function createSlackDeliveryHarness(options: {
    readonly fetchImpl: typeof fetch;
    readonly onReportStatus?: (
      report: InternalIMChannelStatusReport,
      db: SlackDeliveryHarness["db"],
    ) => StatusReportOutcome | undefined;
  }): SlackDeliveryHarness {
    const db: SlackDeliveryHarness["db"] = {
      adapterState: { dm_channel_id: "DOWNER" },
      roomId: "room_slack",
      roomSeq: 0,
      roomEpoch: 1,
      runtimeStatus: "connected",
      runtimeErrorCode: undefined,
      cooldownUntil: undefined,
    };
    const reports: InternalIMChannelStatusReport[] = [];
    const scheduledRetries: number[] = [];

    const makeBinding = (): InternalIMChannelBinding => ({
      id: "binding_slack",
      tenant_id: "ten_1",
      account_id: "acc_1",
      human_actor_id: "human_1",
      provider: "slack",
      enabled: true,
      credentials: { app_token: APP_TOKEN, bot_token: BOT_TOKEN },
      config: { remote_user_id: "UOWNER" },
      adapter_state: structuredClone(db.adapterState),
      another_me_actor_id: "another_me_1",
      another_me_room_id: db.roomId,
      outbound_room_id: db.roomId,
      outbound_room_seq: db.roomSeq,
      outbound_room_epoch: db.roomEpoch,
      runtime_status: db.runtimeStatus,
      ...(db.runtimeErrorCode
        ? { runtime_error_code: db.runtimeErrorCode }
        : {}),
      ...(db.cooldownUntil ? { cooldown_until: db.cooldownUntil } : {}),
    });

    const applyReport = (
      report: InternalIMChannelStatusReport,
    ): StatusReportOutcome => {
      reports.push(structuredClone(report));
      const override = options.onReportStatus?.(report, db);
      if (override) return override;
      const existingProgress = parseOutboundEventProgress(
        db.adapterState.outbound_progress,
      );
      if (
        report.expected_outbound_intent_id !== undefined &&
        existingProgress?.inFlightIntent?.intentId !==
          report.expected_outbound_intent_id
      ) {
        return { ok: false, reason: "conflict", status: 409 };
      }
      if (report.adapter_state_patch) {
        for (const [k, v] of Object.entries(report.adapter_state_patch)) {
          if (v === null) delete db.adapterState[k];
          else db.adapterState[k] = structuredClone(v);
        }
      }
      if (report.outbound_room_seq !== undefined) {
        db.roomSeq = Math.max(db.roomSeq, report.outbound_room_seq);
      }
      let runtimeCleared: boolean | undefined;
      if (report.conditional_runtime_clear) {
        const matches =
          db.runtimeStatus === report.expected_runtime_status &&
          (db.runtimeErrorCode ?? "") ===
            (report.expected_runtime_error_code ?? "") &&
          (report.expected_cooldown_absent
            ? db.cooldownUntil === undefined
            : db.cooldownUntil === report.expected_cooldown_until);
        runtimeCleared = matches;
        if (matches) {
          db.runtimeStatus = report.runtime_status ?? "connected";
          if (report.clear_error_code) db.runtimeErrorCode = undefined;
          if (report.clear_cooldown) db.cooldownUntil = undefined;
        }
      } else {
        if (report.runtime_status) db.runtimeStatus = report.runtime_status;
        if (report.clear_error_code) db.runtimeErrorCode = undefined;
        else if (report.runtime_error_code !== undefined)
          db.runtimeErrorCode = report.runtime_error_code;
        if (report.clear_cooldown) db.cooldownUntil = undefined;
        else if (report.cooldown_until !== undefined)
          db.cooldownUntil = report.cooldown_until;
      }
      return {
        ok: true,
        ...(runtimeCleared !== undefined ? { runtimeCleared } : {}),
      };
    };

    const teamHub: ChannelsTeamHubClient = {
      async listEnabledBindings() {
        return [makeBinding()];
      },
      async listEnabledBindingsSnapshot() {
        return { bindings: [makeBinding()], epoch: 1 };
      },
      async verifyBindingActive() {
        return "active";
      },
      async reportStatus(_bindingId, report) {
        return applyReport(report).ok;
      },
      async reportStatusDetailed(_bindingId, report) {
        return applyReport(report);
      },
      async ingestInbound() {
        return { ok: false, status: 500, retryable: false };
      },
      async listOutbound() {
        return {
          room_id: db.roomId,
          another_me_actor_id: "another_me_1",
          human_actor_id: "human_1",
          latest_room_seq: db.roomSeq,
          has_more: false,
          items: [],
        };
      },
      async downloadDocument(_bindingId, documentId) {
        return {
          bytes: new Uint8Array([1, 2, 3, 4]),
          filename: `${documentId}.pdf`,
          mediaType: "application/pdf",
        };
      },
    };

    const adapter = new SlackAdapter({
      bindingId: "binding_slack",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialState: { dm_channel_id: "DOWNER" },
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl: options.fetchImpl,
      sleepImpl: async () => undefined,
    });

    const runner: OutboundRunnerState = {
      bindingId: "binding_slack",
      adapter,
      roomId: db.roomId,
      persistedOutboundRoomId: db.roomId,
      outboundRoomEpoch: db.roomEpoch,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "another_me_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };

    const ctx: OutboundDeliveryContext = {
      teamHub,
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      setTypingBestEffort: () => undefined,
      scheduleRetry: (_r, delayMs) => {
        scheduledRetries.push(delayMs);
      },
    };

    return { adapter, runner, ctx, reports, scheduledRetries, db };
  }

  function makeDocumentEvent(
    roomSeq = 1,
    documentId = "doc_1",
  ): InternalIMChannelOutboundEvent {
    return {
      room_seq: roomSeq,
      event_type: "message_created",
      message_id: `msg_${String(roomSeq)}`,
      author_actor_id: "another_me_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "",
      documents: [
        {
          document_id: documentId,
          filename: `${documentId}.pdf`,
          media_type: "application/pdf",
        },
      ],
    };
  }

  it("P0-1: keeps WAL armed, never reposts after cooldown, and syncs cooldown on completeUploadExternal 429 (with ok:true body)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T02:00:00.000Z"));
    let uploadCalls = 0;
    let completeCalls = 0;
    let postMessageCalls = 0;

    const harness = createSlackDeliveryHarness({
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("files.getUploadURLExternal")) {
          return jsonResponse({
            ok: true,
            upload_url: "https://files.slack.com/upload/mock",
            file_id: "F123",
          });
        }
        if (url.includes("files.slack.com/upload")) {
          uploadCalls += 1;
          return new Response(null, { status: 200 });
        }
        if (url.endsWith("files.completeUploadExternal")) {
          completeCalls += 1;
          return jsonResponse({ ok: true, ts: "1710000000.777" }, 429, {
            "retry-after": "17",
          });
        }
        if (url.endsWith("chat.postMessage")) {
          postMessageCalls += 1;
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    });

    const event = makeDocumentEvent(1, "invoice");
    const first = await deliverChannelEvent(
      harness.runner,
      event,
      harness.ctx,
      "room_slack",
    );
    expect(first).toBe(false);
    expect(uploadCalls).toBe(1);
    expect(completeCalls).toBe(1);
    expect(postMessageCalls).toBe(0);
    expect(harness.db.roomSeq).toBe(0);

    const armedIntentId = parseOutboundEventProgress(
      harness.reports[0]?.adapter_state_patch?.outbound_progress,
    )?.inFlightIntent?.intentId;
    expect(armedIntentId).toBeTruthy();
    expect(harness.reports).toHaveLength(2);
    expect(harness.reports[1]).toMatchObject({
      expected_outbound_intent_id: armedIntentId,
      runtime_error_code: "CHANNEL_AMBIGUOUS_DELIVERY",
    });

    const persisted = parseOutboundEventProgress(
      harness.db.adapterState.outbound_progress,
    );
    expect(persisted?.ambiguousDelivery).toMatchObject({
      stage: "document",
      index: 0,
      errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
    });

    const preflight = harness.adapter.canSend();
    expect(preflight).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 17,
    });

    // Even after the 17s cooldown expires, deliverChannelEvent must NOT re-upload or re-publish.
    vi.advanceTimersByTime(20_000);
    expect(harness.adapter.canSend()).toEqual({ ok: true });
    const afterCooldown = await deliverChannelEvent(
      harness.runner,
      event,
      harness.ctx,
      "room_slack",
    );
    expect(afterCooldown).toBe(false);
    expect(uploadCalls).toBe(1);
    expect(completeCalls).toBe(1);
    expect(postMessageCalls).toBe(0);
    expect(harness.db.roomSeq).toBe(0);
  });

  it("P0-2: treats non-idempotent 503 and 408 with ok:false JSON as ambiguous without retry, disarm, or text fallback", async () => {
    const scenarios: readonly {
      readonly label: string;
      readonly stage: "upload" | "complete";
      readonly status: 503 | 408;
    }[] = [
      { label: "completeUploadExternal 503", stage: "complete", status: 503 },
      { label: "completeUploadExternal 408", stage: "complete", status: 408 },
      { label: "files.upload 503", stage: "upload", status: 503 },
      { label: "files.upload 408", stage: "upload", status: 408 },
    ];

    for (const scenario of scenarios) {
      let getUrlCalls = 0;
      let uploadCalls = 0;
      let completeCalls = 0;
      let postMessageCalls = 0;

      const harness = createSlackDeliveryHarness({
        fetchImpl: async (input) => {
          const url = requestUrl(input);
          if (url.endsWith("files.getUploadURLExternal")) {
            getUrlCalls += 1;
            return jsonResponse({
              ok: true,
              upload_url: "https://files.slack.com/upload/mock",
              file_id: "F123",
            });
          }
          if (url.includes("files.slack.com/upload")) {
            uploadCalls += 1;
            if (scenario.stage === "upload") {
              return jsonResponse(
                { ok: false, error: "internal_error" },
                scenario.status,
              );
            }
            return new Response(null, { status: 200 });
          }
          if (url.endsWith("files.completeUploadExternal")) {
            completeCalls += 1;
            return jsonResponse(
              { ok: false, error: "internal_error" },
              scenario.status,
            );
          }
          if (url.endsWith("chat.postMessage")) {
            postMessageCalls += 1;
            return jsonResponse({ ok: true, ts: "1710000000.999" });
          }
          throw new Error(`unexpected fetch: ${url}`);
        },
      });

      const ok = await deliverChannelEvent(
        harness.runner,
        makeDocumentEvent(1, "spec"),
        harness.ctx,
        "room_slack",
      );
      expect(ok, scenario.label).toBe(false);
      expect(getUrlCalls, scenario.label).toBe(1);
      expect(uploadCalls, scenario.label).toBe(1);
      expect(completeCalls, scenario.label).toBe(
        scenario.stage === "complete" ? 1 : 0,
      );
      expect(postMessageCalls, scenario.label).toBe(0);
      expect(harness.db.roomSeq, scenario.label).toBe(0);

      const armedIntentId = parseOutboundEventProgress(
        harness.reports[0]?.adapter_state_patch?.outbound_progress,
      )?.inFlightIntent?.intentId;
      expect(armedIntentId, scenario.label).toBeTruthy();
      expect(harness.reports, scenario.label).toHaveLength(2);
      expect(harness.reports[1], scenario.label).toMatchObject({
        expected_outbound_intent_id: armedIntentId,
        runtime_error_code: "CHANNEL_AMBIGUOUS_DELIVERY",
      });

      const persisted = parseOutboundEventProgress(
        harness.db.adapterState.outbound_progress,
      );
      expect(persisted?.ambiguousDelivery, scenario.label).toMatchObject({
        stage: "document",
        index: 0,
        errorCode: "CHANNEL_AMBIGUOUS_DELIVERY",
      });
    }
  });

  it("P1-1: honors authoritative 50s cooldown read back on 409 disarm conflict and emits conditional_runtime_clear on normal 429 retry", async () => {
    vi.useFakeTimers();
    const t0 = new Date("2026-12-22T02:10:00.000Z").getTime();
    vi.setSystemTime(t0);

    // Part A: files.upload 429 (5s) + disarm 409 conflict reading back authoritative 50s cooldown.
    let conflictUploadCalls = 0;
    let simulatedConflict = false;
    const conflictHarness = createSlackDeliveryHarness({
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("files.getUploadURLExternal")) {
          return jsonResponse({
            ok: true,
            upload_url: "https://files.slack.com/upload/mock",
            file_id: "F123",
          });
        }
        if (url.includes("files.slack.com/upload")) {
          conflictUploadCalls += 1;
          if (conflictUploadCalls === 1) {
            return new Response("rate limited", {
              status: 429,
              headers: { "retry-after": "5" },
            });
          }
          return new Response(null, { status: 200 });
        }
        if (url.endsWith("files.completeUploadExternal")) {
          return jsonResponse({ ok: true, ts: "1710000000.888" });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      onReportStatus: (report, db) => {
        if (!simulatedConflict && report.expected_outbound_intent_id) {
          simulatedConflict = true;
          delete db.adapterState.outbound_progress;
          db.runtimeStatus = "cooldown";
          db.runtimeErrorCode = "SLACK_RATE_LIMITED";
          db.cooldownUntil = new Date(t0 + 50_000).toISOString();
          return { ok: false, reason: "conflict", status: 409 };
        }
        return undefined;
      },
    });

    const event = makeDocumentEvent(1, "brief");
    expect(
      await deliverChannelEvent(
        conflictHarness.runner,
        event,
        conflictHarness.ctx,
        "room_slack",
      ),
    ).toBe(false);
    expect(conflictUploadCalls).toBe(1);

    // At t0 + 6s (past 5s Retry-After, before 50s authoritative cooldown), must NOT resend.
    vi.advanceTimersByTime(6_000);
    expect(conflictHarness.adapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 44,
    });
    expect(
      await deliverChannelEvent(
        conflictHarness.runner,
        event,
        conflictHarness.ctx,
        "room_slack",
      ),
    ).toBe(false);
    expect(conflictUploadCalls).toBe(1);

    // At t0 + 51s (past authoritative 50s cooldown), retry succeeds and advances watermark.
    vi.advanceTimersByTime(45_000);
    expect(conflictHarness.adapter.canSend()).toEqual({ ok: true });
    expect(
      await deliverChannelEvent(
        conflictHarness.runner,
        event,
        conflictHarness.ctx,
        "room_slack",
      ),
    ).toBe(true);
    expect(conflictUploadCalls).toBe(2);
    expect(conflictHarness.db.roomSeq).toBe(1);

    // Part B: normal 429 retry success carries conditional_runtime_clear.
    const t1 = new Date("2026-12-22T02:20:00.000Z").getTime();
    vi.setSystemTime(t1);
    let normalUploadCalls = 0;
    const normalHarness = createSlackDeliveryHarness({
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("files.getUploadURLExternal")) {
          return jsonResponse({
            ok: true,
            upload_url: "https://files.slack.com/upload/mock",
            file_id: "F123",
          });
        }
        if (url.includes("files.slack.com/upload")) {
          normalUploadCalls += 1;
          if (normalUploadCalls === 1) {
            return new Response("rate limited", {
              status: 429,
              headers: { "retry-after": "5" },
            });
          }
          return new Response(null, { status: 200 });
        }
        if (url.endsWith("files.completeUploadExternal")) {
          return jsonResponse({ ok: true, ts: "1710000000.900" });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
    });

    expect(
      await deliverChannelEvent(
        normalHarness.runner,
        event,
        normalHarness.ctx,
        "room_slack",
      ),
    ).toBe(false);
    expect(normalHarness.db.runtimeStatus).toBe("cooldown");
    expect(normalHarness.db.runtimeErrorCode).toBe("SLACK_RATE_LIMITED");
    expect(normalHarness.db.cooldownUntil).toBe(
      new Date(t1 + 5_000).toISOString(),
    );

    vi.advanceTimersByTime(6_000);
    expect(
      await deliverChannelEvent(
        normalHarness.runner,
        event,
        normalHarness.ctx,
        "room_slack",
      ),
    ).toBe(true);
    expect(normalHarness.db.roomSeq).toBe(1);
    expect(normalHarness.db.runtimeStatus).toBe("connected");
    expect(normalHarness.db.runtimeErrorCode).toBeUndefined();
    expect(normalHarness.db.cooldownUntil).toBeUndefined();

    const finalCommit = normalHarness.reports.at(-1);
    expect(finalCommit).toMatchObject({
      outbound_room_seq: 1,
      runtime_status: "connected",
      clear_error_code: true,
      clear_cooldown: true,
      conditional_runtime_clear: true,
      expected_runtime_status: "cooldown",
      expected_runtime_error_code: "SLACK_RATE_LIMITED",
      expected_cooldown_until: new Date(t1 + 5_000).toISOString(),
    });
  });

  it("P1-2: preserves 429 cooldown on getUploadURLExternal when body stream errors or Content-Length exceeds 4 MiB", async () => {
    const cases: readonly {
      readonly label: string;
      readonly makeResponse: () => Response;
    }[] = [
      {
        label: "errored body stream",
        makeResponse: () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.error(new Error("premature stream close"));
              },
            }),
            { status: 429, headers: { "retry-after": "20" } },
          ),
      },
      {
        label: "Content-Length > 4 MiB",
        makeResponse: () =>
          new Response("rate limited", {
            status: 429,
            headers: {
              "retry-after": "20",
              "content-length": String(5 * 1024 * 1024),
            },
          }),
      },
    ];

    for (const testCase of cases) {
      let postMessageCalls = 0;
      const harness = createSlackDeliveryHarness({
        fetchImpl: async (input) => {
          const url = requestUrl(input);
          if (url.endsWith("files.getUploadURLExternal")) {
            return testCase.makeResponse();
          }
          if (url.endsWith("chat.postMessage")) {
            postMessageCalls += 1;
            return jsonResponse({ ok: true, ts: "1710000000.111" });
          }
          throw new Error(`unexpected fetch: ${url}`);
        },
      });

      const ok = await deliverChannelEvent(
        harness.runner,
        makeDocumentEvent(1, "plan"),
        harness.ctx,
        "room_slack",
      );
      expect(ok, testCase.label).toBe(false);
      expect(postMessageCalls, testCase.label).toBe(0);
      expect(harness.db.roomSeq, testCase.label).toBe(0);
      expect(harness.db.runtimeStatus, testCase.label).toBe("cooldown");
      expect(harness.db.runtimeErrorCode, testCase.label).toBe(
        "SLACK_RATE_LIMITED",
      );
      const preflight = harness.adapter.canSend();
      expect(preflight, testCase.label).toMatchObject({
        ok: false,
        errorCode: "SLACK_RATE_LIMITED",
        runtimeStatus: "cooldown",
      });
      if (!preflight.ok) {
        expect(preflight.cooldownSec, testCase.label).toBeGreaterThanOrEqual(
          19,
        );
        expect(preflight.cooldownSec, testCase.label).toBeLessThanOrEqual(20);
      }
    }
  });

  it("P2-1: syncs cooldown immediately before hanging body.cancel() or hanging disarmPhysicalSend()", async () => {
    // Subcase A: hanging body.cancel() must not block disarm or cooldown.
    let cancelCalled = false;
    let disarmCalls = 0;
    const hangingCancelAdapter = new SlackAdapter({
      bindingId: "binding_slack",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialState: { dm_channel_id: "DOWNER" },
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("files.getUploadURLExternal")) {
          return jsonResponse({
            ok: true,
            upload_url: "https://files.slack.com/upload/mock",
            file_id: "F123",
          });
        }
        return {
          ok: false,
          status: 429,
          headers: new Headers({ "retry-after": "20" }),
          body: {
            cancel: () => {
              cancelCalled = true;
              return new Promise<void>(() => undefined);
            },
          },
        } as unknown as Response;
      },
      sleepImpl: async () => undefined,
    });

    const cancelOutcome = await hangingCancelAdapter.sendMedia({
      filename: "hang.bin",
      bytes: new Uint8Array([1, 2]),
      roomSeq: 1,
      beforePhysicalSend: async () => true,
      disarmPhysicalSend: async () => {
        disarmCalls += 1;
        return "disarmed";
      },
    });
    expect(cancelCalled).toBe(true);
    expect(disarmCalls).toBe(1);
    expect(cancelOutcome).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 20,
    });
    expect(hangingCancelAdapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });

    // Subcase B: while disarmPhysicalSend() is suspended, canSend() and concurrent sendText() are immediately blocked.
    let disarmStarted = false;
    let releaseDisarm!: (result: "disarmed") => void;
    let concurrentTextFetches = 0;
    const hangingDisarmAdapter = new SlackAdapter({
      bindingId: "binding_slack",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialState: { dm_channel_id: "DOWNER" },
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("files.getUploadURLExternal")) {
          return jsonResponse({
            ok: true,
            upload_url: "https://files.slack.com/upload/mock",
            file_id: "F123",
          });
        }
        if (url.includes("files.slack.com/upload")) {
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "20" },
          });
        }
        if (url.endsWith("chat.postMessage")) {
          concurrentTextFetches += 1;
          return jsonResponse({ ok: true, ts: "1710000000.123" });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      sleepImpl: async () => undefined,
    });

    const pendingSend = hangingDisarmAdapter.sendMedia({
      filename: "wait.bin",
      bytes: new Uint8Array([1, 2]),
      roomSeq: 1,
      beforePhysicalSend: async () => true,
      disarmPhysicalSend: () => {
        disarmStarted = true;
        return new Promise<"disarmed">((resolve) => {
          releaseDisarm = resolve;
        });
      },
    });

    await waitForCondition(() => disarmStarted, "disarm did not start");
    expect(hangingDisarmAdapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });
    const concurrentText = await hangingDisarmAdapter.sendText({
      text: "should be blocked immediately",
      roomSeq: 2,
    });
    expect(concurrentText).toMatchObject({
      ok: false,
      retryable: false,
      confirmedNotSent: true,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
    });
    expect(concurrentTextFetches).toBe(0);

    releaseDisarm("disarmed");
    const completedSend = await pendingSend;
    expect(completedSend).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 20,
    });
  });

  it("P2-2: treats non-whitelisted disarmPhysicalSend return values like { ok: false } as intentCasConflict", async () => {
    const invalidReturns: readonly unknown[] = [
      { ok: false },
      { ok: true },
      undefined,
      null,
      "ok",
    ];

    for (const invalidValue of invalidReturns) {
      const adapter = new SlackAdapter({
        bindingId: "binding_slack",
        appToken: APP_TOKEN,
        botToken: BOT_TOKEN,
        remoteUserId: "UOWNER",
        initialState: { dm_channel_id: "DOWNER" },
        logger: createJsonLogger({ service: "slack-test", write: () => {} }),
        fetchImpl: async (input) => {
          const url = requestUrl(input);
          if (url.endsWith("files.getUploadURLExternal")) {
            return jsonResponse({
              ok: true,
              upload_url: "https://files.slack.com/upload/mock",
              file_id: "F123",
            });
          }
          return new Response("rate limited", {
            status: 429,
            headers: { "retry-after": "15" },
          });
        },
        sleepImpl: async () => undefined,
      });

      const outcome = await adapter.sendMedia({
        filename: "strict-disarm.bin",
        bytes: new Uint8Array([1, 2]),
        roomSeq: 1,
        beforePhysicalSend: async () => true,
        disarmPhysicalSend: async () => invalidValue as boolean | "disarmed",
      });

      expect(outcome).toMatchObject({
        ok: false,
        intentCasConflict: true,
        retryable: false,
        confirmedNotSent: false,
      });
      expect(adapter.canSend()).toMatchObject({
        ok: false,
        errorCode: "SLACK_RATE_LIMITED",
        runtimeStatus: "cooldown",
      });
    }
  });
});

describe("Slack outbound media Round 2 reconnect cooldown and deadline anchoring (PR #1968)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function requestUrl(input: RequestInfo | URL): string {
    return typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  }

  function makeDocumentEvent(
    roomSeq = 1,
    documentId = "doc_r2",
  ): InternalIMChannelOutboundEvent {
    return {
      room_seq: roomSeq,
      event_type: "message_created",
      message_id: `msg_${String(roomSeq)}`,
      author_actor_id: "another_me_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "",
      documents: [
        {
          document_id: documentId,
          filename: `${documentId}.pdf`,
          media_type: "application/pdf",
        },
      ],
    };
  }

  function createReconnectHarness(options: {
    readonly fetchImpl: typeof fetch;
    readonly onReportStatus?: (
      report: InternalIMChannelStatusReport,
      db: {
        adapterState: Record<string, unknown>;
        roomId: string;
        roomSeq: number;
        roomEpoch: number;
        runtimeStatus: InternalIMChannelBinding["runtime_status"];
        runtimeErrorCode: string | undefined;
        cooldownUntil: string | undefined;
      },
    ) => StatusReportOutcome | undefined;
  }) {
    const db = {
      adapterState: { dm_channel_id: "DOWNER" } as Record<string, unknown>,
      roomId: "room_slack",
      roomSeq: 0,
      roomEpoch: 1,
      runtimeStatus: "starting" as InternalIMChannelBinding["runtime_status"],
      runtimeErrorCode: undefined as string | undefined,
      cooldownUntil: undefined as string | undefined,
    };
    const reports: InternalIMChannelStatusReport[] = [];
    const statusUpdates: AdapterStatusUpdate[] = [];
    const sockets: SlackTestSocket[] = [];

    const makeBinding = (): InternalIMChannelBinding => ({
      id: "binding_slack",
      tenant_id: "ten_1",
      account_id: "acc_1",
      human_actor_id: "human_1",
      provider: "slack",
      enabled: true,
      credentials: { app_token: APP_TOKEN, bot_token: BOT_TOKEN },
      config: { remote_user_id: "UOWNER" },
      adapter_state: structuredClone(db.adapterState),
      another_me_actor_id: "another_me_1",
      another_me_room_id: db.roomId,
      outbound_room_id: db.roomId,
      outbound_room_seq: db.roomSeq,
      outbound_room_epoch: db.roomEpoch,
      runtime_status: db.runtimeStatus,
      ...(db.runtimeErrorCode
        ? { runtime_error_code: db.runtimeErrorCode }
        : {}),
      ...(db.cooldownUntil ? { cooldown_until: db.cooldownUntil } : {}),
    });

    const applyReport = (
      report: InternalIMChannelStatusReport,
    ): StatusReportOutcome => {
      reports.push(structuredClone(report));
      const override = options.onReportStatus?.(report, db);
      if (override) return override;
      const existingProgress = parseOutboundEventProgress(
        db.adapterState.outbound_progress,
      );
      if (
        report.expected_outbound_intent_id !== undefined &&
        existingProgress?.inFlightIntent?.intentId !==
          report.expected_outbound_intent_id
      ) {
        return { ok: false, reason: "conflict", status: 409 };
      }
      if (report.adapter_state_patch) {
        for (const [k, v] of Object.entries(report.adapter_state_patch)) {
          if (v === null) delete db.adapterState[k];
          else db.adapterState[k] = structuredClone(v);
        }
      }
      if (report.outbound_room_seq !== undefined) {
        db.roomSeq = Math.max(db.roomSeq, report.outbound_room_seq);
      }
      let runtimeCleared: boolean | undefined;
      if (report.conditional_runtime_clear) {
        const matches =
          db.runtimeStatus === report.expected_runtime_status &&
          (db.runtimeErrorCode ?? "") ===
            (report.expected_runtime_error_code ?? "") &&
          (report.expected_cooldown_absent
            ? db.cooldownUntil === undefined
            : db.cooldownUntil === report.expected_cooldown_until);
        runtimeCleared = matches;
        if (matches) {
          db.runtimeStatus = report.runtime_status ?? "connected";
          if (report.clear_error_code) db.runtimeErrorCode = undefined;
          if (report.clear_cooldown) db.cooldownUntil = undefined;
        }
      } else {
        if (report.runtime_status) db.runtimeStatus = report.runtime_status;
        if (report.clear_error_code) db.runtimeErrorCode = undefined;
        else if (report.runtime_error_code !== undefined)
          db.runtimeErrorCode = report.runtime_error_code;
        if (report.clear_cooldown) db.cooldownUntil = undefined;
        else if (report.cooldown_until !== undefined)
          db.cooldownUntil = report.cooldown_until;
      }
      return {
        ok: true,
        ...(runtimeCleared !== undefined ? { runtimeCleared } : {}),
        runtimeState: {
          runtimeStatus: db.runtimeStatus,
          ...(db.runtimeErrorCode ? { errorCode: db.runtimeErrorCode } : {}),
          ...(db.cooldownUntil ? { cooldownUntil: db.cooldownUntil } : {}),
        },
      };
    };

    const teamHub: ChannelsTeamHubClient = {
      async listEnabledBindings() {
        return [makeBinding()];
      },
      async listEnabledBindingsSnapshot() {
        return { bindings: [makeBinding()], epoch: 1 };
      },
      async verifyBindingActive() {
        return "active";
      },
      async reportStatus(_bindingId, report) {
        return applyReport(report).ok;
      },
      async reportStatusDetailed(_bindingId, report) {
        return applyReport(report);
      },
      async ingestInbound() {
        return { ok: false, status: 500, retryable: false };
      },
      async listOutbound() {
        return {
          room_id: db.roomId,
          another_me_actor_id: "another_me_1",
          human_actor_id: "human_1",
          latest_room_seq: db.roomSeq,
          has_more: false,
          items: [],
        };
      },
      async downloadDocument(_bindingId, documentId) {
        return {
          bytes: new Uint8Array([1, 2, 3, 4]),
          filename: `${documentId}.pdf`,
          mediaType: "application/pdf",
        };
      },
    };

    const controller = new AbortController();
    const adapter = new SlackAdapter({
      bindingId: "binding_slack",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      remoteUserId: "UOWNER",
      initialState: { dm_channel_id: "DOWNER" },
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      fetchImpl: options.fetchImpl,
      webSocketFactory: () => {
        const socket = new SlackTestSocket();
        sockets.push(socket);
        return socket;
      },
      sleepImpl: async () => undefined,
    });

    const runner: OutboundRunnerState & {
      readonly controller: AbortController;
    } = {
      bindingId: "binding_slack",
      adapter,
      controller,
      signal: controller.signal,
      roomId: db.roomId,
      persistedOutboundRoomId: db.roomId,
      outboundRoomEpoch: db.roomEpoch,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "another_me_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };

    const deliveryCtx: OutboundDeliveryContext = {
      teamHub,
      logger: createJsonLogger({ service: "slack-test", write: () => {} }),
      setTypingBestEffort: () => undefined,
    };

    const adapterCtx: AdapterRunContext = {
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async (update) => {
        statusUpdates.push(structuredClone(update));
        const res = await handleRunnerAdapterStatus(runner, update, {
          teamHub,
          isLive: (sig) => !controller.signal.aborted && !sig?.aborted,
        });
        return res.ok;
      },
    };

    return {
      adapter,
      runner,
      deliveryCtx,
      adapterCtx,
      controller,
      teamHub,
      db,
      reports,
      statusUpdates,
      sockets,
      makeBinding,
    };
  }

  it("P1: Socket Mode onConnected uses conditionalRuntimeClear and preserves persisted 50s cooldown across reconnect and restart (normal and 409 readback)", async () => {
    for (const mode of ["normal_50s", "conflict_readback_50s"] as const) {
      vi.useFakeTimers({ toFake: ["Date"] });
      const t0 = new Date("2026-12-22T03:00:00.000Z").getTime();
      vi.setSystemTime(t0);
      const expectedUntil = new Date(t0 + 50_000).toISOString();

      let uploadCalls = 0;
      let simulatedConflict = false;
      const fetchImpl: typeof fetch = async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("apps.connections.open")) {
          return jsonResponse({
            ok: true,
            url: "wss://wss-primary.slack.com/socket",
          });
        }
        if (url.endsWith("files.getUploadURLExternal")) {
          return jsonResponse({
            ok: true,
            upload_url: "https://files.slack.com/upload/mock",
            file_id: "F123",
          });
        }
        if (url.includes("files.slack.com/upload")) {
          uploadCalls += 1;
          return new Response("rate limited", {
            status: 429,
            headers: {
              "retry-after": mode === "normal_50s" ? "50" : "5",
            },
          });
        }
        throw new Error(`unexpected fetch: ${url}`);
      };

      const harness = createReconnectHarness({
        fetchImpl,
        onReportStatus:
          mode === "conflict_readback_50s"
            ? (report, db) => {
                if (!simulatedConflict && report.expected_outbound_intent_id) {
                  simulatedConflict = true;
                  delete db.adapterState.outbound_progress;
                  db.runtimeStatus = "cooldown";
                  db.runtimeErrorCode = "SLACK_RATE_LIMITED";
                  db.cooldownUntil = expectedUntil;
                  return { ok: false, reason: "conflict", status: 409 };
                }
                return undefined;
              }
            : undefined,
      });

      const running = harness.adapter.start(harness.adapterCtx);
      await waitForCondition(() => harness.sockets.length === 1);
      harness.sockets[0]!.open();
      await waitForCondition(() => harness.statusUpdates.length >= 1);
      expect(harness.statusUpdates[0], mode).toMatchObject({
        runtimeStatus: "connected",
        conditionalRuntimeClear: true,
      });

      // t0: files.upload hits 429 (50s directly, or 5s + 409 readback of 50s).
      const event = makeDocumentEvent(1, mode);
      expect(
        await deliverChannelEvent(
          harness.runner,
          event,
          harness.deliveryCtx,
          "room_slack",
        ),
        mode,
      ).toBe(false);
      expect(uploadCalls, mode).toBe(1);
      expect(harness.db.runtimeStatus, mode).toBe("cooldown");
      expect(harness.db.runtimeErrorCode, mode).toBe("SLACK_RATE_LIMITED");
      expect(harness.db.cooldownUntil, mode).toBe(expectedUntil);

      // t0 + 1s: Socket Mode reconnect triggers onConnected; persisted cooldown must stay intact.
      vi.setSystemTime(t0 + 1_000);
      harness.sockets[0]!.close(1006, "network drop");
      await waitForCondition(() => harness.sockets.length === 2);
      harness.sockets[1]!.open();
      await waitForCondition(() => harness.statusUpdates.length >= 2);
      expect(harness.statusUpdates[1], mode).toMatchObject({
        runtimeStatus: "connected",
        errorCode: null,
        cooldownUntil: null,
        conditionalRuntimeClear: true,
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(harness.db.runtimeStatus, mode).toBe("cooldown");
      expect(harness.db.runtimeErrorCode, mode).toBe("SLACK_RATE_LIMITED");
      expect(harness.db.cooldownUntil, mode).toBe(expectedUntil);

      harness.controller.abort();
      await running;

      // t0 + 6s: Rebuild and hydrate a fresh SlackAdapter + runner from TeamHub state.
      vi.setSystemTime(t0 + 6_000);
      const rebuiltAdapter = new SlackAdapter({
        bindingId: "binding_slack",
        appToken: APP_TOKEN,
        botToken: BOT_TOKEN,
        remoteUserId: "UOWNER",
        initialState: structuredClone(harness.db.adapterState),
        logger: createJsonLogger({ service: "slack-test", write: () => {} }),
        fetchImpl,
        sleepImpl: async () => undefined,
      });
      const bindingSnapshot = harness.makeBinding();
      const hydrated = hydrateInitialRunnerStartupState(
        bindingSnapshot,
        rebuiltAdapter,
      );
      const rebuiltRunner: OutboundRunnerState = {
        bindingId: "binding_slack",
        adapter: rebuiltAdapter,
        roomId: hydrated.roomId ?? "room_slack",
        persistedOutboundRoomId: bindingSnapshot.outbound_room_id,
        outboundRoomEpoch: hydrated.initialRoomEpoch,
        outboundRoomEpochConfirmed: hydrated.initialRoomEpoch !== undefined,
        anotherMeActorId: "another_me_1",
        humanActorId: "human_1",
        outboundSeq: hydrated.outboundSeq,
        pendingCard: hydrated.pendingCard,
        outboundProgress: hydrated.outboundProgress,
        activeOutboundRateLimitErrorCode:
          hydrated.activeOutboundRateLimitErrorCode,
        activeOutboundRateLimitCooldownUntil:
          hydrated.activeOutboundRateLimitCooldownUntil,
      };

      expect(rebuiltAdapter.canSend(), mode).toMatchObject({
        ok: false,
        errorCode: "SLACK_RATE_LIMITED",
        runtimeStatus: "cooldown",
        cooldownSec: 44,
        cooldownUntil: expectedUntil,
      });
      expect(
        await deliverChannelEvent(
          rebuiltRunner,
          event,
          harness.deliveryCtx,
          "room_slack",
        ),
        mode,
      ).toBe(false);
      expect(uploadCalls, mode).toBe(1);
      expect(harness.db.roomSeq, mode).toBe(0);
    }
  });

  it("P2: anchors absolute cooldown deadline at 429 receipt without drifting across a 3.5s disarm CAS", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const t0 = new Date("2026-12-22T03:10:00.000Z").getTime();
    const expectedUntil = new Date(t0 + 20_000).toISOString();

    const makeAdapter = (fetchImpl: typeof fetch): SlackAdapter =>
      new SlackAdapter({
        bindingId: "binding_slack",
        appToken: APP_TOKEN,
        botToken: BOT_TOKEN,
        remoteUserId: "UOWNER",
        initialState: { dm_channel_id: "DOWNER" },
        logger: createJsonLogger({ service: "slack-test", write: () => {} }),
        fetchImpl,
        sleepImpl: async () => undefined,
      });

    // Subcase A: sendMedia with Retry-After: 20 and 3.5s disarm CAS.
    vi.setSystemTime(t0);
    const mediaAdapter = makeAdapter(async (input) => {
      const url = requestUrl(input);
      if (url.endsWith("files.getUploadURLExternal")) {
        return jsonResponse({
          ok: true,
          upload_url: "https://files.slack.com/upload/mock",
          file_id: "F123",
        });
      }
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "20" },
      });
    });
    const mediaOutcome = await mediaAdapter.sendMedia({
      filename: "drift.pdf",
      bytes: new Uint8Array([1, 2]),
      roomSeq: 1,
      beforePhysicalSend: async () => true,
      disarmPhysicalSend: async () => {
        vi.setSystemTime(t0 + 3_500);
        return "disarmed";
      },
    });
    expect(mediaOutcome).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 17,
      cooldownUntil: expectedUntil,
    });
    expect(mediaAdapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 17,
      cooldownUntil: expectedUntil,
    });

    // Subcase B: sendText with Retry-After: 20 and 3.5s disarm CAS.
    vi.setSystemTime(t0);
    const textAdapter = makeAdapter(async () =>
      jsonResponse({ ok: false, error: "ratelimited" }, 429, {
        "retry-after": "20",
      }),
    );
    const textOutcome = await textAdapter.sendText({
      text: "hello",
      roomSeq: 1,
      beforePhysicalSend: async () => true,
      disarmPhysicalSend: async () => {
        vi.setSystemTime(t0 + 3_500);
        return "disarmed";
      },
    });
    expect(textOutcome).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 17,
      cooldownUntil: expectedUntil,
    });
    expect(textAdapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 17,
      cooldownUntil: expectedUntil,
    });

    // Subcase C: sendMediaWithRetry on CAS conflict after 3.5s disarm CAS.
    vi.setSystemTime(t0);
    const conflictAdapter = makeAdapter(async (input) => {
      const url = requestUrl(input);
      if (url.endsWith("files.getUploadURLExternal")) {
        return jsonResponse({
          ok: true,
          upload_url: "https://files.slack.com/upload/mock",
          file_id: "F123",
        });
      }
      return new Response("rate limited", {
        status: 429,
        headers: { "retry-after": "20" },
      });
    });
    const conflictRunner: OutboundRunnerState = {
      bindingId: "binding_slack",
      adapter: conflictAdapter,
      roomId: "room_slack",
      anotherMeActorId: "another_me_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };
    const conflictOutcome = await sendMediaWithRetry(
      conflictRunner,
      {
        filename: "drift-conflict.pdf",
        bytes: new Uint8Array([1, 2]),
        roomSeq: 1,
      },
      undefined,
      async () => true,
      async () => {
        vi.setSystemTime(t0 + 3_500);
        return "conflict";
      },
    );
    expect(conflictOutcome).toMatchObject({
      ok: false,
      intentCasConflict: true,
      retryable: false,
      confirmedNotSent: false,
      cooldownSec: 17,
      cooldownUntil: expectedUntil,
    });
    expect(conflictAdapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 17,
      cooldownUntil: expectedUntil,
    });

    // Subcase D: full deliverChannelEvent persists exact anchored deadline t0 + 20s after 3.5s disarm CAS.
    vi.setSystemTime(t0);
    const deliveryHarness = createReconnectHarness({
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("files.getUploadURLExternal")) {
          return jsonResponse({
            ok: true,
            upload_url: "https://files.slack.com/upload/mock",
            file_id: "F123",
          });
        }
        return new Response("rate limited", {
          status: 429,
          headers: { "retry-after": "20" },
        });
      },
      onReportStatus: (report) => {
        if (report.expected_outbound_intent_id) {
          vi.setSystemTime(t0 + 3_500);
        }
        return undefined;
      },
    });
    expect(
      await deliverChannelEvent(
        deliveryHarness.runner,
        makeDocumentEvent(1, "drift_delivery"),
        deliveryHarness.deliveryCtx,
        "room_slack",
      ),
    ).toBe(false);
    expect(deliveryHarness.db.cooldownUntil).toBe(expectedUntil);
    expect(deliveryHarness.adapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "SLACK_RATE_LIMITED",
      runtimeStatus: "cooldown",
      cooldownSec: 17,
      cooldownUntil: expectedUntil,
    });
  });
});

describe("Slack pairing Round 3 status clear and generation safety (PR #1968)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function requestUrl(input: RequestInfo | URL): string {
    return typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
  }

  function createPairingHarness(options: {
    readonly fetchImpl: typeof fetch;
    readonly remoteUserId?: string;
    readonly initialRuntimeStatus?: InternalIMChannelBinding["runtime_status"];
    readonly initialRuntimeErrorCode?: string;
    readonly initialCooldownUntil?: string;
    readonly outboundItems?: InternalIMChannelOutboundEvent[];
    readonly onReportStatus?: (
      report: InternalIMChannelStatusReport,
      db: {
        adapterState: Record<string, unknown>;
        remoteUserId: string | undefined;
        roomId: string;
        roomSeq: number;
        roomEpoch: number;
        runtimeStatus: InternalIMChannelBinding["runtime_status"];
        runtimeErrorCode: string | undefined;
        cooldownUntil: string | undefined;
      },
    ) => StatusReportOutcome | undefined;
  }) {
    const db = {
      adapterState: {} as Record<string, unknown>,
      remoteUserId: options.remoteUserId,
      roomId: "room_slack",
      roomSeq: 0,
      roomEpoch: 1,
      runtimeStatus: options.initialRuntimeStatus ?? "starting",
      runtimeErrorCode: options.initialRuntimeErrorCode,
      cooldownUntil: options.initialCooldownUntil,
    };
    const outboundItems = options.outboundItems ?? [];
    const reports: InternalIMChannelStatusReport[] = [];
    const statusUpdates: AdapterStatusUpdate[] = [];
    const statusOutcomes: StatusReportOutcome[] = [];
    const sockets: SlackTestSocket[] = [];
    const logger = createJsonLogger({ service: "slack-test", write: () => {} });

    const makeBinding = (): InternalIMChannelBinding => ({
      id: "binding_slack",
      tenant_id: "ten_1",
      account_id: "acc_1",
      human_actor_id: "human_1",
      provider: "slack",
      enabled: true,
      credentials: { app_token: APP_TOKEN, bot_token: BOT_TOKEN },
      config: db.remoteUserId ? { remote_user_id: db.remoteUserId } : {},
      adapter_state: structuredClone(db.adapterState),
      another_me_actor_id: "another_me_1",
      another_me_room_id: db.roomId,
      outbound_room_id: db.roomId,
      outbound_room_seq: db.roomSeq,
      outbound_room_epoch: db.roomEpoch,
      runtime_status: db.runtimeStatus,
      ...(db.runtimeErrorCode
        ? { runtime_error_code: db.runtimeErrorCode }
        : {}),
      ...(db.cooldownUntil ? { cooldown_until: db.cooldownUntil } : {}),
    });

    const applyReport = (
      report: InternalIMChannelStatusReport,
    ): StatusReportOutcome => {
      reports.push(structuredClone(report));
      const override = options.onReportStatus?.(report, db);
      if (override) return override;
      if (report.adapter_state_patch) {
        for (const [k, v] of Object.entries(report.adapter_state_patch)) {
          if (v === null) delete db.adapterState[k];
          else db.adapterState[k] = structuredClone(v);
        }
      }
      if (report.outbound_room_seq !== undefined) {
        db.roomSeq = Math.max(db.roomSeq, report.outbound_room_seq);
      }
      let runtimeCleared: boolean | undefined;
      if (report.conditional_runtime_clear) {
        const matches =
          db.runtimeStatus === report.expected_runtime_status &&
          (db.runtimeErrorCode ?? "") ===
            (report.expected_runtime_error_code ?? "") &&
          (report.expected_cooldown_absent
            ? db.cooldownUntil === undefined
            : db.cooldownUntil === report.expected_cooldown_until);
        runtimeCleared = matches;
        if (matches) {
          db.runtimeStatus = report.runtime_status ?? "connected";
          if (report.clear_error_code) db.runtimeErrorCode = undefined;
          if (report.clear_cooldown) db.cooldownUntil = undefined;
        }
      } else {
        if (report.runtime_status) db.runtimeStatus = report.runtime_status;
        if (report.clear_error_code) db.runtimeErrorCode = undefined;
        else if (report.runtime_error_code !== undefined)
          db.runtimeErrorCode = report.runtime_error_code;
        if (report.clear_cooldown) db.cooldownUntil = undefined;
        else if (report.cooldown_until !== undefined)
          db.cooldownUntil = report.cooldown_until;
      }
      return {
        ok: true,
        ...(runtimeCleared !== undefined ? { runtimeCleared } : {}),
        runtimeState: {
          runtimeStatus: db.runtimeStatus,
          ...(db.runtimeErrorCode ? { errorCode: db.runtimeErrorCode } : {}),
          ...(db.cooldownUntil ? { cooldownUntil: db.cooldownUntil } : {}),
        },
      };
    };

    const teamHub: ChannelsTeamHubClient = {
      async listEnabledBindings() {
        return [makeBinding()];
      },
      async listEnabledBindingsSnapshot() {
        return { bindings: [makeBinding()], epoch: 1 };
      },
      async verifyBindingActive() {
        return "active";
      },
      async reportStatus(_bindingId, report) {
        return applyReport(report).ok;
      },
      async reportStatusDetailed(_bindingId, report) {
        return applyReport(report);
      },
      async ingestInbound() {
        return { ok: false, status: 500, retryable: false };
      },
      async claimPairing(_bindingId, request) {
        db.remoteUserId = request.sender_external_id;
        if (request.adapter_state_patch) {
          for (const [k, v] of Object.entries(request.adapter_state_patch)) {
            if (v === null) delete db.adapterState[k];
            else db.adapterState[k] = structuredClone(v);
          }
        }
        return {
          ok: true,
          status: 200,
          value: {
            claimed: true,
            remote_user_id: request.sender_external_id,
          },
        };
      },
      async listOutbound(_bindingId, afterSeq) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        const items = outboundItems.filter((item) => item.room_seq > afterSeq);
        const latestSeq = outboundItems.reduce(
          (max, item) => Math.max(max, item.room_seq),
          db.roomSeq,
        );
        return {
          room_id: db.roomId,
          another_me_actor_id: "another_me_1",
          human_actor_id: "human_1",
          latest_room_seq: latestSeq,
          has_more: false,
          items,
        };
      },
    };

    const controller = new AbortController();
    const adapter = new SlackAdapter({
      bindingId: "binding_slack",
      appToken: APP_TOKEN,
      botToken: BOT_TOKEN,
      ...(options.remoteUserId ? { remoteUserId: options.remoteUserId } : {}),
      logger,
      fetchImpl: options.fetchImpl,
      webSocketFactory: () => {
        const socket = new SlackTestSocket();
        sockets.push(socket);
        return socket;
      },
      sleepImpl: async () => undefined,
    });

    const runner: SupervisorDrainRunner & {
      ownerExternalId: string | undefined;
    } = {
      bindingId: "binding_slack",
      adapter,
      controller,
      signal: controller.signal,
      roomId: db.roomId,
      ownerExternalId: options.remoteUserId,
      persistedOutboundRoomId: db.roomId,
      outboundRoomEpoch: db.roomEpoch,
      outboundRoomEpochConfirmed: true,
      strictEpochRequired: true,
      initialOutboundSynced: false,
      drainQueued: false,
      anotherMeActorId: "another_me_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };

    const drainDeps: SupervisorDrainDeps = {
      teamHub,
      logger,
      isStopped: () => controller.signal.aborted,
      isRevoked: () => false,
      confirmedBindingEpochs: new Map(),
      maxConfirmedEpochs: 32,
      syncRunnerConfirmedEpoch: () => undefined,
      reconcileBestEffort: () => undefined,
      setTypingBestEffort: () => undefined,
      scheduleRetry: () => undefined,
      onBindingRevoked: () => undefined,
      enqueueQuestionWalRecovery: () => undefined,
    };

    let drainInFlight: Promise<void> | undefined;
    const triggerDrain = (): Promise<void> => {
      if (drainInFlight) {
        runner.drainQueued = true;
        return drainInFlight;
      }
      const run = runSupervisorDrainLoop(runner, drainDeps).finally(() => {
        drainInFlight = undefined;
      });
      drainInFlight = run;
      return run;
    };

    const adapterCtx: AdapterRunContext = {
      signal: controller.signal,
      onInbound: async () => true,
      onClaimPairing: (claim) =>
        executeRunnerPairingClaim(runner, claim, {
          teamHub,
          onClaimed: () => {
            void triggerDrain();
          },
        }),
      onStatus: async (update) => {
        statusUpdates.push(structuredClone(update));
        const outcome = await handleRunnerAdapterStatus(runner, update, {
          teamHub,
          isLive: (sig) => !controller.signal.aborted && !sig?.aborted,
        });
        statusOutcomes.push(structuredClone(outcome));
        return outcome.ok;
      },
    };

    return {
      adapter,
      runner,
      drainDeps,
      adapterCtx,
      controller,
      teamHub,
      db,
      reports,
      statusUpdates,
      statusOutcomes,
      sockets,
      triggerDrain,
    };
  }

  it("P2-1: clears persisted SLACK_NOT_PAIRED via exact CAS after pairing with backlog in both connected and starting states", async () => {
    for (const initialStatus of ["connected", "starting"] as const) {
      const postedTexts: string[] = [];
      let failInitialConnected = initialStatus === "starting";
      const harness = createPairingHarness({
        initialRuntimeStatus: "starting",
        outboundItems: [
          {
            room_seq: 1,
            event_type: "message_created",
            message_id: "msg_backlog_1",
            author_actor_id: "another_me_1",
            author_kind: "agent",
            message_kind: "conversation",
            raw_message: "Pending backlog reply",
          },
        ],
        fetchImpl: async (input, init) => {
          const url = requestUrl(input);
          if (url.endsWith("apps.connections.open")) {
            return jsonResponse({
              ok: true,
              url: "wss://wss-primary.slack.com/socket",
            });
          }
          if (url.endsWith("conversations.open")) {
            return jsonResponse({ ok: true, channel: { id: "DOWNER" } });
          }
          if (url.endsWith("chat.postMessage")) {
            const rawBody = typeof init?.body === "string" ? init.body : "{}";
            const body = JSON.parse(rawBody) as {
              text?: string;
            };
            postedTexts.push(body.text ?? "");
            return jsonResponse({ ok: true, ts: "1710000001.100000" });
          }
          throw new Error(`unexpected fetch: ${url}`);
        },
        onReportStatus: (report) => {
          if (failInitialConnected && report.conditional_runtime_clear) {
            failInitialConnected = false;
            return { ok: false, reason: "uncertain", status: 503 };
          }
          return undefined;
        },
      });

      const running = harness.adapter.start(harness.adapterCtx);
      await waitForCondition(() => harness.sockets.length === 1);
      harness.sockets[0]!.open();
      await waitForCondition(() => harness.statusOutcomes.length >= 1);
      expect(harness.db.runtimeStatus, initialStatus).toBe(initialStatus);

      // Unpaired drain writes SLACK_NOT_PAIRED without advancing watermark.
      await harness.triggerDrain();
      expect(harness.db.runtimeStatus, initialStatus).toBe(initialStatus);
      expect(harness.db.runtimeErrorCode, initialStatus).toBe(
        "SLACK_NOT_PAIRED",
      );
      expect(harness.db.roomSeq, initialStatus).toBe(0);

      // While still unpaired, a conditional connected clear MUST NOT clear SLACK_NOT_PAIRED.
      const unpairedClear = await handleRunnerAdapterStatus(
        harness.runner,
        {
          runtimeStatus: "connected",
          errorCode: null,
          cooldownUntil: null,
          conditionalRuntimeClear: true,
          expectedConnectionGeneration:
            harness.adapter.getConnectionGeneration(),
        },
        {
          teamHub: harness.teamHub,
          isLive: () => true,
        },
      );
      expect(unpairedClear, initialStatus).toMatchObject({
        ok: false,
        reason: "conflict",
        status: 409,
        runtimeCleared: false,
      });
      expect(harness.db.runtimeErrorCode, initialStatus).toBe(
        "SLACK_NOT_PAIRED",
      );

      // User completes pairing via DM pairing code.
      const priorOutcomes = harness.statusOutcomes.length;
      harness.sockets[0]!.emit({
        envelope_id: `env_pair_${initialStatus}`,
        type: "events_api",
        payload: {
          event: {
            type: "message",
            channel_type: "im",
            channel: "DOWNER",
            user: "UOWNER",
            text: "pair ABC234",
            ts: "1710000001.000100",
            event_id: `EvPair_${initialStatus}`,
          },
        },
      });

      await waitForCondition(
        () =>
          harness.statusOutcomes.length > priorOutcomes &&
          harness.db.roomSeq === 1,
        `pairing and backlog delivery did not complete for ${initialStatus}`,
      );

      expect(postedTexts.length, initialStatus).toBeGreaterThanOrEqual(2);
      expect(
        postedTexts.some((entry) => entry.includes("Pending backlog reply")),
        initialStatus,
      ).toBe(true);
      expect(harness.statusOutcomes.at(-1), initialStatus).toMatchObject({
        ok: true,
        runtimeCleared: true,
      });
      expect(harness.db.runtimeStatus, initialStatus).toBe("connected");
      expect(harness.db.runtimeErrorCode, initialStatus).toBeUndefined();
      expect(harness.db.cooldownUntil, initialStatus).toBeUndefined();
      expect(harness.db.adapterState.remote_user_id, initialStatus).toBe(
        "UOWNER",
      );
      expect(harness.db.adapterState.dm_channel_id, initialStatus).toBe(
        "DOWNER",
      );
      expect(
        harness.reports.some(
          (report) =>
            report.conditional_runtime_clear === true &&
            report.expected_runtime_status === initialStatus &&
            report.expected_runtime_error_code === "SLACK_NOT_PAIRED" &&
            report.expected_cooldown_absent === true &&
            report.clear_error_code === true &&
            report.clear_cooldown === true,
        ),
        initialStatus,
      ).toBe(true);

      harness.controller.abort();
      await running;
    }
  });

  it("P2-1: keeps non-SLACK_NOT_PAIRED errors, error status, and active cooldowns protected while allowing exact CAS clear from disconnected", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = new Date("2026-12-22T03:30:00.000Z").getTime();
    vi.setSystemTime(now);
    const futureCooldown = new Date(now + 45_000).toISOString();

    const protectedCases: ReadonlyArray<{
      readonly label: string;
      readonly runtimeStatus: InternalIMChannelBinding["runtime_status"];
      readonly runtimeErrorCode: string;
      readonly cooldownUntil?: string;
    }> = [
      {
        label: "auth error on connected",
        runtimeStatus: "connected",
        runtimeErrorCode: "SLACK_INVALID_TOKEN",
      },
      {
        label: "send error on error status",
        runtimeStatus: "error",
        runtimeErrorCode: "SLACK_SEND_FAILED",
      },
      {
        label: "SLACK_NOT_PAIRED on disallowed error status",
        runtimeStatus: "error",
        runtimeErrorCode: "SLACK_NOT_PAIRED",
      },
      {
        label: "active rate-limit cooldown",
        runtimeStatus: "cooldown",
        runtimeErrorCode: "SLACK_RATE_LIMITED",
        cooldownUntil: futureCooldown,
      },
      {
        label: "SLACK_NOT_PAIRED with active future cooldown",
        runtimeStatus: "connected",
        runtimeErrorCode: "SLACK_NOT_PAIRED",
        cooldownUntil: futureCooldown,
      },
    ];

    for (const testCase of protectedCases) {
      const harness = createPairingHarness({
        remoteUserId: "UOWNER",
        initialRuntimeStatus: testCase.runtimeStatus,
        initialRuntimeErrorCode: testCase.runtimeErrorCode,
        initialCooldownUntil: testCase.cooldownUntil,
        fetchImpl: async () => {
          throw new Error("unexpected network call");
        },
      });
      const outcome = await handleRunnerAdapterStatus(
        harness.runner,
        {
          runtimeStatus: "connected",
          errorCode: null,
          cooldownUntil: null,
          conditionalRuntimeClear: true,
        },
        {
          teamHub: harness.teamHub,
          isLive: () => true,
        },
      );
      expect(outcome, testCase.label).toMatchObject({
        ok: false,
        reason: "conflict",
        status: 409,
        runtimeCleared: false,
      });
      expect(harness.db.runtimeStatus, testCase.label).toBe(
        testCase.runtimeStatus,
      );
      expect(harness.db.runtimeErrorCode, testCase.label).toBe(
        testCase.runtimeErrorCode,
      );
      expect(harness.db.cooldownUntil, testCase.label).toBe(
        testCase.cooldownUntil,
      );
      if (testCase.cooldownUntil) {
        expect(harness.adapter.canSend(), testCase.label).toMatchObject({
          ok: false,
          runtimeStatus: "cooldown",
          errorCode: "SLACK_RATE_LIMITED",
        });
      }
    }

    // Disconnected + SLACK_NOT_PAIRED on a confirmed-paired non-cooling Slack clears cleanly via exact CAS.
    const disconnectedHarness = createPairingHarness({
      remoteUserId: "UOWNER",
      initialRuntimeStatus: "disconnected",
      initialRuntimeErrorCode: "SLACK_NOT_PAIRED",
      fetchImpl: async () => {
        throw new Error("unexpected network call");
      },
    });
    const cleared = await handleRunnerAdapterStatus(
      disconnectedHarness.runner,
      {
        runtimeStatus: "connected",
        errorCode: null,
        cooldownUntil: null,
        conditionalRuntimeClear: true,
      },
      {
        teamHub: disconnectedHarness.teamHub,
        isLive: () => true,
      },
    );
    expect(cleared).toMatchObject({ ok: true, runtimeCleared: true });
    expect(disconnectedHarness.db.runtimeStatus).toBe("connected");
    expect(disconnectedHarness.db.runtimeErrorCode).toBeUndefined();
    expect(disconnectedHarness.reports).toContainEqual(
      expect.objectContaining({
        conditional_runtime_clear: true,
        expected_runtime_status: "disconnected",
        expected_runtime_error_code: "SLACK_NOT_PAIRED",
        expected_cooldown_absent: true,
        clear_error_code: true,
        clear_cooldown: true,
      }),
    );
  });

  it("P2-2: preserves starting status with zero open sockets when disconnecting before pairing greeting returns", async () => {
    let connectionsOpenCalls = 0;
    let releaseSecondSocketOpen!: () => void;
    const secondSocketOpenGate = new Promise<void>((resolve) => {
      releaseSecondSocketOpen = resolve;
    });

    let greetingStarted = false;
    let releaseGreeting!: () => void;
    const greetingGate = new Promise<void>((resolve) => {
      releaseGreeting = resolve;
    });

    let failFirstConnected = true;
    const harness = createPairingHarness({
      initialRuntimeStatus: "starting",
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("apps.connections.open")) {
          connectionsOpenCalls += 1;
          if (connectionsOpenCalls === 2) {
            await secondSocketOpenGate;
          }
          return jsonResponse({
            ok: true,
            url: "wss://wss-primary.slack.com/socket",
          });
        }
        if (url.endsWith("conversations.open")) {
          return jsonResponse({ ok: true, channel: { id: "DOWNER" } });
        }
        if (url.endsWith("chat.postMessage")) {
          greetingStarted = true;
          await greetingGate;
          return jsonResponse({ ok: true, ts: "1710000002.100000" });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      onReportStatus: (report) => {
        if (failFirstConnected && report.conditional_runtime_clear) {
          failFirstConnected = false;
          return { ok: false, reason: "uncertain", status: 503 };
        }
        return undefined;
      },
    });

    const running = harness.adapter.start(harness.adapterCtx);
    await waitForCondition(() => harness.sockets.length === 1);
    harness.sockets[0]!.open();
    await waitForCondition(() => harness.statusOutcomes.length >= 1);
    expect(harness.db.runtimeStatus).toBe("starting");
    expect(harness.adapter.getConnectionGeneration()).toBe(1);

    // Generation 1 receives pairing DM and starts sending greeting.
    harness.sockets[0]!.emit({
      envelope_id: "env_pair_gen_race",
      type: "events_api",
      payload: {
        event: {
          type: "message",
          channel_type: "im",
          channel: "DOWNER",
          user: "UOWNER",
          text: "pair ABC234",
          ts: "1710000002.000100",
          event_id: "EvPairGenRace",
        },
      },
    });

    await waitForCondition(
      () => greetingStarted,
      "pairing greeting did not start",
    );

    // Socket 1 disconnects before greeting responds; generation advances to 2 with zero open sockets.
    harness.sockets[0]!.close(1006, "dropped before greeting response");
    await waitForCondition(
      () => harness.adapter.getConnectionGeneration() === 2,
      "disconnect did not advance connection generation",
    );
    expect(harness.sockets).toHaveLength(1);

    // Release greeting response while disconnected.
    const updatesBeforeGreetingDone = harness.statusUpdates.length;
    releaseGreeting();
    await waitForCondition(
      () => harness.statusOutcomes.length > updatesBeforeGreetingDone,
      "post-pairing status patch did not finish",
    );

    // Pairing patch must persist via preserveRuntimeStatus while status strictly remains "starting".
    expect(harness.statusUpdates.at(-1)).toMatchObject({
      preserveRuntimeStatus: true,
      adapterStatePatch: {
        remote_user_id: "UOWNER",
        dm_channel_id: "DOWNER",
      },
    });
    expect(harness.reports.at(-1)).toEqual({
      adapter_state_patch: {
        remote_user_id: "UOWNER",
        dm_channel_id: "DOWNER",
      },
    });
    expect(harness.db.adapterState.remote_user_id).toBe("UOWNER");
    expect(harness.db.adapterState.dm_channel_id).toBe("DOWNER");
    expect(harness.db.runtimeStatus).toBe("starting");

    // Once Socket 2 actually opens (generation 3), onConnected cleanly promotes starting -> connected.
    releaseSecondSocketOpen();
    await waitForCondition(() => harness.sockets.length === 2);
    harness.sockets[1]!.open();
    await waitForCondition(
      () => harness.db.runtimeStatus === "connected",
      "new socket onConnected did not promote starting to connected",
    );
    expect(harness.adapter.getConnectionGeneration()).toBe(3);

    harness.controller.abort();
    await running;
  });

  it("P2-2: aborts stale CAS retry and falls back to preserveRuntimeStatus when disconnecting mid-flight during post-pairing status clear", async () => {
    let connectionsOpenCalls = 0;
    let releaseSecondSocketOpen!: () => void;
    const secondSocketOpenGate = new Promise<void>((resolve) => {
      releaseSecondSocketOpen = resolve;
    });

    let failFirstConnected = true;
    let droppedDuringAttempt1 = false;
    const harness = createPairingHarness({
      initialRuntimeStatus: "starting",
      initialRuntimeErrorCode: "SLACK_NOT_PAIRED",
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("apps.connections.open")) {
          connectionsOpenCalls += 1;
          if (connectionsOpenCalls === 2) {
            await secondSocketOpenGate;
          }
          return jsonResponse({
            ok: true,
            url: "wss://wss-primary.slack.com/socket",
          });
        }
        if (url.endsWith("conversations.open")) {
          return jsonResponse({ ok: true, channel: { id: "DOWNER" } });
        }
        if (url.endsWith("chat.postMessage")) {
          return jsonResponse({ ok: true, ts: "1710000003.100000" });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      onReportStatus: (report, db) => {
        if (failFirstConnected && report.conditional_runtime_clear) {
          failFirstConnected = false;
          return { ok: false, reason: "uncertain", status: 503 };
        }
        if (
          !droppedDuringAttempt1 &&
          report.conditional_runtime_clear &&
          report.adapter_state_patch?.remote_user_id === "UOWNER"
        ) {
          droppedDuringAttempt1 = true;
          // Socket 1 disconnects while Attempt 1 is in flight and misses SLACK_NOT_PAIRED.
          harness.sockets[0]!.close(1006, "dropped mid-flight");
          return {
            ok: true,
            runtimeCleared: false,
            runtimeState: {
              runtimeStatus: db.runtimeStatus,
              ...(db.runtimeErrorCode
                ? { errorCode: db.runtimeErrorCode }
                : {}),
            },
          };
        }
        return undefined;
      },
    });

    const running = harness.adapter.start(harness.adapterCtx);
    await waitForCondition(() => harness.sockets.length === 1);
    harness.sockets[0]!.open();
    await waitForCondition(() => harness.statusOutcomes.length >= 1);
    expect(harness.db.runtimeStatus).toBe("starting");

    harness.sockets[0]!.emit({
      envelope_id: "env_pair_midflight_drop",
      type: "events_api",
      payload: {
        event: {
          type: "message",
          channel_type: "im",
          channel: "DOWNER",
          user: "UOWNER",
          text: "pair ABC234",
          ts: "1710000003.000100",
          event_id: "EvPairMidflightDrop",
        },
      },
    });

    await waitForCondition(
      () =>
        droppedDuringAttempt1 &&
        harness.db.adapterState.remote_user_id === "UOWNER" &&
        harness.db.adapterState.dm_channel_id === "DOWNER" &&
        harness.statusUpdates.some(
          (update) => update.preserveRuntimeStatus === true,
        ),
      "mid-flight disconnect fallback did not persist pairing patch",
    );

    // Attempt 2 must NOT run on stale generation; status remains starting with zero open sockets.
    expect(harness.db.runtimeStatus).toBe("starting");
    expect(harness.db.runtimeErrorCode).toBe("SLACK_NOT_PAIRED");
    expect(
      harness.reports.some(
        (report) =>
          report.conditional_runtime_clear === true &&
          report.expected_runtime_error_code === "SLACK_NOT_PAIRED",
      ),
    ).toBe(false);

    // Socket 2 connects -> onConnected clears SLACK_NOT_PAIRED via exact CAS and promotes to connected.
    releaseSecondSocketOpen();
    await waitForCondition(() => harness.sockets.length === 2);
    harness.sockets[1]!.open();
    await waitForCondition(
      () =>
        harness.db.runtimeStatus === "connected" &&
        harness.db.runtimeErrorCode === undefined,
      "Socket 2 onConnected did not clear SLACK_NOT_PAIRED after pairing",
    );

    harness.controller.abort();
    await running;
  });
});
