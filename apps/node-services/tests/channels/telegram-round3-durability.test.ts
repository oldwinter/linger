import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import {
  TelegramBotAdapter,
  telegramCardDecisionTag,
} from "../../src/channels/providers/telegram/index.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelOutboundPage,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";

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

function makeTelegramBinding(
  overrides: Partial<InternalIMChannelBinding> = {},
): InternalIMChannelBinding {
  return {
    id: "imc_tg_r3",
    tenant_id: "ten_1",
    account_id: "acc_1",
    human_actor_id: "act_h",
    provider: "telegram",
    enabled: true,
    credentials: { bot_token: TEST_BOT_TOKEN },
    config: { remote_user_id: "777", bot_id: "123456789" },
    adapter_state: { chat_id: "777" },
    another_me_actor_id: "act_am",
    another_me_room_id: "room_tg",
    outbound_room_id: "room_tg",
    outbound_room_seq: 1,
    runtime_status: "connected",
    ...overrides,
  };
}

describe("Telegram + Channels Round-3 durability regressions (P1-5, P1-6, P1-7)", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("persists Q2 sent receipt immediately so a restart after final pending_card commit failure never resends Q2 (P1-5)", async () => {
    const decisionId = "dec_p15_restart_receipt";
    const tag = telegramCardDecisionTag(decisionId);
    const initialQuestionCard = {
      kind: "question" as const,
      decisionId,
      version: 2,
      title: "Two-step Wizard",
      currentIndex: 0,
      questions: [
        {
          id: "q1",
          prompt: "Step 1",
          input: "radio" as const,
          options: [
            { id: "a", label: "Alpha" },
            { id: "b", label: "Beta" },
          ],
        },
        {
          id: "q2",
          prompt: "Step 2",
          input: "radio" as const,
          options: [
            { id: "x", label: "Xray" },
            { id: "y", label: "Yankee" },
          ],
        },
      ],
      answers: {},
    };

    let persistedAdapterState: Record<string, unknown> = {
      chat_id: "777",
      active_card_ref: {
        tag,
        decisionId,
        kind: "question",
        version: 2,
        stepIndex: 0,
        messageId: 500,
        selectedCheckboxes: [],
      },
    };
    let persistedPendingCard: Record<string, unknown> | undefined =
      initialQuestionCard;
    let q2SendCount = 0;
    let failFinalQ2Commit = true;
    let finalCommitFailedOnce!: () => void;
    const finalCommitFailedGate = new Promise<void>((r) => {
      finalCommitFailedOnce = r;
    });
    const submitted: Array<{
      decisionId: string;
      answers?: Record<string, unknown>;
    }> = [];

    const makeTeamHub = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [
        makeTelegramBinding({
          id: "imc_tg_p15_restart",
          adapter_state: structuredClone(persistedAdapterState),
          ...(persistedPendingCard
            ? { pending_card: structuredClone(persistedPendingCard) }
            : {}),
        }),
      ],
      reportStatus: async (_id, report) => {
        if (
          failFinalQ2Commit &&
          (report.pending_card as { currentIndex?: number } | undefined)
            ?.currentIndex === 1
        ) {
          finalCommitFailedOnce();
          return false;
        }
        if (report.adapter_state_patch) {
          persistedAdapterState = {
            ...persistedAdapterState,
            ...report.adapter_state_patch,
          };
        }
        if (report.clear_pending_card) {
          persistedPendingCard = undefined;
        } else if (report.pending_card) {
          persistedPendingCard = structuredClone(report.pending_card);
        }
        return true;
      },
      checkDecisionOpen: async () => "open",
      decideCard: async (_id, id, req) => {
        submitted.push({
          decisionId: id,
          ...(req.answers ? { answers: req.answers } : {}),
        });
        return "ok";
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async () => undefined,
    });

    // Process 1: receives Q1 click (7004), sends Q2 (msg 501), persists receipt, then final commit FAILS!
    let p1Poll = 0;
    const fetchProc1: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        p1Poll += 1;
        if (p1Poll === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 7004,
                callback_query: {
                  id: "cbq_q1_pick",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 500,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qr:${tag}:2:0:0`,
                },
              },
            ],
          });
        }
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendMessage") {
        q2SendCount += 1;
        return jsonResponse({
          ok: true,
          result: { message_id: 501, date: 1735000700 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup1 = new ChannelSupervisor({
      teamHub: makeTeamHub(),
      logger: silentLogger(),
      createAdapter: (binding) =>
        new TelegramBotAdapter({
          bindingId: binding.id,
          botToken: TEST_BOT_TOKEN,
          botId: "123456789",
          remoteUserId: "777",
          initialState: binding.adapter_state,
          initialPendingCard: binding.pending_card as never,
          logger: silentLogger(),
          fetchImpl: fetchProc1,
          sleepImpl: async () => undefined,
        }),
    });

    await sup1.reconcile();
    await finalCommitFailedGate;
    // Crash/stop Process 1 immediately after final commit failure!
    await sup1.stop();

    expect(q2SendCount).toBe(1);
    // Durable Q2 sent receipt MUST already be stored in persistedAdapterState while active_card_ref still points to Q1 (500)!
    expect(persistedAdapterState.pending_question_delivery).toMatchObject({
      decisionId,
      version: 2,
      stepIndex: 1,
      cardSent: true,
      sentMessageId: 501,
    });
    expect(
      (persistedAdapterState.active_card_ref as { messageId?: number })
        ?.messageId,
    ).toBe(500);
    expect(
      (persistedPendingCard as { currentIndex?: number })?.currentIndex,
    ).toBe(0);

    // Process 2: cold restart after TeamHub recovers! Replays 7004 (Q1) + 7005 (Q2 button on msg 501).
    failFinalQ2Commit = false;
    let p2Poll = 0;
    const fetchProc2: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        p2Poll += 1;
        if (p2Poll === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 7004,
                callback_query: {
                  id: "cbq_q1_pick",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 500,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qr:${tag}:2:0:0`,
                },
              },
              {
                update_id: 7005,
                callback_query: {
                  id: "cbq_q2_pick",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 501,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qr:${tag}:2:1:1`,
                },
              },
            ],
          });
        }
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendMessage") {
        q2SendCount += 1;
        return jsonResponse({
          ok: true,
          result: { message_id: 502, date: 1735000705 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup2 = new ChannelSupervisor({
      teamHub: makeTeamHub(),
      logger: silentLogger(),
      createAdapter: (binding) =>
        new TelegramBotAdapter({
          bindingId: binding.id,
          botToken: TEST_BOT_TOKEN,
          botId: "123456789",
          remoteUserId: "777",
          initialState: binding.adapter_state,
          initialPendingCard: binding.pending_card as never,
          logger: silentLogger(),
          fetchImpl: fetchProc2,
          sleepImpl: async () => undefined,
        }),
    });

    await sup2.reconcile();
    await vi.waitFor(() => {
      expect(submitted).toHaveLength(1);
    });
    await sup2.stop();

    // Q2 was NEVER resent across the restart!
    expect(q2SendCount).toBe(1);
    expect(persistedAdapterState.pending_question_delivery).toBeNull();
    expect(submitted).toEqual([{ decisionId, answers: { q1: "a", q2: "y" } }]);
  });

  it("never advances outbound watermark when attachments or fallback notices hit consecutive 5xx, while terminating permanent 4xx rejections (P1-6)", async () => {
    // Part A: Document upload hits consecutive 502s -> MUST NOT fall back or advance watermark; recovers cleanly on retry.
    const reportsA: InternalIMChannelStatusReport[] = [];
    let doc502Attempts = 0;
    const sentFallbackTextsA: string[] = [];

    const fetchDoc502: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendDocument") {
        doc502Attempts += 1;
        if (doc502Attempts <= 2) {
          return jsonResponse(
            { ok: false, error_code: 502, description: "Bad Gateway" },
            502,
          );
        }
        return jsonResponse({ ok: true, result: { message_id: 910 } });
      }
      if (method === "sendMessage") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text?: string;
        };
        sentFallbackTextsA.push(body.text ?? "");
        return jsonResponse({ ok: true, result: { message_id: 911 } });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const docEvents: InternalIMChannelOutboundPage["items"] = [
      {
        room_seq: 1,
        event_type: "message_created",
        message_id: "m_doc_502",
        author_actor_id: "act_am",
        author_kind: "agent",
        message_kind: "conversation",
        documents: [
          {
            document_id: "doc_502",
            filename: "report.pdf",
            media_type: "application/pdf",
          },
        ],
      },
    ];

    const supA = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_p16_doc502",
            outbound_room_seq: 0,
          }),
        ],
        reportStatus: async (_id, report) => {
          reportsA.push(report);
          return true;
        },
        downloadDocument: async () => ({
          bytes: new Uint8Array([37, 80, 68, 70]),
          filename: "report.pdf",
          mediaType: "application/pdf",
        }),
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: docEvents.filter((ev) => ev.room_seq > afterSeq),
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchDoc502,
    });

    await supA.reconcile();
    await vi.waitFor(() => {
      expect(doc502Attempts).toBe(2);
    });
    // Consecutive 502s MUST NOT advance watermark or replace real document with fallback text!
    expect(reportsA.some((r) => r.outbound_room_seq === 1)).toBe(false);
    expect(sentFallbackTextsA).toEqual([]);

    // Next drain succeeds and only THEN advances outbound_room_seq to 1.
    supA.wakeRoom("room_tg");
    await vi.waitFor(() => {
      expect(reportsA.some((r) => r.outbound_room_seq === 1)).toBe(true);
    });
    await supA.stop();
    expect(doc502Attempts).toBe(3);

    // Part B: Permanent 400 on attachment triggers fallback text; consecutive 503 on fallback text
    // MUST NOT advance watermark until fallback text actually delivers (or gets permanent 4xx).
    const reportsB: InternalIMChannelStatusReport[] = [];
    let fallbackAttempts = 0;
    const deliveredFallbackB: string[] = [];

    const fetchFallback503: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendDocument") {
        // Permanent 400 triggers fallback notice.
        return jsonResponse(
          {
            ok: false,
            error_code: 400,
            description: "Bad Request: file invalid",
          },
          400,
        );
      }
      if (method === "sendMessage") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text?: string;
        };
        if (body.text?.startsWith("Open Linger to view")) {
          fallbackAttempts += 1;
          if (fallbackAttempts <= 2) {
            return jsonResponse(
              {
                ok: false,
                error_code: 503,
                description: "Service Unavailable",
              },
              503,
            );
          }
          deliveredFallbackB.push(body.text);
        }
        return jsonResponse({ ok: true, result: { message_id: 920 } });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const htmlEvents: InternalIMChannelOutboundPage["items"] = [
      {
        room_seq: 1,
        event_type: "message_created",
        message_id: "m_html_fallback_503",
        author_actor_id: "act_am",
        author_kind: "agent",
        message_kind: "conversation",
        raw_message:
          "<!doctype html><html><head><title>Metrics</title></head><body>OK</body></html>",
      },
    ];

    const supB = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_p16_fb503",
            outbound_room_seq: 0,
          }),
        ],
        reportStatus: async (_id, report) => {
          reportsB.push(report);
          return true;
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: htmlEvents.filter((ev) => ev.room_seq > afterSeq),
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchFallback503,
    });

    await supB.reconcile();
    await vi.waitFor(() => {
      expect(fallbackAttempts).toBe(2);
    });
    // Consecutive 503s on fallback text MUST hold outbound watermark!
    expect(reportsB.some((r) => r.outbound_room_seq === 1)).toBe(false);
    expect(deliveredFallbackB).toEqual([]);

    // Next drain delivers fallback notice and commits watermark.
    supB.wakeRoom("room_tg");
    await vi.waitFor(() => {
      expect(reportsB.some((r) => r.outbound_room_seq === 1)).toBe(true);
    });
    await supB.stop();
    expect(deliveredFallbackB).toEqual([
      "Open Linger to view HTML page: metrics.html",
    ]);

    // Part C: Permanent 400 rejection on both attachment and fallback text DOES terminate and advance watermark.
    const reportsC: InternalIMChannelStatusReport[] = [];
    const fetchPermanent400: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendDocument" || method === "sendMessage") {
        return jsonResponse(
          { ok: false, error_code: 400, description: "Bad Request: rejected" },
          400,
        );
      }
      return jsonResponse({ ok: true, result: true });
    });
    const supC = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_p16_perm400",
            outbound_room_seq: 0,
          }),
        ],
        reportStatus: async (_id, report) => {
          reportsC.push(report);
          return true;
        },
        downloadDocument: async () => ({
          bytes: new Uint8Array([1, 2, 3]),
          filename: "bad.pdf",
          mediaType: "application/pdf",
        }),
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: docEvents.filter((ev) => ev.room_seq > afterSeq),
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchPermanent400,
    });
    await supC.reconcile();
    await vi.waitFor(() => {
      expect(reportsC.some((r) => r.outbound_room_seq === 1)).toBe(true);
    });
    await supC.stop();
  });

  it("separates cardSent from cardPersisted, backfilling pending_card + active_card_ref across failed writes without resending the card before advancing watermark (P1-7)", async () => {
    let cardSendCount = 0;
    let remainingWriteFailures = 4; // Fails BOTH attempts in Round 1 AND BOTH attempts in Round 2!
    const writeAttempts: InternalIMChannelStatusReport[] = [];
    let persistedPendingCard: Record<string, unknown> | undefined;
    let persistedAdapterState: Record<string, unknown> = { chat_id: "777" };
    let persistedSeq = 0;

    const fetchCard: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendMessage") {
        cardSendCount += 1;
        return jsonResponse({
          ok: true,
          result: { message_id: 888, date: 1735000600 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const cardEvents: InternalIMChannelOutboundPage["items"] = [
      {
        room_seq: 1,
        event_type: "message_created",
        message_id: "m_card_p17",
        author_actor_id: "act_am",
        author_kind: "agent",
        message_kind: "conversation",
        card: {
          card_type: "personal_notice",
          intent: "decision_requested",
          decision_id: "dec_p17_sep",
          version: 1,
          kind: "runtime_permission",
          title: "Run production migration?",
          status: "pending",
          decision_owner: {
            id: "act_h",
            kind: "human",
            display_name: "Alice",
          },
        },
      },
    ];

    const sup = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_p17_sep",
            outbound_room_seq: 0,
            adapter_state: persistedAdapterState,
          }),
        ],
        reportStatus: async (_id, report) => {
          if (report.touch_outbound) {
            writeAttempts.push(structuredClone(report));
            if (remainingWriteFailures > 0) {
              remainingWriteFailures -= 1;
              return false;
            }
            if (report.pending_card) {
              persistedPendingCard = structuredClone(report.pending_card);
            }
            if (report.adapter_state_patch) {
              persistedAdapterState = {
                ...persistedAdapterState,
                ...report.adapter_state_patch,
              };
            }
            if (report.outbound_room_seq !== undefined) {
              persistedSeq = report.outbound_room_seq;
            }
          }
          return true;
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: cardEvents.filter((ev) => ev.room_seq > afterSeq),
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchCard,
    });

    // Round 1: sends card once, fails 2 reportStatus writes -> watermark MUST stay 0!
    await sup.reconcile();
    await vi.waitFor(() => {
      expect(writeAttempts).toHaveLength(2);
    });
    expect(cardSendCount).toBe(1);
    expect(persistedSeq).toBe(0);
    expect(persistedPendingCard).toBeUndefined();

    // Round 2: retries reportStatus (fails 2 more times) -> MUST NOT resend card, MUST still carry pending_card + active_card_ref, watermark STILL 0!
    sup.wakeRoom("room_tg");
    await vi.waitFor(() => {
      expect(writeAttempts).toHaveLength(4);
    });
    expect(cardSendCount).toBe(1);
    expect(persistedSeq).toBe(0);
    expect(persistedPendingCard).toBeUndefined();

    // Round 3: reportStatus finally succeeds -> MUST STILL NOT resend card, persists pending_card + active_card_ref + promptedAtMs AND commits watermark!
    sup.wakeRoom("room_tg");
    await vi.waitFor(() => {
      expect(persistedSeq).toBe(1);
    });
    await sup.stop();

    expect(cardSendCount).toBe(1);
    expect(writeAttempts).toHaveLength(5);
    // Every single retry attempt carried BOTH pending_card (with promptedAtMs) AND active_card_ref!
    for (const attempt of writeAttempts) {
      expect(attempt.pending_card).toMatchObject({
        decisionId: "dec_p17_sep",
        promptedAtMs: 1735000600 * 1000,
      });
      expect(attempt.adapter_state_patch).toMatchObject({
        active_card_ref: {
          decisionId: "dec_p17_sep",
          messageId: 888,
        },
        outbound_progress: null,
      });
    }
    expect(persistedPendingCard).toMatchObject({
      decisionId: "dec_p17_sep",
      promptedAtMs: 1735000600 * 1000,
    });
    expect(persistedAdapterState.active_card_ref).toMatchObject({
      decisionId: "dec_p17_sep",
      messageId: 888,
    });

    // Part B: Card WITH trailing document whose pre-media cardReport fails twice in Round 1:
    // MUST NOT resend card or upload document until cardPersisted succeeds in Round 2,
    // and only commits watermark once both cardPersisted and trailing document succeed.
    let trailCardSends = 0;
    let trailDocSends = 0;
    let trailCardPersistFailures = 2;
    let trailPersistedSeq = 0;
    let trailPersistedCard: Record<string, unknown> | undefined;
    let trailPersistedRef: Record<string, unknown> | undefined;

    const fetchTrail: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendMessage") {
        trailCardSends += 1;
        return jsonResponse({
          ok: true,
          result: { message_id: 889, date: 1735000610 },
        });
      }
      if (method === "sendDocument") {
        trailDocSends += 1;
        return jsonResponse({ ok: true, result: { message_id: 890 } });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const trailEvents: InternalIMChannelOutboundPage["items"] = [
      {
        room_seq: 1,
        event_type: "message_created",
        message_id: "m_card_trail_p17",
        author_actor_id: "act_am",
        author_kind: "agent",
        message_kind: "conversation",
        card: {
          card_type: "personal_notice",
          intent: "decision_requested",
          decision_id: "dec_p17_trail",
          version: 1,
          kind: "runtime_permission",
          title: "Approve with attachment?",
          status: "pending",
          decision_owner: {
            id: "act_h",
            kind: "human",
            display_name: "Alice",
          },
        },
        documents: [
          {
            document_id: "doc_p17",
            filename: "plan.txt",
            media_type: "text/plain",
          },
        ],
      },
    ];

    let trailCardReportCalls = 0;
    const supTrail = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_p17_trail",
            outbound_room_seq: 0,
          }),
        ],
        reportStatus: async (_id, report) => {
          if (report.pending_card) {
            trailCardReportCalls += 1;
            if (trailCardPersistFailures > 0) {
              trailCardPersistFailures -= 1;
              return false;
            }
            trailPersistedCard = structuredClone(report.pending_card);
            const patch = report.adapter_state_patch as
              | { active_card_ref?: Record<string, unknown> }
              | undefined;
            if (patch?.active_card_ref) {
              trailPersistedRef = structuredClone(patch.active_card_ref);
            }
          }
          if (report.outbound_room_seq !== undefined) {
            trailPersistedSeq = report.outbound_room_seq;
          }
          return true;
        },
        downloadDocument: async () => ({
          bytes: new Uint8Array([79, 75]),
          filename: "plan.txt",
          mediaType: "text/plain",
        }),
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: trailEvents.filter((ev) => ev.room_seq > afterSeq),
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchTrail,
    });

    await supTrail.reconcile();
    await vi.waitFor(() => {
      expect(trailCardReportCalls).toBe(2);
    });
    expect(trailCardSends).toBe(1);
    expect(trailDocSends).toBe(0);
    expect(trailPersistedSeq).toBe(0);

    supTrail.wakeRoom("room_tg");
    await vi.waitFor(() => {
      expect(trailPersistedSeq).toBe(1);
    });
    await supTrail.stop();

    expect(trailCardSends).toBe(1);
    expect(trailDocSends).toBe(1);
    expect(trailPersistedCard).toMatchObject({
      decisionId: "dec_p17_trail",
      promptedAtMs: 1735000610 * 1000,
    });
    expect(trailPersistedRef).toMatchObject({
      decisionId: "dec_p17_trail",
      messageId: 889,
    });
  });
});
