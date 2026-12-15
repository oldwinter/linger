import type { PendingQuestionCardState } from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type {
  AdapterRunContext,
  CardActionOutcome,
  ChannelAdapter,
} from "../../src/channels/adapter.js";
import { handlePendingCardReply } from "../../src/channels/pending-card-reply.js";
import {
  buildTelegramCardReplyMarkup,
  telegramCardDecisionTag,
  type TelegramUpdate,
} from "../../src/channels/providers/telegram/index.js";
import { shouldIgnoreReconcileBindingSnapshot } from "../../src/channels/supervisor-room-state.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  InternalIMChannelBinding,
  InternalIMChannelOutboundPage,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";

const R8_BOT_TOKEN = "987654321:AAH_round8_closure_token_ABCDEFGHIJ";

function makeR8Logger() {
  return createJsonLogger({ service: "channels-r8-test", write: () => {} });
}

function okJson(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function makeR8Binding(
  overrides: Partial<InternalIMChannelBinding> = {},
): InternalIMChannelBinding {
  return {
    id: "imc_tg_r8",
    tenant_id: "ten_r8",
    account_id: "acc_r8",
    human_actor_id: "act_r8_h",
    provider: "telegram",
    enabled: true,
    credentials: { bot_token: R8_BOT_TOKEN },
    config: { remote_user_id: "888", bot_id: "987654321" },
    adapter_state: { chat_id: "888" },
    another_me_actor_id: "act_r8_am",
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
): PendingQuestionCardState {
  return {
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
    author_actor_id: "act_r8_am",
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
      decision_owner: { id: "act_r8_h", kind: "human", display_name: "Bob" },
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

/** Dual-field CAS server simulator enforcing expected_outbound_room_id + expected_outbound_room_epoch. */
class Round8CasServer {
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
    if (report.adapter_state_patch) {
      for (const [key, value] of Object.entries(report.adapter_state_patch)) {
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

describe("Telegram + Channels Round-8 closure regressions", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("blocks an earlier multi-step question C1 Q1 callback during R2 cold start without pending_card_transition, preserving C2 Q2 WAL and never resending C2 Q1 (P1)", async () => {
    const c1Card = makeMultiStepQuestionCard(
      "dec_r8_c1",
      "C1 Q1 choose env?",
      "C1 Q2 confirm env?",
    );
    const c2Event = makeQuestionOutboundEvent(
      "dec_r8_c2",
      2,
      "C2 Q1 unique prompt?",
      "C2 Q2 confirm rollout?",
    );
    const c1Tag = telegramCardDecisionTag(c1Card.decisionId);
    const c2Tag = telegramCardDecisionTag("dec_r8_c2");

    const validC1Q1CallbackData =
      buildTelegramCardReplyMarkup(c1Card)?.inline_keyboard[0]?.[0]
        ?.callback_data;
    expect(validC1Q1CallbackData).toBe(`qr:${c1Tag}:1:0:0`);

    const makeC1CallbackUpdate = (
      cbqId: string,
      updateId: number,
    ): TelegramUpdate => ({
      update_id: updateId,
      callback_query: {
        id: cbqId,
        from: { id: 888, is_bot: false, first_name: "Bob" },
        data: validC1Q1CallbackData!,
        message: {
          message_id: 9301,
          date: 1735008000,
          chat: { id: 888, type: "private" },
        },
      },
    });

    const c2Q2Wal = {
      phase: "sent_question",
      decisionId: "dec_r8_c2",
      version: 1,
      stepIndex: 1,
      questionIndex: 1,
      sourceExternalId: "upd_q1_c2",
      sentChunks: 0,
      cardSent: true,
      roomId: "room_r2",
      roomSeq: 2,
      sentMessageId: 9202,
      sentAtMs: 1735008010000,
      sendPatch: {
        active_card_ref: {
          tag: c2Tag,
          decisionId: "dec_r8_c2",
          kind: "question",
          version: 1,
          stepIndex: 1,
          messageId: 9202,
          selectedCheckboxes: [],
        },
      },
    };

    // Control check: WITHOUT C2's higher-roomSeq WAL, this exact C1 Q1 callback
    // genuinely advances C1 to Q2 and sends "C1 Q2 confirm env?".
    const controlSent: string[] = [];
    let controlPoll = 0;
    const supControl = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR8Binding({
            id: "imc_r8_p1_ctrl",
            another_me_room_id: "room_r2",
            outbound_room_id: "room_r2",
            outbound_room_seq: 1,
            outbound_room_epoch: 1,
            pending_card: structuredClone(c1Card) as unknown as Record<
              string,
              unknown
            >,
            adapter_state: {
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
            },
          }),
        ],
        reportStatus: async () => true,
        checkDecisionOpen: async () => "open",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async () => ({
          room_id: "room_r2",
          another_me_actor_id: "act_r8_am",
          human_actor_id: "act_r8_h",
          latest_room_seq: 1,
          has_more: false,
          items: [],
        }),
      },
      logger: makeR8Logger(),
      fetchImpl: vi.fn(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = url.split("/").pop() ?? "";
        if (method === "getUpdates") {
          controlPoll += 1;
          if (controlPoll === 1) {
            return okJson({
              ok: true,
              result: [makeC1CallbackUpdate("cb_r8_ctrl", 8801)],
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
          controlSent.push(body.text ?? "");
          return okJson({
            ok: true,
            result: { message_id: 9401, date: 1735008020 },
          });
        }
        return okJson({ ok: true, result: true });
      }),
    });
    await supControl.reconcile();
    await vi.waitFor(() => {
      expect(controlSent.some((t) => t.includes("C1 Q2 confirm env?"))).toBe(
        true,
      );
    });
    await supControl.stop();

    // Layer 1 (real TelegramBotAdapter cold start): R2 has C1 (seq=1, open multi-step
    // question) as pending_card with NO pending_card_transition, and C2 (seq=2) already
    // has its Q2 WAL persisted. Pause outbound catch-up and click C1's Q1 button.
    const serverL1 = new Round8CasServer({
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
        pending_question_delivery: structuredClone(c2Q2Wal),
      },
    });
    let releaseOutboundL1!: () => void;
    const outboundHoldL1 = new Promise<void>((r) => {
      releaseOutboundL1 = r;
    });
    const sentTextsL1: string[] = [];
    const callbackAnswersL1: Array<{ text?: string }> = [];
    const clearedMarkupsL1: number[] = [];
    let pollL1 = 0;

    const supL1 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR8Binding({
            id: "imc_r8_p1_l1",
            another_me_room_id: "room_r2",
            outbound_room_id: serverL1.roomId,
            outbound_room_seq: serverL1.roomSeq,
            outbound_room_epoch: serverL1.roomEpoch,
            pending_card: structuredClone(serverL1.pendingCard),
            adapter_state: structuredClone(serverL1.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => serverL1.apply(report),
        checkDecisionOpen: async () => "open",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async (_id, afterSeq) => {
          await outboundHoldL1;
          return {
            room_id: "room_r2",
            another_me_actor_id: "act_r8_am",
            human_actor_id: "act_r8_h",
            latest_room_seq: 2,
            has_more: false,
            items: afterSeq < 2 ? [c2Event] : [],
          };
        },
      },
      logger: makeR8Logger(),
      fetchImpl: vi.fn(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        if (method === "getUpdates") {
          pollL1 += 1;
          if (pollL1 === 1) {
            return okJson({
              ok: true,
              result: [makeC1CallbackUpdate("cb_r8_l1_c1", 8810)],
            });
          }
          return await new Promise<Response>((_res, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        if (method === "answerCallbackQuery") {
          callbackAnswersL1.push(
            typeof body.text === "string" ? { text: body.text } : {},
          );
          return okJson({ ok: true, result: true });
        }
        if (method === "editMessageReplyMarkup") {
          if (typeof body.message_id === "number") {
            clearedMarkupsL1.push(body.message_id);
          }
          return okJson({ ok: true, result: true });
        }
        if (method === "sendMessage") {
          sentTextsL1.push(typeof body.text === "string" ? body.text : "");
          return okJson({
            ok: true,
            result: { message_id: 9410, date: 1735008030 },
          });
        }
        return okJson({ ok: true, result: true });
      }),
    });

    await supL1.reconcile();
    await vi.waitFor(() => {
      expect(callbackAnswersL1).toContainEqual({
        text: "This prompt is no longer active.",
      });
      expect(clearedMarkupsL1).toContain(9301);
    });

    // C1 MUST NOT advance or touch C2's Q2 WAL!
    expect(sentTextsL1).toEqual([]);
    expect(serverL1.adapterState.pending_question_delivery).toMatchObject({
      roomId: "room_r2",
      roomSeq: 2,
      decisionId: "dec_r8_c2",
      stepIndex: 1,
      cardSent: true,
    });
    expect(
      serverL1.accepted.some(
        (r) => r.adapter_state_patch?.pending_question_delivery !== undefined,
      ),
    ).toBe(false);

    // Resume outbound catch-up: Event 2 (C2) replays and MUST NEVER resend C2 Q1!
    releaseOutboundL1();
    await vi.waitFor(() => {
      expect(serverL1.roomSeq).toBe(2);
    });
    await supL1.stop();
    expect(sentTextsL1.some((t) => t.includes("C2 Q1 unique prompt?"))).toBe(
      false,
    );
    expect(sentTextsL1.some((t) => t.includes("C1 Q2 confirm env?"))).toBe(
      false,
    );
    expect(serverL1.adapterState.pending_question_delivery).toMatchObject({
      roomId: "room_r2",
      roomSeq: 2,
      decisionId: "dec_r8_c2",
      stepIndex: 1,
      cardSent: true,
    });

    // Layer 2 (direct Supervisor #handleCardAction check): even if an adapter
    // forwards a valid C1 Q1 InboundCardAction directly while outbound is paused
    // and there is NO pending_card_transition, Supervisor MUST reject it as "stale",
    // notify the user, leave C2's Q2 WAL untouched, and never resend C2 Q1 after resume!
    const serverL2 = new Round8CasServer({
      roomId: "room_r2",
      roomSeq: 1,
      roomEpoch: 1,
      pendingCard: structuredClone(c1Card) as unknown as Record<
        string,
        unknown
      >,
      adapterState: {
        chat_id: "888",
        pending_question_delivery: structuredClone(c2Q2Wal),
      },
    });
    let releaseOutboundL2!: () => void;
    const outboundHoldL2 = new Promise<void>((r) => {
      releaseOutboundL2 = r;
    });
    const sentTextsL2: string[] = [];
    const sentCardsL2: string[] = [];
    let adapterCtxL2: AdapterRunContext | undefined;

    const directAdapterL2: ChannelAdapter = {
      provider: "telegram",
      capabilities: {
        maxTextChars: 4000,
        supportsTyping: false,
        commitWatermarkAfterDelivery: true,
      },
      start: (ctx) => {
        adapterCtxL2 = ctx;
        return new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      sendText: async (msg) => {
        sentTextsL2.push(msg.text);
        return { ok: true, sentAtMs: 1735008040000 };
      },
      sendCard: async (card) => {
        sentCardsL2.push(card.text);
        return { ok: true, sentMessageId: 9420, sentAtMs: 1735008040000 };
      },
    };

    const supL2 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR8Binding({
            id: "imc_r8_p1_l2",
            another_me_room_id: "room_r2",
            outbound_room_id: serverL2.roomId,
            outbound_room_seq: serverL2.roomSeq,
            outbound_room_epoch: serverL2.roomEpoch,
            pending_card: structuredClone(serverL2.pendingCard),
            adapter_state: structuredClone(serverL2.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => serverL2.apply(report),
        checkDecisionOpen: async () => "open",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async (_id, afterSeq) => {
          await outboundHoldL2;
          return {
            room_id: "room_r2",
            another_me_actor_id: "act_r8_am",
            human_actor_id: "act_r8_h",
            latest_room_seq: 2,
            has_more: false,
            items: afterSeq < 2 ? [c2Event] : [],
          };
        },
      },
      logger: makeR8Logger(),
      createAdapter: () => directAdapterL2,
    });

    await supL2.reconcile();
    expect(adapterCtxL2?.onCardAction).toBeDefined();

    const actionOutcome: CardActionOutcome = await adapterCtxL2!.onCardAction!({
      externalId: "cbq:987654321:cb_r8_l2_c1",
      senderExternalId: "888",
      decisionId: c1Card.decisionId,
      expectedVersion: 1,
      stepIndex: 0,
      answerText: "1",
    });

    expect(actionOutcome).toBe("stale");
    expect(sentTextsL2).toEqual([
      "That prompt was already answered or changed in Linger.",
    ]);
    expect(sentCardsL2).toEqual([]);
    expect(serverL2.adapterState.pending_question_delivery).toMatchObject({
      roomId: "room_r2",
      roomSeq: 2,
      decisionId: "dec_r8_c2",
      stepIndex: 1,
      cardSent: true,
    });
    expect(
      serverL2.accepted.some(
        (r) => r.adapter_state_patch?.pending_question_delivery !== undefined,
      ),
    ).toBe(false);

    releaseOutboundL2();
    await vi.waitFor(() => {
      expect(serverL2.roomSeq).toBe(2);
    });
    await supL2.stop();

    expect(sentCardsL2.some((t) => t.includes("C2 Q1 unique prompt?"))).toBe(
      false,
    );
    expect(sentTextsL2.some((t) => t.includes("C2 Q1 unique prompt?"))).toBe(
      false,
    );
    expect(serverL2.adapterState.pending_question_delivery).toMatchObject({
      roomId: "room_r2",
      roomSeq: 2,
      decisionId: "dec_r8_c2",
      stepIndex: 1,
      cardSent: true,
    });
  });

  it("refuses to overwrite or clear a higher-roomSeq card's WAL inside handlePendingCardReply, while allowing a newer card to advance (P1 defense-in-depth)", async () => {
    const c1Card = makeMultiStepQuestionCard("dec_r8_c1", "C1 Q1?", "C1 Q2?");
    const c3Card = makeMultiStepQuestionCard("dec_r8_c3", "C3 Q1?", "C3 Q2?");
    const reports: InternalIMChannelStatusReport[] = [];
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
        return { ok: true, sentMessageId: 9501, sentAtMs: 1735008050000 };
      },
    };

    const runnerC1 = {
      bindingId: "imc_r8_direct",
      adapter: stubAdapter,
      roomId: "room_r2",
      persistedOutboundRoomId: "room_r2",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "act_r8_am",
      humanActorId: "act_r8_h",
      outboundSeq: 1,
      pendingCard: structuredClone(c1Card),
      initialOutboundSynced: false,
      pendingQuestionDelivery: {
        phase: "sent_question" as const,
        decisionId: "dec_r8_c2",
        version: 1,
        stepIndex: 1,
        questionIndex: 1,
        sourceExternalId: "upd_c2_q1",
        sentChunks: 0,
        cardSent: true,
        roomId: "room_r2",
        roomSeq: 2,
        sentMessageId: 9202,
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
        ingestInbound: async () => ({
          ok: true as const,
          value: { accepted: true, kind: "message" as const },
        }),
        listOutbound: async () => undefined,
      },
      logger: makeR8Logger(),
      rememberHandledCard: () => {},
      sendNotice: async () => {},
      setTypingBestEffort: () => {},
      onBindingRevoked: () => {},
    };

    // Earlier card C1 (roomSeq=1 < WAL roomSeq=2) MUST be blocked and NEVER mutate WAL.
    const blocked = await handlePendingCardReply(
      runnerC1,
      replyCtx,
      "cbq_c1_q1",
      "888",
      "1",
      undefined,
      true,
      {
        decisionId: c1Card.decisionId,
        version: 1,
        cardKind: "question",
        stepIndex: 0,
      },
    );
    expect(blocked).toEqual({
      handled: false,
      patchPersisted: false,
      outcomeKind: "stale",
    });
    expect(reports).toEqual([]);
    expect(sentCards).toEqual([]);
    expect(runnerC1.pendingQuestionDelivery).toMatchObject({
      decisionId: "dec_r8_c2",
      roomId: "room_r2",
      roomSeq: 2,
      stepIndex: 1,
    });

    // Newer card C3 (roomSeq=3 > WAL roomSeq=2) MUST be permitted to advance normally.
    const runnerC3 = {
      ...runnerC1,
      outboundSeq: 3,
      pendingCard: structuredClone(c3Card),
      initialOutboundSynced: true,
      pendingQuestionDelivery: structuredClone(
        runnerC1.pendingQuestionDelivery,
      ),
    };
    const advanced = await handlePendingCardReply(
      runnerC3,
      replyCtx,
      "cbq_c3_q1",
      "888",
      "1",
      undefined,
      true,
      {
        decisionId: c3Card.decisionId,
        version: 1,
        cardKind: "question",
        stepIndex: 0,
      },
    );
    expect(advanced).toEqual({
      handled: true,
      patchPersisted: true,
      outcomeKind: "next_question",
    });
    expect(sentCards.some((t) => t.includes("C3 Q2?"))).toBe(true);
    expect(runnerC3.pendingQuestionDelivery).toBeUndefined();
  });

  it("ignores mixed-version epoch-less R1 snapshots after confirming R2 / epoch 1, preserving R2 / epoch 1 and allowing real R2 / epoch 1 and subsequent R2 -> R3 switches without 409s (P2)", async () => {
    const server = new Round8CasServer({
      roomId: "room_r1",
      roomSeq: 5,
      roomEpoch: 0,
      adapterState: { chat_id: "888" },
    });
    let activeRoom = "room_r1";
    let r2LatestSeq = 1;
    let r3LatestSeq = 1;
    let nextSnapshotOverride: InternalIMChannelBinding | undefined;
    const sentTexts: string[] = [];

    const adapter: ChannelAdapter = {
      provider: "telegram",
      capabilities: {
        maxTextChars: 4000,
        supportsTyping: false,
        commitWatermarkAfterDelivery: true,
      },
      start: (ctx) =>
        new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        }),
      sendText: async (msg) => {
        sentTexts.push(msg.text);
        return { ok: true, sentAtMs: 1735008100000 };
      },
    };

    const supervisor = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => {
          if (nextSnapshotOverride) {
            const snap = nextSnapshotOverride;
            nextSnapshotOverride = undefined;
            return [snap];
          }
          return [
            makeR8Binding({
              id: "imc_r8_p2",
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
              another_me_actor_id: "act_r8_am",
              human_actor_id: "act_r8_h",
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
                message_id: "m_r2_1",
                author_actor_id: "act_r8_am",
                author_kind: "agent",
                message_kind: "conversation",
                raw_message: "R2 hello 1",
              },
              {
                room_seq: 2,
                event_type: "message_created" as const,
                message_id: "m_r2_2",
                author_actor_id: "act_r8_am",
                author_kind: "agent",
                message_kind: "conversation",
                raw_message: "R2 hello 2",
              },
            ].filter(
              (ev) => ev.room_seq <= r2LatestSeq && ev.room_seq > afterSeq,
            );
            return {
              room_id: "room_r2",
              another_me_actor_id: "act_r8_am",
              human_actor_id: "act_r8_h",
              latest_room_seq: r2LatestSeq,
              has_more: false,
              items,
            };
          }
          const r3Items = [
            {
              room_seq: 1,
              event_type: "message_created" as const,
              message_id: "m_r3_1",
              author_actor_id: "act_r8_am",
              author_kind: "agent",
              message_kind: "conversation",
              raw_message: "R3 hello 1",
            },
          ].filter(
            (ev) => ev.room_seq <= r3LatestSeq && ev.room_seq > afterSeq,
          );
          return {
            room_id: "room_r3",
            another_me_actor_id: "act_r8_am",
            human_actor_id: "act_r8_h",
            latest_room_seq: r3LatestSeq,
            has_more: false,
            items: r3Items,
          };
        },
      },
      logger: makeR8Logger(),
      createAdapter: () => adapter,
    });

    await supervisor.reconcile();

    // Switch R1 -> R2 and confirm (room_r2, epoch=1, seq=1).
    activeRoom = "room_r2";
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(server.roomId).toBe("room_r2");
      expect(server.roomEpoch).toBe(1);
      expect(server.roomSeq).toBe(1);
      expect(sentTexts).toEqual(["R2 hello 1"]);
    });

    // Inject mixed-version legacy R1 snapshot with MISSING outbound_room_epoch (undefined).
    const legacyUndefinedEpochR1 = makeR8Binding({
      id: "imc_r8_p2",
      another_me_room_id: "room_r1",
      outbound_room_id: "room_r1",
      outbound_room_seq: 5,
    });
    delete legacyUndefinedEpochR1.outbound_room_epoch;
    nextSnapshotOverride = legacyUndefinedEpochR1;
    await supervisor.reconcile();

    // Also inject mixed-version R1 snapshot with runtime `null` outbound_room_epoch.
    nextSnapshotOverride = makeR8Binding({
      id: "imc_r8_p2",
      another_me_room_id: "room_r1",
      outbound_room_id: "room_r1",
      outbound_room_seq: 5,
      outbound_room_epoch: null as unknown as number,
    });
    await supervisor.reconcile();

    // Verify local runner stayed on (room_r2, epoch=1) and delivers R2 #2 cleanly!
    r2LatestSeq = 2;
    supervisor.wakeRoom("room_r2");
    await vi.waitFor(() => {
      expect(server.roomSeq).toBe(2);
      expect(sentTexts).toEqual(["R2 hello 1", "R2 hello 2"]);
    });
    expect(server.roomId).toBe("room_r2");
    expect(server.roomEpoch).toBe(1);
    expect(server.rejected).toEqual([]);

    // Inject real authoritative (room_r2, epoch=1) snapshot: MUST be accepted cleanly.
    await supervisor.reconcile();
    expect(server.rejected).toEqual([]);

    // Now perform a legitimate subsequent room switch R2 -> R3: MUST commit (room_r3, epoch=2)
    // and deliver R3 #1 with ZERO 409 rejections!
    activeRoom = "room_r3";
    r3LatestSeq = 1;
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(server.roomId).toBe("room_r3");
      expect(server.roomEpoch).toBe(2);
      expect(server.roomSeq).toBe(1);
      expect(sentTexts).toEqual(["R2 hello 1", "R2 hello 2", "R3 hello 1"]);
    });
    expect(server.rejected).toEqual([]);
    const r3Writes = server.accepted.filter(
      (r) => r.outbound_room_id === "room_r3",
    );
    expect(
      r3Writes.some(
        (r) =>
          r.expected_outbound_room_id === "room_r2" &&
          r.expected_outbound_room_epoch === 1,
      ),
    ).toBe(true);
    expect(
      r3Writes.some(
        (r) =>
          r.expected_outbound_room_id === "room_r3" &&
          r.expected_outbound_room_epoch === 2 &&
          r.outbound_room_seq === 1,
      ),
    ).toBe(true);
    await supervisor.stop();
  });

  it("enforces epoch-less snapshot rejection in shouldIgnoreReconcileBindingSnapshot once an authoritative epoch is confirmed while preserving legacy compatibility (P2 unit)", () => {
    const dummyAdapter: ChannelAdapter = {
      provider: "telegram",
      capabilities: { maxTextChars: 4000, supportsTyping: false },
      start: async () => undefined,
      sendText: async () => ({ ok: true }),
    };
    const epochLessR1 = makeR8Binding({
      another_me_room_id: "room_r1",
      outbound_room_id: "room_r1",
      outbound_room_seq: 5,
    });
    delete epochLessR1.outbound_room_epoch;

    // Confirmed epoch=1 on R2: reject both undefined and null epoch-less R1 snapshots.
    const confirmedR2 = {
      bindingId: "imc_u1",
      adapter: dummyAdapter,
      roomId: "room_r2",
      persistedOutboundRoomId: "room_r2",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "act_r8_am",
      humanActorId: "act_r8_h",
      outboundSeq: 1,
      pendingCard: undefined,
    };
    expect(shouldIgnoreReconcileBindingSnapshot(confirmedR2, epochLessR1)).toBe(
      true,
    );
    expect(
      shouldIgnoreReconcileBindingSnapshot(confirmedR2, {
        ...epochLessR1,
        outbound_room_epoch: null as unknown as number,
      }),
    ).toBe(true);

    // Even when outboundRoomEpochConfirmed flag is omitted, outboundRoomEpoch > 0 still blocks.
    expect(
      shouldIgnoreReconcileBindingSnapshot(
        { ...confirmedR2, outboundRoomEpochConfirmed: undefined },
        epochLessR1,
      ),
    ).toBe(true);

    // Real authoritative R2 / epoch 1 and R2 -> R3 / epoch 1 snapshots are accepted.
    expect(
      shouldIgnoreReconcileBindingSnapshot(
        confirmedR2,
        makeR8Binding({
          another_me_room_id: "room_r2",
          outbound_room_id: "room_r2",
          outbound_room_epoch: 1,
        }),
      ),
    ).toBe(false);
    expect(
      shouldIgnoreReconcileBindingSnapshot(
        confirmedR2,
        makeR8Binding({
          another_me_room_id: "room_r3",
          outbound_room_id: "room_r2",
          outbound_room_epoch: 1,
        }),
      ),
    ).toBe(false);

    // Pure legacy runner (epoch 0, never observed authoritative epoch) remains compatible.
    const unconfirmedLegacyR1 = {
      ...confirmedR2,
      roomId: "room_r1",
      persistedOutboundRoomId: "room_r1",
      outboundRoomEpoch: 0,
      outboundRoomEpochConfirmed: false,
    };
    const epochLessR2Switch = makeR8Binding({
      another_me_room_id: "room_r2",
      outbound_room_id: "room_r1",
      outbound_room_seq: 5,
    });
    delete epochLessR2Switch.outbound_room_epoch;
    expect(
      shouldIgnoreReconcileBindingSnapshot(
        unconfirmedLegacyR1,
        epochLessR2Switch,
      ),
    ).toBe(false);
  });
});
