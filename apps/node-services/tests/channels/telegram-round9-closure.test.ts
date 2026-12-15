import type { PendingQuestionCardState } from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type {
  AdapterRunContext,
  CardActionOutcome,
  ChannelAdapter,
} from "../../src/channels/adapter.js";
import { attachPendingCardOriginMeta } from "../../src/channels/pending-card-codec.js";
import { handlePendingCardReply } from "../../src/channels/pending-card-reply.js";
import {
  buildTelegramCardReplyMarkup,
  telegramCardDecisionTag,
  type TelegramUpdate,
} from "../../src/channels/providers/telegram/index.js";
import { hydrateInitialRunnerRoomState } from "../../src/channels/supervisor-room-state.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  InternalIMChannelBinding,
  InternalIMChannelOutboundPage,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";

const R9_BOT_TOKEN = "987654321:AAH_round9_closure_token_ABCDEFGHIJ";

function makeR9Logger() {
  return createJsonLogger({ service: "channels-r9-test", write: () => {} });
}

function okJson(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function makeR9Binding(
  overrides: Partial<InternalIMChannelBinding> = {},
): InternalIMChannelBinding {
  return {
    id: "imc_tg_r9",
    tenant_id: "ten_r9",
    account_id: "acc_r9",
    human_actor_id: "act_r9_h",
    provider: "telegram",
    enabled: true,
    credentials: { bot_token: R9_BOT_TOKEN },
    config: { remote_user_id: "888", bot_id: "987654321" },
    adapter_state: { chat_id: "888" },
    another_me_actor_id: "act_r9_am",
    another_me_room_id: "room_r1",
    outbound_room_id: "room_r1",
    outbound_room_seq: 1,
    outbound_room_epoch: 0,
    runtime_status: "connected",
    ...overrides,
  };
}

function makeMultiStepQuestionCard(
  decisionId: string,
  q1Prompt: string,
  q2Prompt: string,
  origin?: { readonly roomId: string; readonly roomSeq: number },
): PendingQuestionCardState {
  const base: PendingQuestionCardState = {
    kind: "question",
    decisionId,
    messageId: `msg_${decisionId}`,
    version: 1,
    title: `Wizard ${decisionId}`,
    currentIndex: 0,
    questions: [
      {
        id: "q1",
        prompt: q1Prompt,
        input: "radio",
        options: [
          { id: "a", label: "Alpha" },
          { id: "b", label: "Beta" },
        ],
      },
      {
        id: "q2",
        prompt: q2Prompt,
        input: "radio",
        options: [
          { id: "yes", label: "Yes" },
          { id: "no", label: "No" },
        ],
      },
    ],
    answers: {},
    promptedAtMs: 1735008000000,
  };
  return origin
    ? (attachPendingCardOriginMeta(base, origin) as PendingQuestionCardState)
    : base;
}

function makeQuestionOutboundEvent(
  decisionId: string,
  roomSeq: number,
  q1Prompt: string,
  q2Prompt: string,
): InternalIMChannelOutboundPage["items"][number] {
  return {
    room_seq: roomSeq,
    event_type: "message_created",
    message_id: `msg_${decisionId}`,
    author_actor_id: "act_r9_am",
    author_kind: "agent",
    message_kind: "conversation",
    card: {
      card_type: "personal_notice",
      intent: "decision_requested",
      decision_id: decisionId,
      version: 1,
      kind: "question",
      title: `Wizard ${decisionId}`,
      status: "pending",
      decision_owner: { id: "act_r9_h", kind: "human", display_name: "Bob" },
      question: {
        questions: [
          {
            id: "q1",
            prompt: q1Prompt,
            input: "radio",
            options: [
              { id: "a", label: "Alpha" },
              { id: "b", label: "Beta" },
            ],
          },
          {
            id: "q2",
            prompt: q2Prompt,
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
}

/** Dual-field CAS server simulator mirroring TeamHub SQL UpdateIMChannelRuntimeState. */
class Round9CasServer {
  roomId: string | undefined;
  roomSeq: number;
  roomEpoch: number;
  pendingCard: Record<string, unknown> | undefined;
  adapterState: Record<string, unknown>;
  readonly accepted: InternalIMChannelStatusReport[] = [];
  readonly rejected: InternalIMChannelStatusReport[] = [];

  constructor(init: {
    roomId?: string;
    roomSeq: number;
    roomEpoch: number;
    pendingCard?: Record<string, unknown>;
    adapterState: Record<string, unknown>;
  }) {
    this.roomId = init.roomId;
    this.roomSeq = init.roomSeq;
    this.roomEpoch = init.roomEpoch;
    this.pendingCard = init.pendingCard
      ? structuredClone(init.pendingCard)
      : undefined;
    this.adapterState = structuredClone(init.adapterState);
  }

  apply(report: InternalIMChannelStatusReport): boolean {
    const current = this.roomId ?? "";
    if (
      report.expected_outbound_room_id !== undefined &&
      report.expected_outbound_room_id !== current
    ) {
      this.rejected.push(structuredClone(report));
      return false;
    }
    if (
      report.expected_outbound_room_epoch !== undefined &&
      report.expected_outbound_room_epoch !== this.roomEpoch
    ) {
      this.rejected.push(structuredClone(report));
      return false;
    }
    const transitioning =
      report.outbound_room_id !== undefined &&
      report.outbound_room_id !== current;
    if (
      transitioning &&
      (report.expected_outbound_room_id !== current ||
        report.expected_outbound_room_epoch !== this.roomEpoch)
    ) {
      this.rejected.push(structuredClone(report));
      return false;
    }
    const switched = current !== "" && transitioning;
    if (switched) {
      delete this.adapterState.active_card_ref;
      for (const key of [
        "outbound_progress",
        "pending_card_transition",
        "pending_question_delivery",
      ] as const) {
        const entry = this.adapterState[key] as
          | Record<string, unknown>
          | undefined;
        if (!entry || entry.roomId !== report.outbound_room_id) {
          delete this.adapterState[key];
        }
      }
    }
    const ignoreActiveCardRefClear = Boolean(
      !switched &&
      report.clear_pending_card &&
      report.clear_pending_card_decision_id &&
      this.pendingCard &&
      this.pendingCard.decisionId !== report.clear_pending_card_decision_id,
    );
    if (report.adapter_state_patch) {
      for (const [key, value] of Object.entries(report.adapter_state_patch)) {
        if (
          key === "active_card_ref" &&
          value === null &&
          ignoreActiveCardRefClear
        ) {
          continue;
        }
        if (value === null) {
          delete this.adapterState[key];
        } else {
          this.adapterState[key] = structuredClone(value);
        }
      }
    }
    if (report.outbound_room_id !== undefined) {
      this.roomId = report.outbound_room_id;
    }
    if (transitioning) {
      this.roomEpoch += 1;
    }
    if (switched) {
      this.roomSeq = report.outbound_room_seq ?? 0;
      this.pendingCard = report.clear_pending_card
        ? undefined
        : report.pending_card
          ? structuredClone(report.pending_card)
          : undefined;
    } else {
      if (
        report.outbound_room_seq !== undefined &&
        report.outbound_room_seq > this.roomSeq
      ) {
        this.roomSeq = report.outbound_room_seq;
      }
      if (report.clear_pending_card) {
        const target = report.clear_pending_card_decision_id;
        if (!target || this.pendingCard?.decisionId === target) {
          this.pendingCard = undefined;
        }
      } else if (report.pending_card) {
        this.pendingCard = structuredClone(report.pending_card);
      }
    }
    this.accepted.push(structuredClone(report));
    return true;
  }
}

describe("Telegram + Channels Round-9 closure regressions", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("atomically clears superseded C1 and active_card_ref when cold-start #1 replays C2 WAL (cardSent=true, cardPersisted=false) and advances watermark to 2, so cold-start #2 preserves C2 and rejects C1 clicks (P1)", async () => {
    const c1Card = makeMultiStepQuestionCard(
      "dec_r9_c1",
      "C1 Q1 choose region?",
      "C1 Q2 confirm region?",
      { roomId: "room_r2", roomSeq: 1 },
    );
    const c2Event = makeQuestionOutboundEvent(
      "dec_r9_c2",
      2,
      "C2 Q1 choose deploy target?",
      "C2 Q2 confirm deploy target?",
    );
    const c1Tag = telegramCardDecisionTag(c1Card.decisionId);
    const c2Tag = telegramCardDecisionTag("dec_r9_c2");

    const validC1Q1CallbackData =
      buildTelegramCardReplyMarkup(c1Card)?.inline_keyboard[0]?.[0]
        ?.callback_data;
    expect(validC1Q1CallbackData).toBe(`qr:${c1Tag}:1:0:0`);

    const c2Q1Card = makeMultiStepQuestionCard(
      "dec_r9_c2",
      "C2 Q1 choose deploy target?",
      "C2 Q2 confirm deploy target?",
      { roomId: "room_r2", roomSeq: 2 },
    );
    const validC2Q1CallbackData =
      buildTelegramCardReplyMarkup(c2Q1Card)?.inline_keyboard[0]?.[0]
        ?.callback_data;
    expect(validC2Q1CallbackData).toBe(`qr:${c2Tag}:1:0:0`);

    const c2Q2Wal = {
      phase: "sent_question",
      decisionId: "dec_r9_c2",
      version: 1,
      stepIndex: 1,
      questionIndex: 1,
      sourceExternalId: "cbq:987654321:cb_r9_c2_q1",
      sentChunks: 0,
      cardSent: true,
      roomId: "room_r2",
      roomSeq: 2,
      sentMessageId: 9202,
      sentAtMs: 1735008010000,
      sendPatch: {
        active_card_ref: {
          tag: c2Tag,
          decisionId: "dec_r9_c2",
          kind: "question",
          version: 1,
          stepIndex: 1,
          messageId: 9202,
          selectedCheckboxes: [],
        },
      },
    };

    // Initial persisted state before cold-start #1:
    // R2 still has old C1 (seq 1) in pending_card and active_card_ref, while C2
    // (seq 2) has outbound_progress(cardSent=true, cardPersisted=false) and a
    // sent_question WAL for Q2, with NO pending_card_transition.
    const server = new Round9CasServer({
      roomId: "room_r2",
      roomSeq: 1,
      roomEpoch: 1,
      pendingCard: structuredClone(c1Card) as unknown as Record<
        string,
        unknown
      >,
      adapterState: {
        chat_id: "888",
        active_card_ref: {
          tag: c1Tag,
          decisionId: c1Card.decisionId,
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: 9301,
          selectedCheckboxes: [],
        },
        outbound_progress: {
          roomId: "room_r2",
          roomSeq: 2,
          sentChunks: 0,
          cardSent: true,
          cardPersisted: false,
          cardStatePatch: {
            active_card_ref: {
              tag: c2Tag,
              decisionId: "dec_r9_c2",
              kind: "question",
              version: 1,
              stepIndex: 0,
              messageId: 9201,
              selectedCheckboxes: [],
            },
          },
          sentHtmlAttachments: 0,
          sentDocuments: 0,
        },
        pending_question_delivery: structuredClone(c2Q2Wal),
      },
    });

    // Cold-start #1: nobody clicks C1; outbound replays Event 2 (C2) and advances
    // outbound_room_seq from 1 -> 2.
    const sentTextsBoot1: string[] = [];
    const sup1 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR9Binding({
            id: "imc_r9_p1_double_boot",
            another_me_room_id: "room_r2",
            outbound_room_id: server.roomId,
            outbound_room_seq: server.roomSeq,
            outbound_room_epoch: server.roomEpoch,
            pending_card: structuredClone(server.pendingCard),
            adapter_state: structuredClone(server.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => server.apply(report),
        checkDecisionOpen: async () => "open",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_r2",
          another_me_actor_id: "act_r9_am",
          human_actor_id: "act_r9_h",
          latest_room_seq: 2,
          has_more: false,
          items: afterSeq < 2 ? [c2Event] : [],
        }),
      },
      logger: makeR9Logger(),
      fetchImpl: vi.fn(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        if (method === "getUpdates") {
          return await new Promise<Response>((_res, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        if (method === "sendMessage") {
          sentTextsBoot1.push(typeof body.text === "string" ? body.text : "");
          return okJson({
            ok: true,
            result: { message_id: 9401, date: 1735008020 },
          });
        }
        return okJson({ ok: true, result: true });
      }),
    });

    await sup1.reconcile();
    await vi.waitFor(() => {
      expect(server.roomSeq).toBe(2);
    });
    await sup1.stop();

    // Invariant check after cold-start #1 advances watermark to 2:
    // - C2 Q1 was NEVER resent.
    // - Old C1 and C1's active_card_ref were atomically cleared/replaced with C2!
    // - outbound_progress was cleared, and C2's Q2 WAL stayed intact!
    expect(sentTextsBoot1).toEqual([]);
    expect(server.rejected).toEqual([]);
    expect(server.pendingCard).toMatchObject({
      decisionId: "dec_r9_c2",
      kind: "question",
      currentIndex: 0,
      roomId: "room_r2",
      roomSeq: 2,
    });
    expect(server.adapterState.active_card_ref).toMatchObject({
      decisionId: "dec_r9_c2",
      stepIndex: 0,
      messageId: 9201,
    });
    expect(server.adapterState.outbound_progress).toBeUndefined();
    expect(server.adapterState.pending_question_delivery).toMatchObject({
      decisionId: "dec_r9_c2",
      roomId: "room_r2",
      roomSeq: 2,
      stepIndex: 1,
      cardSent: true,
    });

    // Cold-start #2: boot from the persisted post-watermark state (roomSeq=2).
    // Click C1's old button first, then replay C2's Q1 answer.
    const sentTextsBoot2: string[] = [];
    const callbackAnswersBoot2: Array<{ text?: string }> = [];
    const clearedMarkupsBoot2: number[] = [];
    const decidedIdsBoot2: string[] = [];
    let pollBoot2 = 0;

    const makeCallbackUpdate = (
      cbqId: string,
      updateId: number,
      data: string,
      messageId: number,
    ): TelegramUpdate => ({
      update_id: updateId,
      callback_query: {
        id: cbqId,
        from: { id: 888, is_bot: false, first_name: "Bob" },
        data,
        message: {
          message_id: messageId,
          date: 1735008000,
          chat: { id: 888, type: "private" },
        },
      },
    });

    const sup2 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR9Binding({
            id: "imc_r9_p1_double_boot",
            another_me_room_id: "room_r2",
            outbound_room_id: server.roomId,
            outbound_room_seq: server.roomSeq,
            outbound_room_epoch: server.roomEpoch,
            pending_card: structuredClone(server.pendingCard),
            adapter_state: structuredClone(server.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => server.apply(report),
        checkDecisionOpen: async () => "open",
        decideCard: async (_id, decisionId) => {
          decidedIdsBoot2.push(decisionId);
          return "ok";
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async () => ({
          room_id: "room_r2",
          another_me_actor_id: "act_r9_am",
          human_actor_id: "act_r9_h",
          latest_room_seq: 2,
          has_more: false,
          items: [],
        }),
      },
      logger: makeR9Logger(),
      fetchImpl: vi.fn(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        if (method === "getUpdates") {
          pollBoot2 += 1;
          if (pollBoot2 === 1) {
            return okJson({
              ok: true,
              result: [
                makeCallbackUpdate(
                  "cb_r9_boot2_c1",
                  9901,
                  validC1Q1CallbackData!,
                  9301,
                ),
              ],
            });
          }
          if (pollBoot2 === 2) {
            return okJson({
              ok: true,
              result: [
                makeCallbackUpdate(
                  "cb_r9_c2_q1",
                  9902,
                  validC2Q1CallbackData!,
                  9201,
                ),
              ],
            });
          }
          return await new Promise<Response>((_res, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        if (method === "answerCallbackQuery") {
          callbackAnswersBoot2.push(
            typeof body.text === "string" ? { text: body.text } : {},
          );
          return okJson({ ok: true, result: true });
        }
        if (method === "editMessageReplyMarkup") {
          if (typeof body.message_id === "number") {
            clearedMarkupsBoot2.push(body.message_id);
          }
          return okJson({ ok: true, result: true });
        }
        if (method === "sendMessage") {
          sentTextsBoot2.push(typeof body.text === "string" ? body.text : "");
          return okJson({
            ok: true,
            result: { message_id: 9499, date: 1735008050 },
          });
        }
        return okJson({ ok: true, result: true });
      }),
    });

    await sup2.reconcile();
    await vi.waitFor(() => {
      // C1 click MUST be rejected as stale, AND C2 Q1 replay MUST commit C2 Q2
      // cleanly using the preserved Q2 WAL without resending Q2!
      expect(callbackAnswersBoot2).toContainEqual({
        text: "This prompt is no longer active.",
      });
      expect(clearedMarkupsBoot2).toContain(9301);
      expect(server.pendingCard).toMatchObject({
        decisionId: "dec_r9_c2",
        currentIndex: 1,
      });
    });
    await sup2.stop();

    // C1 NEVER advanced or submitted; C2 Q2 was NEVER duplicated!
    expect(decidedIdsBoot2).toEqual([]);
    expect(sentTextsBoot2).toEqual([]);
    expect(server.adapterState.pending_question_delivery).toBeUndefined();
    expect(server.adapterState.active_card_ref).toMatchObject({
      decisionId: "dec_r9_c2",
      stepIndex: 1,
      messageId: 9202,
    });

    // Also verify the minimal-progress variant (no cardStatePatch on C2's
    // outbound_progress) WITH transient postReport failures forcing a
    // same-process retry: C1's pending_card and active_card_ref MUST still be
    // atomically replaced/cleared on the succeeding retry when watermark hits 2!
    const serverNoPatch = new Round9CasServer({
      roomId: "room_r2",
      roomSeq: 1,
      roomEpoch: 1,
      pendingCard: structuredClone(c1Card) as unknown as Record<
        string,
        unknown
      >,
      adapterState: {
        chat_id: "888",
        active_card_ref: {
          tag: c1Tag,
          decisionId: c1Card.decisionId,
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: 9301,
          selectedCheckboxes: [],
        },
        outbound_progress: {
          roomId: "room_r2",
          roomSeq: 2,
          sentChunks: 0,
          cardSent: true,
          cardPersisted: false,
          sentHtmlAttachments: 0,
          sentDocuments: 0,
        },
        pending_question_delivery: structuredClone(c2Q2Wal),
      },
    });
    let transientFailuresRemaining = 2;
    const supNoPatch = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR9Binding({
            id: "imc_r9_p1_no_patch",
            another_me_room_id: "room_r2",
            outbound_room_id: serverNoPatch.roomId,
            outbound_room_seq: serverNoPatch.roomSeq,
            outbound_room_epoch: serverNoPatch.roomEpoch,
            pending_card: structuredClone(serverNoPatch.pendingCard),
            adapter_state: structuredClone(serverNoPatch.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
          if (transientFailuresRemaining > 0) {
            transientFailuresRemaining -= 1;
            return false;
          }
          return serverNoPatch.apply(report);
        },
        checkDecisionOpen: async () => "open",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_r2",
          another_me_actor_id: "act_r9_am",
          human_actor_id: "act_r9_h",
          latest_room_seq: 2,
          has_more: false,
          items: afterSeq < 2 ? [c2Event] : [],
        }),
      },
      logger: makeR9Logger(),
      createAdapter: () => ({
        provider: "telegram",
        capabilities: {
          maxTextChars: 4000,
          supportsTyping: false,
          commitWatermarkAfterDelivery: true,
        },
        start: (ctx) =>
          new Promise<void>((resolve) => {
            ctx.signal.addEventListener("abort", () => resolve(), {
              once: true,
            });
          }),
        sendText: async () => ({ ok: true }),
      }),
    });
    await supNoPatch.reconcile();
    await vi.waitFor(() => {
      expect(transientFailuresRemaining).toBe(0);
    });
    // First drain failed both reportStatus attempts -> watermark stayed at 1.
    expect(serverNoPatch.roomSeq).toBe(1);
    // Same-process retry MUST still persist C2 Q1 and clear C1's active_card_ref!
    supNoPatch.wakeRoom("room_r2");
    await vi.waitFor(() => {
      expect(serverNoPatch.roomSeq).toBe(2);
    });
    await supNoPatch.stop();
    expect(serverNoPatch.pendingCard).toMatchObject({
      decisionId: "dec_r9_c2",
      roomId: "room_r2",
      roomSeq: 2,
    });
    expect(serverNoPatch.adapterState.active_card_ref).toBeUndefined();
    expect(serverNoPatch.adapterState.pending_question_delivery).toMatchObject({
      decisionId: "dec_r9_c2",
      roomId: "room_r2",
      roomSeq: 2,
      stepIndex: 1,
      cardSent: true,
    });
  });

  it("preserves equal-watermark C2 WAL on cold start, rejects legacy/corrupted C1 replies in pending-card-reply, and self-heals ghost C1 on drain (P1 defense-in-depth)", async () => {
    // Even if a pre-corrupted or mixed-version DB snapshot already has
    // outbound_room_seq === 2 while leaving C1 in pending_card + active_card_ref
    // and C2's Q2 WAL at roomSeq === 2, BOTH cold-start hydration AND
    // handlePendingCardReply AND drain MUST block C1 and preserve C2's WAL.
    const legacyC1NoOrigin = makeMultiStepQuestionCard(
      "dec_r9_legacy_c1",
      "Legacy C1 Q1?",
      "Legacy C1 Q2?",
    );
    const taggedC1WithOrigin = makeMultiStepQuestionCard(
      "dec_r9_tagged_c1",
      "Tagged C1 Q1?",
      "Tagged C1 Q2?",
      { roomId: "room_r2", roomSeq: 1 },
    );
    const c2WalAtEqualWatermark = {
      phase: "sent_question" as const,
      decisionId: "dec_r9_c2_eq",
      version: 1,
      stepIndex: 1,
      questionIndex: 1,
      sourceExternalId: "upd_c2_eq",
      sentChunks: 0,
      cardSent: true,
      roomId: "room_r2",
      roomSeq: 2,
      sentMessageId: 9202,
    };

    // 1. Cold-start WAL preservation invariant (both legacy C1 and tagged C1).
    for (const c1 of [legacyC1NoOrigin, taggedC1WithOrigin]) {
      const hydrated = hydrateInitialRunnerRoomState(
        makeR9Binding({
          another_me_room_id: "room_r2",
          outbound_room_id: "room_r2",
          outbound_room_seq: 2,
          outbound_room_epoch: 1,
          pending_card: structuredClone(c1) as unknown as Record<
            string,
            unknown
          >,
          adapter_state: {
            chat_id: "888",
            pending_question_delivery: structuredClone(c2WalAtEqualWatermark),
          },
        }),
      );
      expect(hydrated.pendingQuestionDelivery).toMatchObject({
        decisionId: "dec_r9_c2_eq",
        roomId: "room_r2",
        roomSeq: 2,
        stepIndex: 1,
        cardSent: true,
      });
    }

    // 2. handlePendingCardReply MUST reject C1 (both next_question and submit paths)
    // when equal-watermark C2 WAL or unpersisted cardSent outboundProgress exists.
    const reports: InternalIMChannelStatusReport[] = [];
    const decided: string[] = [];
    const sentCards: string[] = [];
    const stubAdapter: ChannelAdapter = {
      provider: "telegram",
      capabilities: {
        maxTextChars: 4000,
        supportsTyping: false,
        commitWatermarkAfterDelivery: true,
      },
      start: async () => undefined,
      sendText: async () => ({ ok: true }),
      sendCard: async (card) => {
        sentCards.push(card.text);
        return { ok: true, sentMessageId: 9501 };
      },
    };
    const replyCtx = {
      teamHub: {
        listEnabledBindings: async () => [],
        reportStatus: async (
          _id: string,
          report: InternalIMChannelStatusReport,
        ) => {
          reports.push(report);
          return true;
        },
        checkDecisionOpen: async () => "open" as const,
        decideCard: async (_id: string, decisionId: string) => {
          decided.push(decisionId);
          return "ok" as const;
        },
        ingestInbound: async () => ({
          ok: true as const,
          value: { accepted: true, kind: "message" as const },
        }),
        listOutbound: async () => undefined,
      },
      logger: makeR9Logger(),
      rememberHandledCard: () => {},
      sendNotice: async () => {},
      setTypingBestEffort: () => {},
      onBindingRevoked: () => {},
    };

    for (const c1 of [legacyC1NoOrigin, taggedC1WithOrigin]) {
      const runnerEqualWatermark = {
        bindingId: "imc_r9_eq_direct",
        adapter: stubAdapter,
        roomId: "room_r2",
        persistedOutboundRoomId: "room_r2",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        anotherMeActorId: "act_r9_am",
        humanActorId: "act_r9_h",
        outboundSeq: 2,
        pendingCard: structuredClone(c1),
        initialOutboundSynced: true,
        pendingQuestionDelivery: structuredClone(c2WalAtEqualWatermark),
      };
      const blockedNext = await handlePendingCardReply(
        runnerEqualWatermark,
        replyCtx,
        `cbq_${c1.decisionId}_q1`,
        "888",
        "1",
        undefined,
        true,
        {
          decisionId: c1.decisionId,
          version: 1,
          cardKind: "question",
          stepIndex: 0,
        },
      );
      expect(blockedNext).toEqual({
        handled: false,
        patchPersisted: false,
        outcomeKind: "stale",
      });

      // Also test final-step submit path on a superseded approval/question card.
      const approvalC1 = attachPendingCardOriginMeta(
        {
          kind: "approval",
          decisionId: `appr_${c1.decisionId}`,
          version: 1,
          title: "Old approval",
          decisionKind: "runtime_permission",
        },
        { roomId: "room_r2", roomSeq: 1 },
      );
      const blockedSubmit = await handlePendingCardReply(
        {
          ...runnerEqualWatermark,
          pendingCard: approvalC1,
        },
        replyCtx,
        `cbq_${approvalC1.decisionId}_approve`,
        "888",
        "1",
        undefined,
        true,
        {
          decisionId: approvalC1.decisionId,
          version: 1,
          cardKind: "approval",
        },
      );
      expect(blockedSubmit).toEqual({
        handled: false,
        patchPersisted: false,
        outcomeKind: "stale",
      });
    }
    expect(reports).toEqual([]);
    expect(decided).toEqual([]);
    expect(sentCards).toEqual([]);

    // 3. Supervisor drain self-heals a pre-corrupted equal-watermark ghost C1
    // even when listOutbound returns items: [] at latest_room_seq === 2!
    const corruptedServer = new Round9CasServer({
      roomId: "room_r2",
      roomSeq: 2,
      roomEpoch: 1,
      pendingCard: structuredClone(legacyC1NoOrigin) as unknown as Record<
        string,
        unknown
      >,
      adapterState: {
        chat_id: "888",
        active_card_ref: {
          tag: telegramCardDecisionTag(legacyC1NoOrigin.decisionId),
          decisionId: legacyC1NoOrigin.decisionId,
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: 9301,
          selectedCheckboxes: [],
        },
        pending_question_delivery: structuredClone(c2WalAtEqualWatermark),
      },
    });
    let adapterCtx: AdapterRunContext | undefined;
    const directAdapter: ChannelAdapter = {
      provider: "telegram",
      capabilities: {
        maxTextChars: 4000,
        supportsTyping: false,
        commitWatermarkAfterDelivery: true,
      },
      start: (ctx) => {
        adapterCtx = ctx;
        return new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      sendText: async () => ({ ok: true }),
    };

    const supHeal = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR9Binding({
            id: "imc_r9_self_heal",
            another_me_room_id: "room_r2",
            outbound_room_id: corruptedServer.roomId,
            outbound_room_seq: corruptedServer.roomSeq,
            outbound_room_epoch: corruptedServer.roomEpoch,
            pending_card: structuredClone(corruptedServer.pendingCard),
            adapter_state: structuredClone(corruptedServer.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => corruptedServer.apply(report),
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async () => ({
          room_id: "room_r2",
          another_me_actor_id: "act_r9_am",
          human_actor_id: "act_r9_h",
          latest_room_seq: 2,
          has_more: false,
          items: [],
        }),
      },
      logger: makeR9Logger(),
      createAdapter: () => directAdapter,
    });

    await supHeal.reconcile();
    await vi.waitFor(() => {
      expect(corruptedServer.pendingCard).toBeUndefined();
      expect(corruptedServer.adapterState.active_card_ref).toBeUndefined();
    });
    expect(
      corruptedServer.adapterState.pending_question_delivery,
    ).toMatchObject({
      decisionId: "dec_r9_c2_eq",
      roomId: "room_r2",
      roomSeq: 2,
      stepIndex: 1,
      cardSent: true,
    });

    const lateC1Click: CardActionOutcome = await adapterCtx!.onCardAction!({
      externalId: "cbq_r9_late_c1",
      senderExternalId: "888",
      decisionId: legacyC1NoOrigin.decisionId,
      expectedVersion: 1,
      stepIndex: 0,
      answerText: "1",
    });
    expect(lateC1Click).toBe("stale");
    await supHeal.stop();
  });

  it("blocks same-binding-ID stale R1 snapshots carrying pre-pairing config changes and missing/lower outbound_room_epoch BEFORE fingerprint replacement, preserving R2 / epoch 1 with zero 409s (P2)", async () => {
    const server = new Round9CasServer({
      roomId: "room_r1",
      roomSeq: 5,
      roomEpoch: 0,
      adapterState: { chat_id: "888" },
    });
    let activeRoom = "room_r1";
    let r2LatestSeq = 1;
    let r3LatestSeq = 1;
    let currentConfig: Record<string, unknown> = {
      remote_user_id: "888",
      bot_id: "987654321",
    };
    let nextSnapshotOverride: InternalIMChannelBinding | undefined;
    let stickySnapshotOverride: InternalIMChannelBinding | undefined;
    const sentTexts: string[] = [];
    let adapterCreateCount = 0;
    let adapterAbortCount = 0;

    const makeCountingAdapter = (): ChannelAdapter => {
      adapterCreateCount += 1;
      return {
        provider: "telegram",
        capabilities: {
          maxTextChars: 4000,
          supportsTyping: false,
          commitWatermarkAfterDelivery: true,
        },
        start: (ctx) =>
          new Promise<void>((resolve) => {
            ctx.signal.addEventListener(
              "abort",
              () => {
                adapterAbortCount += 1;
                resolve();
              },
              { once: true },
            );
          }),
        sendText: async (msg) => {
          sentTexts.push(msg.text);
          return { ok: true, sentAtMs: 1735008100000 };
        },
      };
    };

    const supervisor = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => {
          if (stickySnapshotOverride) {
            return [stickySnapshotOverride];
          }
          if (nextSnapshotOverride) {
            const snap = nextSnapshotOverride;
            nextSnapshotOverride = undefined;
            return [snap];
          }
          return [
            makeR9Binding({
              id: "imc_r9_p2",
              config: structuredClone(currentConfig),
              another_me_room_id: activeRoom,
              outbound_room_id: server.roomId,
              outbound_room_seq: server.roomSeq,
              outbound_room_epoch: server.roomEpoch,
              adapter_state: structuredClone(server.adapterState),
            }),
          ];
        },
        reportStatus: async (_id, report) => server.apply(report),
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: activeRoom },
        }),
        listOutbound: async (_id, afterSeq) => {
          if (activeRoom === "room_r1") {
            return {
              room_id: "room_r1",
              another_me_actor_id: "act_r9_am",
              human_actor_id: "act_r9_h",
              latest_room_seq: 5,
              has_more: false,
              items: [],
            };
          }
          if (activeRoom === "room_r2") {
            const items = [
              {
                room_seq: 1,
                event_type: "message_created" as const,
                message_id: "m_r9_r2_1",
                author_actor_id: "act_r9_am",
                author_kind: "agent",
                message_kind: "conversation",
                raw_message: "R2 msg 1",
              },
              {
                room_seq: 2,
                event_type: "message_created" as const,
                message_id: "m_r9_r2_2",
                author_actor_id: "act_r9_am",
                author_kind: "agent",
                message_kind: "conversation",
                raw_message: "R2 msg 2",
              },
            ].filter(
              (ev) => ev.room_seq <= r2LatestSeq && ev.room_seq > afterSeq,
            );
            return {
              room_id: "room_r2",
              another_me_actor_id: "act_r9_am",
              human_actor_id: "act_r9_h",
              latest_room_seq: r2LatestSeq,
              has_more: false,
              items,
            };
          }
          const r3Items = [
            {
              room_seq: 1,
              event_type: "message_created" as const,
              message_id: "m_r9_r3_1",
              author_actor_id: "act_r9_am",
              author_kind: "agent",
              message_kind: "conversation",
              raw_message: "R3 msg 1",
            },
          ].filter(
            (ev) => ev.room_seq <= r3LatestSeq && ev.room_seq > afterSeq,
          );
          return {
            room_id: "room_r3",
            another_me_actor_id: "act_r9_am",
            human_actor_id: "act_r9_h",
            latest_room_seq: r3LatestSeq,
            has_more: false,
            items: r3Items,
          };
        },
      },
      logger: makeR9Logger(),
      createAdapter: makeCountingAdapter,
    });

    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(1);
    expect(adapterAbortCount).toBe(0);

    // Switch R1 -> R2 and confirm (room_r2, epoch=1, seq=1).
    activeRoom = "room_r2";
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(server.roomId).toBe("room_r2");
      expect(server.roomEpoch).toBe(1);
      expect(server.roomSeq).toBe(1);
      expect(sentTexts).toEqual(["R2 msg 1"]);
    });
    expect(adapterCreateCount).toBe(1);
    expect(adapterAbortCount).toBe(0);

    // Inject stale same-ID R1 snapshot with DIFFERENT pre-pairing config AND
    // MISSING outbound_room_epoch (undefined). Must NOT replace runner!
    const stalePrePairingEpochLessR1 = makeR9Binding({
      id: "imc_r9_p2",
      config: { bot_id: "987654321" }, // Pre-pairing config (different fingerprint)
      another_me_room_id: "room_r1",
      outbound_room_id: "room_r1",
      outbound_room_seq: 5,
    });
    delete stalePrePairingEpochLessR1.outbound_room_epoch;
    nextSnapshotOverride = stalePrePairingEpochLessR1;
    await supervisor.reconcile();

    expect(adapterCreateCount).toBe(1);
    expect(adapterAbortCount).toBe(0);
    expect(supervisor.activeCount()).toBe(1);

    // Also inject stale same-ID R1 snapshot with DIFFERENT pre-pairing config
    // AND strictly lower outbound_room_epoch (0 < 1). Must NOT replace runner!
    nextSnapshotOverride = makeR9Binding({
      id: "imc_r9_p2",
      config: {},
      another_me_room_id: "room_r1",
      outbound_room_id: "room_r1",
      outbound_room_seq: 5,
      outbound_room_epoch: 0,
    });
    await supervisor.reconcile();

    expect(adapterCreateCount).toBe(1);
    expect(adapterAbortCount).toBe(0);
    expect(supervisor.activeCount()).toBe(1);

    // Verify local runner stayed at (room_r2, epoch=1) and delivers R2 #2 cleanly!
    r2LatestSeq = 2;
    supervisor.wakeRoom("room_r2");
    await vi.waitFor(() => {
      expect(server.roomSeq).toBe(2);
      expect(sentTexts).toEqual(["R2 msg 1", "R2 msg 2"]);
    });
    expect(server.roomId).toBe("room_r2");
    expect(server.roomEpoch).toBe(1);
    expect(server.rejected).toEqual([]);

    // Legitimate switch R2 -> R3 commits (room_r3, epoch=2) with zero 409s!
    activeRoom = "room_r3";
    r3LatestSeq = 1;
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(server.roomId).toBe("room_r3");
      expect(server.roomEpoch).toBe(2);
      expect(server.roomSeq).toBe(1);
      expect(sentTexts).toEqual(["R2 msg 1", "R2 msg 2", "R3 msg 1"]);
    });
    expect(server.rejected).toEqual([]);
    expect(adapterCreateCount).toBe(1);
    expect(adapterAbortCount).toBe(0);

    // Control: a legitimate same-ID config update carrying authoritative
    // outbound_room_epoch >= localConfirmedEpoch (2 >= 2) MUST still replace the
    // runner cleanly without losing R3 / epoch 2!
    currentConfig = {
      remote_user_id: "888",
      bot_id: "987654321",
      mode: "updated",
    };
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(2);
    expect(adapterAbortCount).toBe(1);
    expect(server.rejected).toEqual([]);

    // Pause -> resume with a stale epoch-less R1 snapshot: Snapshot Epoch Gate
    // must ALSO refuse to start a stale runner until an authoritative epoch >= 2
    // snapshot arrives.
    supervisor.setPaused(true);
    await vi.waitFor(() => {
      expect(adapterAbortCount).toBe(2);
      expect(supervisor.activeCount()).toBe(0);
    });
    stickySnapshotOverride = stalePrePairingEpochLessR1;
    supervisor.setPaused(false);
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(2);
    expect(supervisor.activeCount()).toBe(0);

    // Authoritative (room_r3, epoch=2) snapshot starts runner cleanly.
    stickySnapshotOverride = undefined;
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(3);
    expect(supervisor.activeCount()).toBe(1);
    expect(server.rejected).toEqual([]);

    await supervisor.stop();
  });
});
