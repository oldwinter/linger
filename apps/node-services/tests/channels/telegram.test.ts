import { createJsonLogger, serviceCredential } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  getNodeAirgapSnapshot,
  resetNodeAirgapForTest,
  setNodeAirgapEnabled,
} from "../../src/airgap-runtime.js";
import {
  assertSafeTelegramUrl,
  buildTelegramCardReplyMarkup,
  buildTelegramFileUrl,
  computeExponentialBackoffMs,
  extractTelegramPairingCode,
  parseTelegramCallbackData,
  redactTelegramToken,
  splitTelegramText,
  TelegramBotAdapter,
  telegramCardDecisionTag,
  testTelegramConnection,
  type TelegramUpdate,
} from "../../src/channels/providers/telegram/index.js";
import { createDefaultChannelProviderRegistry } from "../../src/channels/providers/registry.js";
import { startChannelsService } from "../../src/channels/service.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelOutboundPage,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";
import { startHttpHost } from "../../src/http-host.js";

const TEST_BOT_TOKEN = "123456789:AAH_test_secret_token_ABCDEFGHIJKLMN";

function silentLogger() {
  return createJsonLogger({ service: "test", write: () => {} });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Telegram protocol security, URL allowlist, and token redaction", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("strictly allows https://api.telegram.org and blocks SSRF, HTTP, custom ports, and traversal", () => {
    expect(
      assertSafeTelegramUrl("https://api.telegram.org/bot123:abc/getMe"),
    ).toBe("https://api.telegram.org/bot123:abc/getMe");

    for (const bad of [
      "http://api.telegram.org/bot123:abc/getMe",
      "https://api.telegram.org:8443/bot123:abc/getMe",
      "https://user:pass@api.telegram.org/bot123:abc/getMe",
      "https://sub.api.telegram.org/bot123:abc/getMe",
      "https://api.telegram.org.evil.com/bot123:abc/getMe",
      "http://169.254.169.254/latest/meta-data/",
      "https://127.0.0.1/bot123:abc/getMe",
      "https://[::1]/bot123:abc/getMe",
    ]) {
      expect(() => assertSafeTelegramUrl(bad), bad).toThrow();
    }

    expect(
      buildTelegramFileUrl(
        "https://api.telegram.org",
        TEST_BOT_TOKEN,
        "photos/file_1.jpg",
      ),
    ).toContain("/file/bot");
    for (const badPath of [
      "../etc/passwd",
      "/etc/passwd",
      "photos/../../secret",
      "photos/a?evil=1",
      "photos/a#frag",
    ]) {
      expect(
        () =>
          buildTelegramFileUrl(
            "https://api.telegram.org",
            TEST_BOT_TOKEN,
            badPath,
          ),
        badPath,
      ).toThrow();
    }
  });

  it("scrubs bot tokens from arbitrary strings and error messages", () => {
    const raw = `Fetch failed for https://api.telegram.org/bot${TEST_BOT_TOKEN}/getUpdates (${TEST_BOT_TOKEN})`;
    const redacted = redactTelegramToken(raw, TEST_BOT_TOKEN);
    expect(redacted).not.toContain(TEST_BOT_TOKEN);
    expect(redacted).toContain("bot<redacted>");
    expect(redacted).toContain("<redacted>");
  });

  it("splits long text <= 4096 chars without slicing URLs or grapheme clusters", () => {
    const url =
      "https://example.com/very/important/link?token=abc123&mode=full";
    const prefix = "A".repeat(4080);
    const chunks = splitTelegramText(`${prefix} ${url} trailing text`);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
    }
    expect(chunks.some((c) => c.includes(url))).toBe(true);
  });

  it("parses valid 6-char pairing codes in plain or command form and ignores non-codes", () => {
    expect(extractTelegramPairingCode("abc234")).toBe("ABC234");
    expect(extractTelegramPairingCode("abC-234")).toBe("ABC234");
    expect(extractTelegramPairingCode("/pair XYZ987")).toBe("XYZ987");
    expect(extractTelegramPairingCode("/start@my_bot KLM456")).toBe("KLM456");
    expect(extractTelegramPairingCode("/start")).toBeUndefined();
    expect(extractTelegramPairingCode("hello there")).toBeUndefined();
    expect(extractTelegramPairingCode("12345")).toBeUndefined();
  });

  it("builds Inline Keyboard markup within Telegram 64-byte callback_data limit", () => {
    const approvalMarkup = buildTelegramCardReplyMarkup({
      kind: "approval",
      decisionId: "dec_01JZXABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
      version: 3,
      title: "Run deploy script?",
      decisionKind: "runtime_permission",
    });
    expect(approvalMarkup?.inline_keyboard[0]).toHaveLength(2);
    for (const row of approvalMarkup?.inline_keyboard ?? []) {
      for (const btn of row) {
        expect(
          Buffer.byteLength(btn.callback_data, "utf8"),
        ).toBeLessThanOrEqual(64);
        const parsed = parseTelegramCallbackData(btn.callback_data);
        expect(parsed?.kind).toBe("approval");
      }
    }

    const checkboxMarkup = buildTelegramCardReplyMarkup(
      {
        kind: "question",
        decisionId: "dec_q_long_identifier_1234567890",
        version: 1,
        title: "Choose targets",
        currentIndex: 0,
        answers: {},
        questions: [
          {
            id: "q1",
            prompt: "Pick targets",
            input: "checkbox",
            options: [
              { id: "a", label: "Web" },
              { id: "b", label: "Desktop" },
            ],
          },
        ],
      },
      new Set([0]),
    );
    expect(checkboxMarkup?.inline_keyboard).toHaveLength(3);
    expect(checkboxMarkup?.inline_keyboard[0]![0]!.text).toContain("✓ ");
    expect(checkboxMarkup?.inline_keyboard[2]![0]!.text).toContain(
      "1 selected",
    );
  });

  it("computes bounded exponential backoff", () => {
    expect(computeExponentialBackoffMs(1)).toBe(2_000);
    expect(computeExponentialBackoffMs(2)).toBe(4_000);
    expect(computeExponentialBackoffMs(3)).toBe(8_000);
    expect(computeExponentialBackoffMs(10)).toBe(60_000);
  });
});

describe("testTelegramConnection", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("verifies bot via getMe with redirect:error, records network activity, and blocks under Airgap", async () => {
    const requests: Array<{ url: string; redirect?: RequestRedirect }> = [];
    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      requests.push({ url, redirect: init?.redirect });
      return jsonResponse({
        ok: true,
        result: {
          id: 123456789,
          is_bot: true,
          first_name: "LingerX Personal",
          username: "lingerx_personal_bot",
        },
      });
    });

    const okRes = await testTelegramConnection(
      { bot_token: TEST_BOT_TOKEN },
      { fetchImpl: fetchMock },
    );
    expect(okRes).toEqual({
      ok: true,
      botId: "123456789",
      botUsername: "lingerx_personal_bot",
      displayLabel: "LingerX Personal",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe(
      `https://api.telegram.org/bot${TEST_BOT_TOKEN}/getMe`,
    );
    expect(requests[0]!.redirect).toBe("error");

    // Verify sanitized network activity recorded with zero token leakage.
    const snap = getNodeAirgapSnapshot();
    expect(snap.activity_events.length).toBeGreaterThanOrEqual(1);
    const ev = snap.activity_events[0]!;
    expect(ev.source).toBe("channel");
    expect(ev.target).toBe("api.telegram.org");
    expect(JSON.stringify(ev)).not.toContain(TEST_BOT_TOKEN);

    // Enabling Air-Gapped Mode blocks pre-dial with 0 fetch calls and records airgap event.
    setNodeAirgapEnabled(true, "test", false);
    const blockedRes = await testTelegramConnection(
      { bot_token: TEST_BOT_TOKEN },
      { fetchImpl: fetchMock },
    );
    expect(blockedRes.ok).toBe(false);
    expect(blockedRes.errorCode).toBe("AIRGAP_BLOCKED");
    expect(requests).toHaveLength(1);
    expect(getNodeAirgapSnapshot().blocked_count).toBeGreaterThanOrEqual(1);
  });

  it("maps 401 Unauthorized without echoing bot token", async () => {
    const fetchMock: typeof fetch = vi.fn(async () =>
      jsonResponse(
        {
          ok: false,
          error_code: 401,
          description: `Unauthorized for bot${TEST_BOT_TOKEN}`,
        },
        401,
      ),
    );
    const res = await testTelegramConnection(
      { bot_token: TEST_BOT_TOKEN },
      { fetchImpl: fetchMock },
    );
    expect(res.ok).toBe(false);
    expect(res.errorCode).toBe("TELEGRAM_UNAUTHORIZED");
    expect(res.message).not.toContain(TEST_BOT_TOKEN);
  });
});

describe("TelegramBotAdapter + ChannelSupervisor end-to-end flows", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("handles owner pairing-code claim, rejects group chats and non-owners, supports inbound/outbound media and quote replies", async () => {
    const updatesQueue: TelegramUpdate[][] = [
      [
        // Group chat message: MUST be dropped silently.
        {
          update_id: 10,
          message: {
            message_id: 1,
            date: 1700000001,
            chat: { id: -1001, type: "group" },
            from: { id: 555, first_name: "Stranger" },
            text: "ABC234",
          },
        },
        // Unbound private DM with wrong code: claim fails, zero reply sent.
        {
          update_id: 11,
          message: {
            message_id: 2,
            date: 1700000002,
            chat: { id: 555, type: "private" },
            from: { id: 555, first_name: "Stranger" },
            text: "WRONG9",
          },
        },
        // Unbound private DM with correct pairing code: owner locks write-once + gets welcome!
        {
          update_id: 12,
          message: {
            message_id: 3,
            date: 1700000003,
            chat: { id: 777, type: "private" },
            from: { id: 777, first_name: "Alice", username: "alice_owner" },
            text: "/pair ABC234",
          },
        },
        // Stranger message after owner is bound: MUST be dropped without calling TeamHub!
        {
          update_id: 13,
          message: {
            message_id: 4,
            date: 1700000004,
            chat: { id: 555, type: "private" },
            from: { id: 555, first_name: "Stranger" },
            text: "steal secret room",
          },
        },
        // Owner sends a photo + caption + quoted reply.
        {
          update_id: 14,
          message: {
            message_id: 5,
            date: 1700000005,
            chat: { id: 777, type: "private" },
            from: { id: 777, first_name: "Alice", username: "alice_owner" },
            caption: "Check this screenshot",
            photo: [{ file_id: "photo_small", file_size: 4 }],
            reply_to_message: {
              message_id: 999,
              chat: { id: 777, type: "private" },
              text: "Previous agent reply",
            },
          },
        },
      ],
    ];

    const sentTelegramCalls: Array<{
      method: string;
      body?: Record<string, unknown>;
      isMultipart?: boolean;
    }> = [];
    const controller = new AbortController();

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      expect(init?.redirect).toBe("error");
      if (url.includes("/file/bot")) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
          status: 200,
          headers: { "content-type": "image/jpeg" },
        });
      }
      const method = url.split("/").pop()!;
      if (method === "getUpdates") {
        const next = updatesQueue.shift();
        if (next) {
          return jsonResponse({ ok: true, result: next });
        }
        controller.abort();
        throw new DOMException("Aborted", "AbortError");
      }
      if (method === "getFile") {
        return jsonResponse({
          ok: true,
          result: {
            file_id: "photo_small",
            file_size: 4,
            file_path: "photos/shot.jpg",
          },
        });
      }
      const isMultipart = init?.body instanceof FormData;
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : undefined;
      sentTelegramCalls.push({ method, body, isMultipart });
      return jsonResponse({
        ok: true,
        result: {
          message_id: 500 + sentTelegramCalls.length,
          chat: { id: 777, type: "private" },
        },
      });
    });

    const claims: Array<{ sender: string; code: string }> = [];
    const inbounds: Array<{
      senderExternalId: string;
      text: string;
      quotedText?: string;
      attachments?: number;
    }> = [];

    const adapter = new TelegramBotAdapter({
      bindingId: "imc_tg_1",
      botToken: TEST_BOT_TOKEN,
      logger: silentLogger(),
      fetchImpl: fetchMock,
      sleepImpl: async () => undefined,
    });

    await adapter.start({
      signal: controller.signal,
      onClaimPairing: async (input) => {
        claims.push({ sender: input.senderExternalId, code: input.code });
        if (input.code === "ABC234") {
          return {
            claimed: true,
            remoteUserId: input.senderExternalId,
            reason: "claimed",
          };
        }
        return { claimed: false, reason: "invalid_code" };
      },
      onInbound: async (msg) => {
        inbounds.push({
          senderExternalId: msg.senderExternalId,
          text: msg.text,
          quotedText: msg.quotedText,
          attachments: msg.attachments?.length ?? 0,
        });
        return true;
      },
      onStatus: async () => true,
    });

    expect(claims).toEqual([
      { sender: "555", code: "WRONG9" },
      { sender: "777", code: "ABC234" },
    ]);
    // Only ONE greeting sent (to owner 777); stranger 555 got ZERO replies!
    const sendMsgCalls = sentTelegramCalls.filter(
      (c) => c.method === "sendMessage",
    );
    expect(sendMsgCalls).toHaveLength(1);
    expect(sendMsgCalls[0]!.body?.chat_id).toBe("777");
    expect(String(sendMsgCalls[0]!.body?.text)).toContain(
      "Connected to LingerX",
    );

    // Only owner 777's inbound photo+caption+quote reached onInbound!
    expect(inbounds).toEqual([
      {
        senderExternalId: "777",
        text: "Check this screenshot",
        quotedText: "Previous agent reply",
        attachments: 1,
      },
    ]);

    // Verify outbound media routes PNG -> sendPhoto, OGG -> sendVoice, PDF -> sendDocument.
    const photoRes = await adapter.sendMedia({
      filename: "diagram.png",
      mediaType: "image/png",
      bytes: new Uint8Array([1, 2, 3]),
      roomSeq: 1,
      teamHubMessageId: "msg_1",
    });
    const voiceRes = await adapter.sendMedia({
      filename: "reply.ogg",
      mediaType: "audio/ogg",
      bytes: new Uint8Array([4, 5, 6]),
      roomSeq: 2,
      teamHubMessageId: "msg_2",
    });
    const docRes = await adapter.sendMedia({
      filename: "report.pdf",
      mediaType: "application/pdf",
      bytes: new Uint8Array([7, 8, 9]),
      roomSeq: 3,
      teamHubMessageId: "msg_3",
    });
    expect(photoRes.ok).toBe(true);
    expect(voiceRes.ok).toBe(true);
    expect(docRes.ok).toBe(true);
    expect(sentTelegramCalls.map((c) => c.method)).toContain("sendPhoto");
    expect(sentTelegramCalls.map((c) => c.method)).toContain("sendVoice");
    expect(sentTelegramCalls.map((c) => c.method)).toContain("sendDocument");
  });

  it("renders Inline Keyboard approval cards, answers callback_query immediately, and blocks duplicate submissions via CAS", async () => {
    const decisionId = "dec_tg_approve_1";
    const tag = telegramCardDecisionTag(decisionId);
    const callbackData = `ap:${tag}:1:1`;

    let outboundServed = false;
    const decisionsSubmitted: Array<{ decisionId: string; decision: string }> =
      [];
    const statusReports: InternalIMChannelStatusReport[] = [];

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async (): Promise<
        readonly InternalIMChannelBinding[]
      > => [
        {
          id: "imc_tg_card",
          tenant_id: "ten_1",
          account_id: "acc_1",
          human_actor_id: "act_h",
          provider: "telegram",
          enabled: true,
          credentials: { bot_token: TEST_BOT_TOKEN },
          config: { remote_user_id: "777", bot_username: "card_bot" },
          adapter_state: { chat_id: "777" },
          another_me_actor_id: "act_am",
          another_me_room_id: "room_tg",
          outbound_room_id: "room_tg",
          outbound_room_seq: 0,
          runtime_status: "starting",
        },
      ],
      reportStatus: async (_id, report) => {
        statusReports.push(report);
        return true;
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message", room_id: "room_tg" },
      }),
      decideCard: async (_bindingId, id, req) => {
        decisionsSubmitted.push({ decisionId: id, decision: req.decision });
        return "ok";
      },
      listOutbound: async (): Promise<InternalIMChannelOutboundPage> => {
        if (outboundServed) {
          return {
            room_id: "room_tg",
            another_me_actor_id: "act_am",
            human_actor_id: "act_h",
            latest_room_seq: 1,
            has_more: false,
            items: [],
          };
        }
        outboundServed = true;
        return {
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: [
            {
              room_seq: 1,
              event_type: "message_created",
              message_id: "msg_card_1",
              author_actor_id: "act_am",
              author_kind: "agent",
              message_kind: "conversation",
              raw_message: "@Owner Approval needed: Deploy v2?",
              card: {
                kind: "runtime_permission",
                status: "pending",
                title: "Deploy v2?",
                decision_id: decisionId,
                version: 1,
                decision_owner: { id: "act_h" },
              },
            },
          ],
        };
      },
    };

    const telegramMethods: Array<{
      method: string;
      body: Record<string, unknown>;
    }> = [];
    let pollStep = 0;
    let releaseSecondPoll!: () => void;
    const secondPollReady = new Promise<void>((r) => {
      releaseSecondPoll = r;
    });

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop()!;
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        pollStep += 1;
        if (pollStep === 1) {
          // Wait until outbound card has been sent so callback references active card.
          await secondPollReady;
          return jsonResponse({
            ok: true,
            result: [
              // First tap on Approve button
              {
                update_id: 101,
                callback_query: {
                  id: "cbq_1",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 88,
                    chat: { id: 777, type: "private" },
                  },
                  data: callbackData,
                },
              },
              // Duplicate tap on the exact same Approve button: MUST NOT double-submit!
              {
                update_id: 102,
                callback_query: {
                  id: "cbq_2",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 88,
                    chat: { id: 777, type: "private" },
                  },
                  data: callbackData,
                },
              },
            ],
          });
        }
        return await new Promise<Response>((_res, rej) => {
          init?.signal?.addEventListener("abort", () =>
            rej(new DOMException("Aborted", "AbortError")),
          );
        });
      }
      telegramMethods.push({ method, body });
      if (method === "sendMessage" && body.reply_markup) {
        releaseSecondPoll();
      }
      return jsonResponse({
        ok: true,
        result: method === "sendMessage" ? { message_id: 88 } : true,
      });
    });

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      registry: createDefaultChannelProviderRegistry(),
      fetchImpl: fetchMock,
    });
    await supervisor.reconcile();

    // Wait briefly for callback_query batch to settle.
    await vi.waitFor(() => {
      expect(decisionsSubmitted).toHaveLength(1);
    });
    await supervisor.stop();

    // 1. Outbound message included inline_keyboard.
    const cardSend = telegramMethods.find(
      (m) => m.method === "sendMessage" && m.body.reply_markup,
    );
    expect(cardSend).toBeDefined();

    // 2. BOTH callback queries got answerCallbackQuery immediately (no hanging spinner).
    const answers = telegramMethods.filter(
      (m) => m.method === "answerCallbackQuery",
    );
    expect(answers.map((a) => a.body.callback_query_id)).toEqual([
      "cbq_1",
      "cbq_2",
    ]);

    // 3. Decision was submitted EXACTLY ONCE (CAS prevented duplicate submission).
    expect(decisionsSubmitted).toEqual([{ decisionId, decision: "approve" }]);

    // 4. Inline keyboard cleared after submission.
    const edits = telegramMethods.filter(
      (m) => m.method === "editMessageReplyMarkup",
    );
    expect(edits.length).toBeGreaterThanOrEqual(1);
    expect(statusReports.some((r) => r.clear_pending_card)).toBe(true);
  });

  it("reports 409 conflict and 401 auth_expired cleanly and stops polling after 401", async () => {
    const reported: Array<{ status: string; errorCode?: string | null }> = [];
    let calls = 0;
    let authExpiredSleepCount = 0;
    const controller = new AbortController();

    const fetchMock: typeof fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse(
          {
            ok: false,
            error_code: 409,
            description: "Conflict: terminated by other getUpdates request",
          },
          409,
        );
      }
      return jsonResponse(
        { ok: false, error_code: 401, description: "Unauthorized" },
        401,
      );
    });

    const adapter = new TelegramBotAdapter({
      bindingId: "imc_tg_err",
      botToken: TEST_BOT_TOKEN,
      remoteUserId: "777",
      logger: silentLogger(),
      fetchImpl: fetchMock,
      sleepImpl: async (ms) => {
        if (ms === 7) {
          authExpiredSleepCount += 1;
          // Allow one extra loop iteration after 401 to prove getUpdates is NOT called again.
          if (authExpiredSleepCount >= 2) {
            controller.abort();
          }
        }
      },
      conflictBackoffMs: 1,
      authExpiredSleepMs: 7,
    });

    await adapter.start({
      signal: controller.signal,
      onInbound: async () => true,
      onStatus: async (update) => {
        reported.push({
          status: update.runtimeStatus,
          errorCode: update.errorCode,
        });
        return true;
      },
    });

    expect(reported).toEqual([
      {
        status: "conflict",
        errorCode: "TELEGRAM_CONFLICT",
      },
      {
        status: "auth_expired",
        errorCode: "TELEGRAM_UNAUTHORIZED",
      },
    ]);
    expect(calls).toBe(2);
    expect(adapter.canSend()).toEqual({
      ok: false,
      errorCode: "TELEGRAM_UNAUTHORIZED",
      runtimeStatus: "auth_expired",
    });
  });

  it("immediately suspends Telegram long-polling when Air-Gapped Mode turns ON and resumes when OFF", async () => {
    const httpHost = await startHttpHost({ host: "127.0.0.1", port: 0 });
    const seed = "0123456789abcdef0123456789abcdef-tg-airgap-seed";
    const env = { LINGER_SECRET_SEED: seed };
    const mgmtToken = serviceCredential("node-services-internal", env)!;

    let pollCount = 0;
    let abortedCount = 0;
    let resolveFirstPoll!: () => void;
    let resolveSecondPoll!: () => void;
    const firstPollStarted = new Promise<void>((r) => {
      resolveFirstPoll = r;
    });
    const secondPollStarted = new Promise<void>((r) => {
      resolveSecondPoll = r;
    });

    const fetchMock: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/getUpdates")) {
        pollCount += 1;
        if (pollCount === 1) resolveFirstPoll();
        if (pollCount === 2) resolveSecondPoll();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            abortedCount += 1;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      return jsonResponse({ ok: true, result: [] });
    });

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        {
          id: "imc_tg_airgap",
          tenant_id: "ten_1",
          account_id: "acc_1",
          human_actor_id: "act_h",
          provider: "telegram",
          enabled: true,
          credentials: { bot_token: TEST_BOT_TOKEN },
          config: { remote_user_id: "777" },
          adapter_state: { chat_id: "777" },
          outbound_room_seq: 0,
          runtime_status: "starting",
        },
      ],
      reportStatus: async () => true,
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async () => ({
        room_id: "room_tg",
        another_me_actor_id: "act_am",
        human_actor_id: "act_h",
        latest_room_seq: 0,
        has_more: false,
        items: [],
      }),
    };

    const service = await startChannelsService({
      http: httpHost,
      logger: silentLogger(),
      config: {
        teamHubBaseUrl: "http://127.0.0.1:1",
        teamHubCredential: "unused",
        managementCredential: mgmtToken,
      },
      teamHub,
      fetchImpl: fetchMock,
    });
    httpHost.finishStartup();
    service.started();

    try {
      await firstPollStarted;
      expect(pollCount).toBe(1);

      // Turn Air-Gapped Mode ON -> active long-poll MUST abort immediately and /v1/channels/test MUST return 403.
      setNodeAirgapEnabled(true, "test", false);
      await vi.waitFor(() => {
        expect(abortedCount).toBeGreaterThanOrEqual(1);
      });

      const testRes = await fetch(`${httpHost.url}/v1/channels/test`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mgmtToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          provider: "telegram",
          credentials: { bot_token: TEST_BOT_TOKEN },
        }),
      });
      expect(testRes.status).toBe(403);

      // Turn Air-Gapped Mode OFF -> Telegram long-poll resumes automatically!
      setNodeAirgapEnabled(false, "test", false);
      await secondPollStarted;
      expect(pollCount).toBeGreaterThanOrEqual(2);
    } finally {
      await service.stop();
      await httpHost.close();
    }
  });
});
