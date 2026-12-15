import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import {
  TelegramBotAdapter,
  telegramCardDecisionTag,
  type TelegramUpdate,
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
    id: "imc_tg_r4",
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

describe("Telegram + Channels Round-4 WAL pre-write and recovery regressions (P0-A, P1-B, P1-C, Pairing Guard)", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("persists pending_card_transition WAL before sending new cards and blocks cold-start plain-text '1' from mis-approving old cards before outbound catch-up (P0-A)", async () => {
    // Part A: If pre-send pending_card_transition WAL persistence fails, NEVER send the new card!
    let walFailSendAttempts = 0;
    let walWriteAttempts = 0;
    const fetchWalFail: typeof fetch = vi.fn(async (input, init) => {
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
        walFailSendAttempts += 1;
        return jsonResponse({
          ok: true,
          result: { message_id: 400, date: 1735001000 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const newCardEvent: InternalIMChannelOutboundPage["items"][number] = {
      room_seq: 2,
      event_type: "message_created",
      message_id: "m_card_b",
      author_actor_id: "act_am",
      author_kind: "agent",
      message_kind: "conversation",
      card: {
        card_type: "personal_notice",
        intent: "decision_requested",
        decision_id: "dec_new_card_b",
        version: 1,
        kind: "runtime_permission",
        title: "Deploy to production?",
        status: "pending",
        decision_owner: {
          id: "act_h",
          kind: "human",
          display_name: "Alice",
        },
      },
    };

    const supWalFail = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r4_wal_fail",
            outbound_room_seq: 1,
          }),
        ],
        reportStatus: async (_id, report) => {
          const patch = report.adapter_state_patch as
            | { pending_card_transition?: unknown }
            | undefined;
          if (patch?.pending_card_transition) {
            walWriteAttempts += 1;
            return false;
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
          latest_room_seq: 2,
          has_more: false,
          items: afterSeq < 2 ? [newCardEvent] : [],
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchWalFail,
    });

    await supWalFail.reconcile();
    await vi.waitFor(() => {
      expect(walWriteAttempts).toBeGreaterThanOrEqual(1);
    });
    await supWalFail.stop();
    expect(walFailSendAttempts).toBe(0);

    // Part B: Process 1 starts with old Card A persisted at seq 1.
    // Seq 2 sends Card B: WAL pending_card_transition persists, Card B is sent to Telegram,
    // then post-send reportStatus fails and Process 1 crashes!
    const oldCardA = {
      kind: "approval" as const,
      decisionId: "dec_old_card_a",
      version: 1,
      title: "Old dangerous action",
      decisionKind: "runtime_permission",
      promptedAtMs: 1735001000 * 1000,
    };
    const oldTag = telegramCardDecisionTag(oldCardA.decisionId);
    let persistedSeq = 1;
    let persistedPendingCard: Record<string, unknown> | undefined = oldCardA;
    let persistedAdapterState: Record<string, unknown> = {
      chat_id: "777",
      active_card_ref: {
        tag: oldTag,
        decisionId: oldCardA.decisionId,
        kind: "approval",
        version: 1,
        messageId: 401,
        selectedCheckboxes: [],
      },
    };

    let postWriteFailures = 0;
    let postWriteFailedTwice!: () => void;
    const postWriteFailedGate = new Promise<void>((r) => {
      postWriteFailedTwice = r;
    });
    let cardBSends = 0;

    const fetchProc1: typeof fetch = vi.fn(async (input, init) => {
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
        cardBSends += 1;
        return jsonResponse({
          ok: true,
          result: { message_id: 402, date: 1735001010 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup1 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r4_cold",
            outbound_room_seq: persistedSeq,
            pending_card: structuredClone(persistedPendingCard),
            adapter_state: structuredClone(persistedAdapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
          if (report.touch_outbound) {
            postWriteFailures += 1;
            if (postWriteFailures >= 2) {
              postWriteFailedTwice();
            }
            return false;
          }
          if (report.adapter_state_patch) {
            persistedAdapterState = {
              ...persistedAdapterState,
              ...report.adapter_state_patch,
            };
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
          latest_room_seq: 2,
          has_more: false,
          items: afterSeq < 2 ? [newCardEvent] : [],
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchProc1,
    });

    await sup1.reconcile();
    await postWriteFailedGate;
    await sup1.stop();

    expect(cardBSends).toBe(1);
    expect(persistedSeq).toBe(1);
    expect(persistedPendingCard?.decisionId).toBe("dec_old_card_a");
    expect(persistedAdapterState.pending_card_transition).toMatchObject({
      roomId: "room_tg",
      roomSeq: 2,
      decisionId: "dec_new_card_b",
      version: 1,
      cardKind: "approval",
      messageId: "m_card_b",
    });

    // Process 2 cold-starts while TeamHub's listOutbound initially fails once (outbound catch-up NOT finished yet!).
    // Telegram immediately delivers plain-text "1" (sent AFTER Card B at 1735001015 > Card A's 1735001000).
    // Process 2 MUST NOT approve dec_old_card_a and MUST NOT advance update_offset before catch-up!
    let allowOutboundCatchUp = false;
    let outboundCallsP2 = 0;
    const decisionsSubmitted: string[] = [];
    const inboundsP2: string[] = [];
    const offsetsSeenP2: Array<number | undefined> = [];
    let deferredOnce!: () => void;
    const deferredOnceGate = new Promise<void>((r) => {
      deferredOnce = r;
    });
    let pollCountP2 = 0;

    const replyUpdate: TelegramUpdate = {
      update_id: 9101,
      message: {
        message_id: 410,
        date: 1735001015,
        chat: { id: 777, type: "private" },
        from: { id: 777, first_name: "Alice" },
        text: "1",
      },
    };

    const fetchProc2: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        pollCountP2 += 1;
        const offset =
          typeof body.offset === "number" ? body.offset : undefined;
        offsetsSeenP2.push(offset);
        if (pollCountP2 === 2) {
          deferredOnce();
        }
        if (offset === undefined || offset <= 9101) {
          return jsonResponse({ ok: true, result: [replyUpdate] });
        }
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendMessage") {
        cardBSends += 1;
        return jsonResponse({
          ok: true,
          result: { message_id: 403, date: 1735001020 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup2 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r4_cold",
            outbound_room_seq: persistedSeq,
            pending_card: structuredClone(persistedPendingCard),
            adapter_state: structuredClone(persistedAdapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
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
          if (report.outbound_room_seq !== undefined) {
            persistedSeq = report.outbound_room_seq;
          }
          return true;
        },
        decideCard: async (_id, decisionId) => {
          decisionsSubmitted.push(decisionId);
          return "ok";
        },
        ingestInbound: async (_id, req) => {
          inboundsP2.push(req.text ?? "");
          return {
            ok: true,
            value: { accepted: true, kind: "message", room_id: "room_tg" },
          };
        },
        listOutbound: async (_id, afterSeq) => {
          outboundCallsP2 += 1;
          if (!allowOutboundCatchUp) {
            return undefined;
          }
          return {
            room_id: "room_tg",
            another_me_actor_id: "act_am",
            human_actor_id: "act_h",
            latest_room_seq: 2,
            has_more: false,
            items: afterSeq < 2 ? [newCardEvent] : [],
          };
        },
      },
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
          sleepImpl: async () => {
            await new Promise((r) => setTimeout(r, 15));
          },
        }),
    });

    await sup2.reconcile();
    await deferredOnceGate;

    // While outbound catch-up has NOT completed:
    // 1. Old Card A was NEVER approved!
    // 2. Plain-text "1" was NOT ingested as chat!
    // 3. Telegram update_offset was NOT advanced past 9101!
    expect(decisionsSubmitted).toEqual([]);
    expect(inboundsP2).toEqual([]);
    expect(offsetsSeenP2[1]).toBeUndefined();
    expect(outboundCallsP2).toBeGreaterThanOrEqual(2);

    // Allow outbound catch-up to succeed -> Card B is persisted, pending_card_transition cleared!
    allowOutboundCatchUp = true;
    await vi.waitFor(() => {
      expect(persistedSeq).toBe(2);
      expect(persistedPendingCard?.decisionId).toBe("dec_new_card_b");
      expect(persistedAdapterState.pending_card_transition).toBeNull();
    });
    await vi.waitFor(() => {
      expect(offsetsSeenP2.some((o) => o === 9102)).toBe(true);
    });
    await sup2.stop();

    // Old Card A was NEVER mis-approved!
    expect(decisionsSubmitted).not.toContain("dec_old_card_a");

    // Part C: Explicit inline button callback (decisionId + messageId + version) IS still allowed
    // before initial outbound catch-up finishes, because its target card is cryptographically/structurally unambiguous.
    const explicitCallbackDecisions: string[] = [];
    let cbqPolls = 0;
    const fetchCbq: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        cbqPolls += 1;
        if (cbqPolls === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 9150,
                callback_query: {
                  id: "cbq_explicit_cold",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 401,
                    chat: { id: 777, type: "private" },
                  },
                  data: `ap:${oldTag}:1:1`,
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
      return jsonResponse({ ok: true, result: true });
    });

    const supCbq = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r4_cbq_cold",
            outbound_room_seq: 1,
            pending_card: structuredClone(oldCardA),
            adapter_state: {
              chat_id: "777",
              active_card_ref: {
                tag: oldTag,
                decisionId: oldCardA.decisionId,
                kind: "approval",
                version: 1,
                messageId: 401,
                selectedCheckboxes: [],
              },
            },
          }),
        ],
        reportStatus: async () => true,
        decideCard: async (_id, decisionId) => {
          explicitCallbackDecisions.push(decisionId);
          return "ok";
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => undefined,
      },
      logger: silentLogger(),
      fetchImpl: fetchCbq,
    });

    await supCbq.reconcile();
    await vi.waitFor(() => {
      expect(explicitCallbackDecisions).toEqual(["dec_old_card_a"]);
    });
    await supCbq.stop();
  });

  it("persists dispatching_question WAL before sending Q2 and never resends Q2 on restart after dual receipt+final write failure (P1-B)", async () => {
    const decisionId = "dec_p1b_dual_fail";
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

    // Part A: If pre-send dispatching_question WAL write fails, abort immediately with ZERO Q2 sends!
    let walFailQ2Sends = 0;
    let walFailedOnce!: () => void;
    const walFailedGate = new Promise<void>((r) => {
      walFailedOnce = r;
    });
    let walFailPolls = 0;
    const fetchWalFail: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        walFailPolls += 1;
        if (walFailPolls === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 8001,
                callback_query: {
                  id: "cbq_q1_wal_fail",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 600,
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
        walFailQ2Sends += 1;
        return jsonResponse({
          ok: true,
          result: { message_id: 601, date: 1735002000 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const supWalFail = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_p1b_wal_fail",
            pending_card: structuredClone(initialQuestionCard),
            adapter_state: {
              chat_id: "777",
              active_card_ref: {
                tag,
                decisionId,
                kind: "question",
                version: 2,
                stepIndex: 0,
                messageId: 600,
                selectedCheckboxes: [],
              },
            },
          }),
        ],
        reportStatus: async (_id, report) => {
          const delivery = (
            report.adapter_state_patch as
              | { pending_question_delivery?: { phase?: string } }
              | undefined
          )?.pending_question_delivery;
          if (delivery?.phase === "dispatching_question") {
            walFailedOnce();
            return false;
          }
          return true;
        },
        checkDecisionOpen: async () => "open",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: [],
        }),
      },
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
          fetchImpl: fetchWalFail,
          sleepImpl: async () => {
            await new Promise((r) => setTimeout(r, 15));
          },
        }),
    });

    await supWalFail.reconcile();
    await walFailedGate;
    await supWalFail.stop();
    expect(walFailQ2Sends).toBe(0);

    // Part B: Pre-send dispatching_question WAL succeeds -> Q2 is physically sent (msg 601) ->
    // BOTH sent_question receipt write AND final pending_card commit FAIL -> Process 1 crashes!
    // Process 2 restarts and replays Q1 click -> MUST detect uncertain dispatching_question,
    // suspend safely, and NEVER resend Q2!
    let persistedAdapterState: Record<string, unknown> = {
      chat_id: "777",
      active_card_ref: {
        tag,
        decisionId,
        kind: "question",
        version: 2,
        stepIndex: 0,
        messageId: 600,
        selectedCheckboxes: [],
      },
    };
    let persistedPendingCard: Record<string, unknown> | undefined =
      structuredClone(initialQuestionCard);
    let failPostSendWrites = true;
    let q2PromptSends = 0;
    const noticeTexts: string[] = [];
    const submitted: Array<{ decisionId: string }> = [];
    let dualWriteFailed!: () => void;
    const dualWriteFailedGate = new Promise<void>((r) => {
      dualWriteFailed = r;
    });

    const makeTeamHub = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [
        makeTelegramBinding({
          id: "imc_tg_p1b_dual",
          adapter_state: structuredClone(persistedAdapterState),
          ...(persistedPendingCard
            ? { pending_card: structuredClone(persistedPendingCard) }
            : {}),
        }),
      ],
      reportStatus: async (_id, report) => {
        const delivery = (
          report.adapter_state_patch as
            | { pending_question_delivery?: { phase?: string } | null }
            | undefined
        )?.pending_question_delivery;
        if (failPostSendWrites) {
          // Allow pre-send dispatching_question WAL, then FAIL BOTH sent_question receipt AND final commit!
          if (delivery && delivery.phase === "sent_question") {
            return false;
          }
          if (
            (report.pending_card as { currentIndex?: number } | undefined)
              ?.currentIndex === 1
          ) {
            dualWriteFailed();
            return false;
          }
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
      decideCard: async (_id, id) => {
        submitted.push({ decisionId: id });
        return "ok";
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async () => ({
        room_id: "room_tg",
        another_me_actor_id: "act_am",
        human_actor_id: "act_h",
        latest_room_seq: 1,
        has_more: false,
        items: [],
      }),
    });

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
                update_id: 8004,
                callback_query: {
                  id: "cbq_q1_dual_fail",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 600,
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
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text?: string;
          reply_markup?: unknown;
        };
        if (body.reply_markup || body.text?.includes("Step 2")) {
          q2PromptSends += 1;
        }
        return jsonResponse({
          ok: true,
          result: { message_id: 601, date: 1735002010 },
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
          sleepImpl: async () => {
            await new Promise((r) => setTimeout(r, 15));
          },
        }),
    });

    await sup1.reconcile();
    await dualWriteFailedGate;
    await sup1.stop();

    expect(q2PromptSends).toBe(1);
    expect(persistedAdapterState.pending_question_delivery).toMatchObject({
      phase: "dispatching_question",
      decisionId,
      version: 2,
      stepIndex: 1,
      questionIndex: 1,
      cardSent: false,
    });
    expect(
      (persistedPendingCard as { currentIndex?: number } | undefined)
        ?.currentIndex,
    ).toBe(0);

    // Process 2 cold-restarts after TeamHub recovers and replays update 8004 (Q1 click).
    failPostSendWrites = false;
    let p2Poll = 0;
    const offsetsSeenP2: Array<number | undefined> = [];
    const fetchProc2: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        p2Poll += 1;
        const offset =
          typeof body.offset === "number" ? body.offset : undefined;
        offsetsSeenP2.push(offset);
        if (p2Poll === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 8004,
                callback_query: {
                  id: "cbq_q1_dual_fail",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 600,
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
        const text = typeof body.text === "string" ? body.text : "";
        if (body.reply_markup || text.includes("Step 2")) {
          q2PromptSends += 1;
        } else if (text) {
          noticeTexts.push(text);
        }
        return jsonResponse({
          ok: true,
          result: { message_id: 602, date: 1735002020 },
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
          sleepImpl: async () => {
            await new Promise((r) => setTimeout(r, 15));
          },
        }),
    });

    await sup2.reconcile();
    await vi.waitFor(() => {
      expect(persistedPendingCard).toBeUndefined();
      expect(persistedAdapterState.pending_question_delivery).toBeNull();
      expect(
        noticeTexts.some((t) =>
          t.includes("Please open Linger to complete this prompt."),
        ),
      ).toBe(true);
    });
    await vi.waitFor(() => {
      expect(offsetsSeenP2.some((o) => o === 8005)).toBe(true);
    });
    await sup2.stop();

    // Critical assertion: Q2 was NEVER resent after dual write failure + restart!
    expect(q2PromptSends).toBe(1);
    expect(submitted).toEqual([]);
  });

  it("never overwrites advanced Q2 pending_card or active_card_ref with stale Q1 snapshot during delayed Q1 backfill (P1-C)", async () => {
    const decisionId = "dec_p1c_q2_ref";
    const tag = telegramCardDecisionTag(decisionId);
    let persistedSeq = 0;
    let persistedPendingCard: Record<string, unknown> | undefined;
    let persistedAdapterState: Record<string, unknown> = { chat_id: "777" };
    let failInitialQ1Commit = true;
    let q1CommitFailedCount = 0;
    let q1FailedTwice!: () => void;
    const q1FailedTwiceGate = new Promise<void>((r) => {
      q1FailedTwice = r;
    });
    let allowQ1Click = false;
    let q1Sends = 0;
    let q2Sends = 0;
    const backfillReports: InternalIMChannelStatusReport[] = [];

    const questionEvent: InternalIMChannelOutboundPage["items"][number] = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "m_p1c_wizard",
      author_actor_id: "act_am",
      author_kind: "agent",
      message_kind: "conversation",
      card: {
        card_type: "personal_notice",
        intent: "decision_requested",
        decision_id: decisionId,
        version: 1,
        kind: "question",
        title: "Release Config",
        status: "pending",
        decision_owner: {
          id: "act_h",
          kind: "human",
          display_name: "Alice",
        },
        question: {
          questions: [
            {
              id: "q1",
              prompt: "Target env?",
              input: "radio",
              options: [
                { id: "staging", label: "Staging" },
                { id: "prod", label: "Prod" },
              ],
            },
            {
              id: "q2",
              prompt: "Notify team?",
              input: "radio",
              options: [
                { id: "yes", label: "Yes" },
                { id: "no", label: "No" },
              ],
            },
          ],
        },
      },
    };

    const fetchProc1: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        const offset = typeof body.offset === "number" ? body.offset : 0;
        if (!allowQ1Click) {
          await q1FailedTwiceGate;
        }
        if (offset <= 9201) {
          // User clicks Q1 button (msg 700) BEFORE Q1's outbound backfill retries!
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 9201,
                callback_query: {
                  id: "cbq_p1c_q1",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 700,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qr:${tag}:1:0:0`,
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
        const text = typeof body.text === "string" ? body.text : "";
        if (text.includes("Target env?")) {
          q1Sends += 1;
          return jsonResponse({
            ok: true,
            result: { message_id: 700, date: 1735003000 },
          });
        }
        if (text.includes("Notify team?")) {
          q2Sends += 1;
          return jsonResponse({
            ok: true,
            result: { message_id: 701, date: 1735003005 },
          });
        }
        return jsonResponse({
          ok: true,
          result: { message_id: 702, date: 1735003006 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup1 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_p1c",
            outbound_room_seq: persistedSeq,
            adapter_state: structuredClone(persistedAdapterState),
            ...(persistedPendingCard
              ? { pending_card: structuredClone(persistedPendingCard) }
              : {}),
          }),
        ],
        reportStatus: async (_id, report) => {
          if (report.touch_outbound) {
            if (failInitialQ1Commit) {
              q1CommitFailedCount += 1;
              if (q1CommitFailedCount >= 2) {
                allowQ1Click = true;
                q1FailedTwice();
              }
              return false;
            }
            backfillReports.push(structuredClone(report));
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
          if (report.outbound_room_seq !== undefined) {
            persistedSeq = report.outbound_room_seq;
          }
          return true;
        },
        checkDecisionOpen: async () => "open",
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
          items: afterSeq < 1 ? [questionEvent] : [],
        }),
      },
      logger: silentLogger(),
      createAdapter: (binding) =>
        new TelegramBotAdapter({
          bindingId: binding.id,
          botToken: TEST_BOT_TOKEN,
          botId: "123456789",
          remoteUserId: "777",
          initialState: binding.adapter_state,
          ...(binding.pending_card
            ? { initialPendingCard: binding.pending_card as never }
            : {}),
          logger: silentLogger(),
          fetchImpl: fetchProc1,
          sleepImpl: async () => {
            await new Promise((r) => setTimeout(r, 15));
          },
        }),
    });

    await sup1.reconcile();
    // Wait until Q1 click has advanced the live card to Q2 (currentIndex: 1, messageId: 701)!
    await vi.waitFor(() => {
      expect(
        (persistedPendingCard as { currentIndex?: number } | undefined)
          ?.currentIndex,
      ).toBe(1);
      expect(persistedAdapterState.active_card_ref).toMatchObject({
        decisionId,
        stepIndex: 1,
        messageId: 701,
      });
    });

    // Now simulate delayed Q1 backfill waking up (even if DB active_card_ref was cleared/missing,
    // backfill must atomically restore Q2's ref and NEVER write Q1's stale stepIndex=0 / messageId=700!).
    delete persistedAdapterState.active_card_ref;
    failInitialQ1Commit = false;
    sup1.wakeRoom("room_tg");
    await vi.waitFor(() => {
      expect(persistedSeq).toBe(1);
    });
    await sup1.stop();

    expect(q1Sends).toBe(1);
    expect(q2Sends).toBe(1);
    expect(backfillReports).toHaveLength(1);
    // Backfill wrote Q2 (currentIndex: 1) and Q2's ref (stepIndex: 1, messageId: 701), NEVER Q1 (0 / 700)!
    expect(backfillReports[0]?.pending_card).toMatchObject({
      decisionId,
      currentIndex: 1,
    });
    expect(backfillReports[0]?.adapter_state_patch).toMatchObject({
      active_card_ref: {
        decisionId,
        kind: "question",
        version: 1,
        stepIndex: 1,
        messageId: 701,
      },
      outbound_progress: null,
      pending_card_transition: null,
    });
    expect(persistedPendingCard).toMatchObject({
      decisionId,
      currentIndex: 1,
    });
    expect(persistedAdapterState.active_card_ref).toMatchObject({
      decisionId,
      stepIndex: 1,
      messageId: 701,
    });

    // Cold restart verifies Q2 button click on messageId 701 works cleanly and submits both answers!
    const submitted: Array<{
      decisionId: string;
      answers?: Record<string, unknown>;
    }> = [];
    let p2Polls = 0;
    const fetchProc2: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        p2Polls += 1;
        if (p2Polls === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 9202,
                callback_query: {
                  id: "cbq_p1c_q2",
                  from: { id: 777, first_name: "Alice" },
                  message: {
                    message_id: 701,
                    chat: { id: 777, type: "private" },
                  },
                  data: `qr:${tag}:1:1:1`,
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
      return jsonResponse({ ok: true, result: true });
    });

    const sup2 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_p1c",
            outbound_room_seq: persistedSeq,
            adapter_state: structuredClone(persistedAdapterState),
            ...(persistedPendingCard
              ? { pending_card: structuredClone(persistedPendingCard) }
              : {}),
          }),
        ],
        reportStatus: async () => true,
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
        listOutbound: async () => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: [],
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchProc2,
    });

    await sup2.reconcile();
    await vi.waitFor(() => {
      expect(submitted).toHaveLength(1);
    });
    await sup2.stop();
    expect(submitted).toEqual([
      { decisionId, answers: { q1: "staging", q2: "no" } },
    ]);
  });

  it("checks verifyBindingActive and AbortSignal before sending post-pairing welcome greeting (Pairing Greeting Guard)", async () => {
    // Part A: Binding is revoked right after claimPairing succeeds -> verifyBindingActive returns "revoked"
    // -> welcome greeting MUST NOT be physically sent to Telegram!
    const verifyCallsA: Array<{ bindingId: string; hasSignal: boolean }> = [];
    const sendCallsA: string[] = [];
    let pollA = 0;
    const fetchRevoked: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        pollA += 1;
        if (pollA === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 9301,
                message: {
                  message_id: 801,
                  date: 1735004000,
                  chat: { id: 777, type: "private" },
                  from: { id: 777, first_name: "Alice" },
                  text: "ABC234",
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
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text?: string;
        };
        sendCallsA.push(body.text ?? "");
        return jsonResponse({
          ok: true,
          result: { message_id: 802, date: 1735004001 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const supRevoked = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_pair_revoked",
            config: { bot_id: "123456789" },
            adapter_state: {},
            another_me_room_id: undefined,
            outbound_room_id: undefined,
            outbound_room_seq: 0,
          }),
        ],
        verifyBindingActive: async (bindingId, signal) => {
          verifyCallsA.push({ bindingId, hasSignal: Boolean(signal) });
          return "revoked";
        },
        claimPairing: async (_id, req) => ({
          ok: true,
          value: {
            claimed: true,
            remote_user_id: req.sender_external_id,
            reason: "claimed",
          },
        }),
        reportStatus: async () => true,
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => undefined,
      },
      logger: silentLogger(),
      fetchImpl: fetchRevoked,
    });

    await supRevoked.reconcile();
    await vi.waitFor(() => {
      expect(supRevoked.isBindingRevoked("imc_tg_pair_revoked")).toBe(true);
    });
    await supRevoked.stop();
    expect(verifyCallsA).toEqual([
      { bindingId: "imc_tg_pair_revoked", hasSignal: true },
    ]);
    expect(sendCallsA).toEqual([]);

    // Part B: AbortSignal aborts while verifyBindingActive is in flight -> ZERO greeting sent!
    const controllerB = new AbortController();
    let sendCallsB = 0;
    let pollB = 0;
    const adapterB = new TelegramBotAdapter({
      bindingId: "imc_tg_pair_abort",
      botToken: TEST_BOT_TOKEN,
      botId: "123456789",
      logger: silentLogger(),
      fetchImpl: vi.fn(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = url.split("/").pop() ?? "";
        if (method === "getUpdates") {
          pollB += 1;
          if (pollB === 1) {
            return jsonResponse({
              ok: true,
              result: [
                {
                  update_id: 9302,
                  message: {
                    message_id: 803,
                    date: 1735004010,
                    chat: { id: 777, type: "private" },
                    from: { id: 777, first_name: "Alice" },
                    text: "ABC234",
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
          sendCallsB += 1;
          return jsonResponse({
            ok: true,
            result: { message_id: 804, date: 1735004011 },
          });
        }
        return jsonResponse({ ok: true, result: true });
      }),
      sleepImpl: async () => undefined,
    });

    await adapterB.start({
      signal: controllerB.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onClaimPairing: async (input) => ({
        claimed: true,
        remoteUserId: input.senderExternalId,
        reason: "claimed",
      }),
      verifyBindingActive: async (signal) => {
        expect(signal).toBe(controllerB.signal);
        controllerB.abort();
        return true;
      },
    });
    expect(sendCallsB).toBe(0);

    // Part C: Active binding with non-aborted signal sends greeting and forwards AbortSignal to fetch!
    const verifyCallsC: Array<{ bindingId: string; hasSignal: boolean }> = [];
    const sentGreetingsC: Array<{ text: string; hasSignal: boolean }> = [];
    let pollC = 0;
    const fetchActive: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        pollC += 1;
        if (pollC === 1) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 9303,
                message: {
                  message_id: 805,
                  date: 1735004020,
                  chat: { id: 777, type: "private" },
                  from: { id: 777, first_name: "Alice" },
                  text: "ABC234",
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
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text?: string;
        };
        sentGreetingsC.push({
          text: body.text ?? "",
          hasSignal: Boolean(init?.signal),
        });
        return jsonResponse({
          ok: true,
          result: { message_id: 806, date: 1735004021 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const supActive = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_pair_active",
            config: { bot_id: "123456789" },
            adapter_state: {},
            another_me_room_id: undefined,
            outbound_room_id: undefined,
            outbound_room_seq: 0,
          }),
        ],
        verifyBindingActive: async (bindingId, signal) => {
          verifyCallsC.push({ bindingId, hasSignal: Boolean(signal) });
          return "active";
        },
        claimPairing: async (_id, req) => ({
          ok: true,
          value: {
            claimed: true,
            remote_user_id: req.sender_external_id,
            reason: "claimed",
          },
        }),
        reportStatus: async () => true,
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => undefined,
      },
      logger: silentLogger(),
      fetchImpl: fetchActive,
    });

    await supActive.reconcile();
    await vi.waitFor(() => {
      expect(sentGreetingsC).toHaveLength(1);
    });
    await supActive.stop();
    expect(verifyCallsC).toEqual([
      { bindingId: "imc_tg_pair_active", hasSignal: true },
    ]);
    expect(sentGreetingsC[0]?.text).toContain("Connected to LingerX");
    expect(sentGreetingsC[0]?.hasSignal).toBe(true);
  });
});
