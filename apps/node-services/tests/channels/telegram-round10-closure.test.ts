import type { PendingQuestionCardState } from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type { ChannelAdapter } from "../../src/channels/adapter.js";
import { attachPendingCardOriginMeta } from "../../src/channels/pending-card-codec.js";
import {
  buildTelegramCardReplyMarkup,
  telegramCardDecisionTag,
  type TelegramUpdate,
} from "../../src/channels/providers/telegram/index.js";
import { shouldClearSupersededPendingCardAtWatermark } from "../../src/channels/supervisor-room-state.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  InternalIMChannelBinding,
  InternalIMChannelOutboundPage,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";

const R10_BOT_TOKEN = "987654321:AAH_round10_closure_token_ABCDEFGHIJ";

function makeR10Logger() {
  return createJsonLogger({ service: "channels-r10-test", write: () => {} });
}

function okJson(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function makeR10Binding(
  overrides: Partial<InternalIMChannelBinding> = {},
): InternalIMChannelBinding {
  return {
    id: "imc_tg_r10",
    tenant_id: "ten_r10",
    account_id: "acc_r10",
    human_actor_id: "act_r10_h",
    provider: "telegram",
    enabled: true,
    credentials: { bot_token: R10_BOT_TOKEN },
    config: { remote_user_id: "888", bot_id: "987654321" },
    adapter_state: { chat_id: "888" },
    another_me_actor_id: "act_r10_am",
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
    author_actor_id: "act_r10_am",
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
      decision_owner: { id: "act_r10_h", kind: "human", display_name: "Bob" },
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

function makePlainTextOutboundEvent(
  roomSeq: number,
  messageId: string,
  text: string,
): InternalIMChannelOutboundPage["items"][number] {
  return {
    room_seq: roomSeq,
    event_type: "message_created",
    message_id: messageId,
    author_actor_id: "act_r10_am",
    author_kind: "agent",
    message_kind: "conversation",
    raw_message: text,
  };
}

/** Dual-field CAS server simulator mirroring TeamHub SQL UpdateIMChannelRuntimeState. */
class Round10CasServer {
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

describe("Telegram + Channels Round-10 closure regressions", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("preserves active unanswered C2 pending_card, active_card_ref, and Q2 WAL when an ordinary plain-text message advances deferredWatermark to seq 3 and keeps C2 buttons responsive (P1)", async () => {
    const c1Card = makeMultiStepQuestionCard(
      "dec_r10_c1",
      "C1 Q1 choose region?",
      "C1 Q2 confirm region?",
      { roomId: "room_r2", roomSeq: 1 },
    );
    const c2Event = makeQuestionOutboundEvent(
      "dec_r10_c2",
      2,
      "C2 Q1 choose deploy target?",
      "C2 Q2 confirm deploy target?",
    );
    const plainTextSeq3 = makePlainTextOutboundEvent(
      3,
      "msg_r10_plain_3",
      "Extra deployment notes while you decide.",
    );
    const plainTextSeq4 = makePlainTextOutboundEvent(
      4,
      "msg_r10_plain_4",
      "Second follow-up note before you click.",
    );

    const c1Tag = telegramCardDecisionTag(c1Card.decisionId);
    const c2Tag = telegramCardDecisionTag("dec_r10_c2");
    const c2Q1Card = makeMultiStepQuestionCard(
      "dec_r10_c2",
      "C2 Q1 choose deploy target?",
      "C2 Q2 confirm deploy target?",
      { roomId: "room_r2", roomSeq: 2 },
    );
    const c2Q2Card: PendingQuestionCardState = {
      ...c2Q1Card,
      currentIndex: 1,
      answers: { q1: "a" },
    };
    const validC2Q1CallbackData =
      buildTelegramCardReplyMarkup(c2Q1Card)?.inline_keyboard[0]?.[0]
        ?.callback_data;
    const validC2Q2CallbackData =
      buildTelegramCardReplyMarkup(c2Q2Card)?.inline_keyboard[0]?.[0]
        ?.callback_data;
    expect(validC2Q1CallbackData).toBe(`qr:${c2Tag}:1:0:0`);
    expect(validC2Q2CallbackData).toBe(`qr:${c2Tag}:1:1:0`);

    const c2Q2Wal = {
      phase: "sent_question",
      decisionId: "dec_r10_c2",
      version: 1,
      stepIndex: 1,
      questionIndex: 1,
      sourceExternalId: "cbq:987654321:cb_r10_c2_q1",
      sentChunks: 0,
      cardSent: true,
      roomId: "room_r2",
      roomSeq: 2,
      sentMessageId: 9602,
      sentAtMs: 1735008010000,
      sendPatch: {
        active_card_ref: {
          tag: c2Tag,
          decisionId: "dec_r10_c2",
          kind: "question",
          version: 1,
          stepIndex: 1,
          messageId: 9602,
          selectedCheckboxes: [],
        },
      },
    };

    const server = new Round10CasServer({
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
          messageId: 9501,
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
              decisionId: "dec_r10_c2",
              kind: "question",
              version: 1,
              stepIndex: 0,
              messageId: 9601,
              selectedCheckboxes: [],
            },
          },
          sentHtmlAttachments: 0,
          sentDocuments: 0,
        },
        pending_question_delivery: structuredClone(c2Q2Wal),
      },
    });

    const sentTexts: string[] = [];
    const callbackAnswers: Array<{ text?: string }> = [];
    const submittedDecisions: Array<{
      decisionId: string;
      answers?: Record<string, unknown>;
    }> = [];
    let latestSeq = 3;
    let pollStage: "idle" | "click_q1" | "click_q2" | "done" = "idle";

    let releasePoll: (() => void) | undefined;
    const wakePoll = () => {
      const fn = releasePoll;
      releasePoll = undefined;
      fn?.();
    };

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

    const supervisor = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR10Binding({
            id: "imc_r10_p1_plain_text",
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
        decideCard: async (_id, decisionId, request) => {
          submittedDecisions.push({
            decisionId,
            ...(request.answers ? { answers: request.answers } : {}),
          });
          return "ok";
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async (_id, afterSeq) => {
          const allItems = [c2Event, plainTextSeq3, plainTextSeq4].filter(
            (ev) => ev.room_seq <= latestSeq && ev.room_seq > afterSeq,
          );
          return {
            room_id: "room_r2",
            another_me_actor_id: "act_r10_am",
            human_actor_id: "act_r10_h",
            latest_room_seq: latestSeq,
            has_more: false,
            items: allItems,
          };
        },
      },
      logger: makeR10Logger(),
      fetchImpl: vi.fn(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        if (method === "getUpdates") {
          if (pollStage === "click_q1") {
            pollStage = "idle";
            return okJson({
              ok: true,
              result: [
                makeCallbackUpdate(
                  "cb_r10_c2_q1",
                  10101,
                  validC2Q1CallbackData!,
                  9601,
                ),
              ],
            });
          }
          if (pollStage === "click_q2") {
            pollStage = "done";
            return okJson({
              ok: true,
              result: [
                makeCallbackUpdate(
                  "cb_r10_c2_q2",
                  10102,
                  validC2Q2CallbackData!,
                  9602,
                ),
              ],
            });
          }
          return await new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
              releasePoll = undefined;
              reject(new DOMException("Aborted", "AbortError"));
            };
            init?.signal?.addEventListener("abort", onAbort, { once: true });
            releasePoll = () => {
              init?.signal?.removeEventListener("abort", onAbort);
              resolve(okJson({ ok: true, result: [] }));
            };
          });
        }
        if (method === "sendMessage") {
          sentTexts.push(typeof body.text === "string" ? body.text : "");
          return okJson({
            ok: true,
            result: { message_id: 9700 + sentTexts.length, date: 1735008020 },
          });
        }
        if (method === "answerCallbackQuery") {
          callbackAnswers.push(
            typeof body.text === "string" ? { text: body.text } : {},
          );
          return okJson({ ok: true, result: true });
        }
        return okJson({ ok: true, result: true });
      }),
    });

    // Step 1: Drain replays C2 (seq 2) AND immediately delivers plain-text seq 3.
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(server.roomSeq).toBe(3);
    });

    // C2 Q1 was NOT resent; plain text seq 3 WAS delivered; C2 card/ref/Q2 WAL
    // MUST remain completely intact after watermark reaches 3!
    expect(sentTexts).toEqual(["Extra deployment notes while you decide."]);
    expect(server.rejected).toEqual([]);
    const seq3Report = server.accepted.find((r) => r.outbound_room_seq === 3);
    expect(seq3Report).toBeDefined();
    expect(seq3Report?.clear_pending_card).toBeUndefined();
    expect(seq3Report?.adapter_state_patch?.active_card_ref).toBeUndefined();
    expect(
      seq3Report?.adapter_state_patch?.pending_question_delivery,
    ).toBeUndefined();
    expect(server.pendingCard).toMatchObject({
      decisionId: "dec_r10_c2",
      kind: "question",
      currentIndex: 0,
      roomId: "room_r2",
      roomSeq: 2,
    });
    expect(server.adapterState.active_card_ref).toMatchObject({
      decisionId: "dec_r10_c2",
      stepIndex: 0,
      messageId: 9601,
    });
    expect(server.adapterState.pending_question_delivery).toMatchObject({
      decisionId: "dec_r10_c2",
      roomId: "room_r2",
      roomSeq: 2,
      stepIndex: 1,
      cardSent: true,
    });

    // Step 2: Deliver another plain-text message at seq 4 in steady state.
    latestSeq = 4;
    supervisor.wakeRoom("room_r2");
    await vi.waitFor(() => {
      expect(server.roomSeq).toBe(4);
    });
    expect(sentTexts).toEqual([
      "Extra deployment notes while you decide.",
      "Second follow-up note before you click.",
    ]);
    expect(server.pendingCard).toMatchObject({
      decisionId: "dec_r10_c2",
      currentIndex: 0,
      roomId: "room_r2",
      roomSeq: 2,
    });
    expect(server.adapterState.active_card_ref).toMatchObject({
      decisionId: "dec_r10_c2",
      stepIndex: 0,
      messageId: 9601,
    });
    expect(server.adapterState.pending_question_delivery).toMatchObject({
      decisionId: "dec_r10_c2",
      roomId: "room_r2",
      roomSeq: 2,
      stepIndex: 1,
      cardSent: true,
    });

    // Step 3: User clicks C2 Q1 button -> reuses preserved Q2 WAL without resending Q2.
    pollStage = "click_q1";
    wakePoll();
    await vi.waitFor(() => {
      expect(server.pendingCard).toMatchObject({
        decisionId: "dec_r10_c2",
        currentIndex: 1,
      });
    });
    expect(server.adapterState.pending_question_delivery).toBeUndefined();
    expect(server.adapterState.active_card_ref).toMatchObject({
      decisionId: "dec_r10_c2",
      stepIndex: 1,
      messageId: 9602,
    });
    expect(sentTexts).toEqual([
      "Extra deployment notes while you decide.",
      "Second follow-up note before you click.",
    ]);

    // Step 4: User clicks C2 Q2 button -> submits decision cleanly!
    pollStage = "click_q2";
    wakePoll();
    await vi.waitFor(() => {
      expect(submittedDecisions).toHaveLength(1);
      expect(server.pendingCard).toBeUndefined();
    });
    expect(submittedDecisions[0]).toEqual({
      decisionId: "dec_r10_c2",
      answers: { q1: "a", q2: "yes" },
    });
    expect(callbackAnswers).not.toContainEqual({
      text: "This prompt is no longer active.",
    });

    await supervisor.stop();
  });

  it("requires an actual due same-room pendingCardTransition (or newer superseding card WAL/progress) in shouldClearSupersededPendingCardAtWatermark (P1 unit)", () => {
    const dummyAdapter: ChannelAdapter = {
      provider: "telegram",
      capabilities: {
        maxTextChars: 4000,
        supportsTyping: false,
        commitWatermarkAfterDelivery: true,
      },
      start: async () => undefined,
      sendText: async () => ({ ok: true }),
    };
    const c2Card = makeMultiStepQuestionCard("dec_r10_u_c2", "Q1?", "Q2?", {
      roomId: "room_r2",
      roomSeq: 2,
    });
    const c2Wal = {
      phase: "sent_question" as const,
      decisionId: "dec_r10_u_c2",
      version: 1,
      stepIndex: 1,
      questionIndex: 1,
      sourceExternalId: "cbq_u_c2_q1",
      sentChunks: 0,
      cardSent: true,
      roomId: "room_r2",
      roomSeq: 2,
      sentMessageId: 9802,
    };

    // Even if clearTransition=true is mistakenly passed when no pendingCardTransition
    // exists, advancing watermark to seq 3 MUST NOT clear active C2 or its WAL.
    const noTransitionResult = shouldClearSupersededPendingCardAtWatermark(
      {
        bindingId: "imc_u_r10",
        adapter: dummyAdapter,
        roomId: "room_r2",
        persistedOutboundRoomId: "room_r2",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        anotherMeActorId: "act_r10_am",
        humanActorId: "act_r10_h",
        outboundSeq: 2,
        pendingCard: c2Card,
        pendingCardTransition: undefined,
        pendingQuestionDelivery: c2Wal,
        initialOutboundSynced: true,
      },
      "room_r2",
      3,
      true,
    );
    expect(noTransitionResult).toEqual({
      clearCard: false,
      clearQuestionDelivery: false,
      clearOutboundProgress: false,
    });

    // Conversely, when an actual due same-room pendingCardTransition for C2 (seq 2)
    // supersedes an older C1 (seq 1), advancing watermark to seq 2/3 MUST clear C1
    // while keeping C2's WAL intact.
    const c1Card = makeMultiStepQuestionCard(
      "dec_r10_u_c1",
      "Old Q1?",
      "Old Q2?",
      { roomId: "room_r2", roomSeq: 1 },
    );
    const dueTransitionResult = shouldClearSupersededPendingCardAtWatermark(
      {
        bindingId: "imc_u_r10",
        adapter: dummyAdapter,
        roomId: "room_r2",
        persistedOutboundRoomId: "room_r2",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        anotherMeActorId: "act_r10_am",
        humanActorId: "act_r10_h",
        outboundSeq: 1,
        pendingCard: c1Card,
        pendingCardTransition: {
          roomId: "room_r2",
          roomSeq: 2,
          decisionId: "dec_r10_u_c2",
          version: 1,
          cardKind: "question",
          stepIndex: 0,
        },
        pendingQuestionDelivery: c2Wal,
        initialOutboundSynced: false,
      },
      "room_r2",
      3,
      true,
    );
    expect(dueTransitionResult).toEqual({
      clearCard: true,
      clearQuestionDelivery: false,
      clearOutboundProgress: true,
    });
  });

  it("records confirmed epoch immediately after CAS room switch even when initial snapshot omitted outbound_room_epoch, blocking stale epoch-less R1 snapshots after pause/resume or runner restart with zero 409s (P2)", async () => {
    const server = new Round10CasServer({
      roomId: "room_r1",
      roomSeq: 5,
      roomEpoch: 0,
      adapterState: { chat_id: "888" },
    });
    let activeRoom = "room_r1";
    let r2LatestSeq = 1;
    let r3LatestSeq = 1;
    let snapshotMode:
      | "initial_epochless_r1"
      | "epochless_r2_switch"
      | "stale_epochless_r1"
      | "stale_epochless_r1_prepairing"
      | "stale_epoch0_r1"
      | "authoritative"
      | "rotated_binding" = "initial_epochless_r1";

    const sentTexts: string[] = [];
    let adapterCreateCount = 0;
    let adapterAbortCount = 0;
    let crashCurrentAdapter: (() => void) | undefined;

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
            const finish = () => {
              crashCurrentAdapter = undefined;
              resolve();
            };
            crashCurrentAdapter = finish;
            ctx.signal.addEventListener(
              "abort",
              () => {
                adapterAbortCount += 1;
                finish();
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
          if (snapshotMode === "initial_epochless_r1") {
            const snap = makeR10Binding({
              id: "imc_r10_p2",
              another_me_room_id: "room_r1",
              outbound_room_id: "room_r1",
              outbound_room_seq: 5,
              adapter_state: structuredClone(server.adapterState),
            });
            delete snap.outbound_room_epoch;
            return [snap];
          }
          if (snapshotMode === "epochless_r2_switch") {
            const snap = makeR10Binding({
              id: "imc_r10_p2",
              another_me_room_id: "room_r2",
              outbound_room_id: "room_r1",
              outbound_room_seq: 5,
              adapter_state: structuredClone(server.adapterState),
            });
            delete snap.outbound_room_epoch;
            return [snap];
          }
          if (snapshotMode === "stale_epochless_r1") {
            const snap = makeR10Binding({
              id: "imc_r10_p2",
              another_me_room_id: "room_r1",
              outbound_room_id: "room_r1",
              outbound_room_seq: 5,
            });
            delete snap.outbound_room_epoch;
            return [snap];
          }
          if (snapshotMode === "stale_epochless_r1_prepairing") {
            const snap = makeR10Binding({
              id: "imc_r10_p2",
              config: { bot_id: "987654321" },
              another_me_room_id: "room_r1",
              outbound_room_id: "room_r1",
              outbound_room_seq: 5,
            });
            delete snap.outbound_room_epoch;
            return [snap];
          }
          if (snapshotMode === "stale_epoch0_r1") {
            return [
              makeR10Binding({
                id: "imc_r10_p2",
                another_me_room_id: "room_r1",
                outbound_room_id: "room_r1",
                outbound_room_seq: 5,
                outbound_room_epoch: 0,
              }),
            ];
          }
          if (snapshotMode === "rotated_binding") {
            const snap = makeR10Binding({
              id: "imc_r10_p2_rotated",
              another_me_room_id: "room_r3",
              outbound_room_id: "room_r3",
              outbound_room_seq: 1,
            });
            delete snap.outbound_room_epoch;
            return [snap];
          }
          return [
            makeR10Binding({
              id: "imc_r10_p2",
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
              another_me_actor_id: "act_r10_am",
              human_actor_id: "act_r10_h",
              latest_room_seq: 5,
              has_more: false,
              items: [],
            };
          }
          if (activeRoom === "room_r2") {
            const items = [
              makePlainTextOutboundEvent(1, "m_r10_r2_1", "R2 msg 1"),
              makePlainTextOutboundEvent(2, "m_r10_r2_2", "R2 msg 2"),
            ].filter(
              (ev) => ev.room_seq <= r2LatestSeq && ev.room_seq > afterSeq,
            );
            return {
              room_id: "room_r2",
              another_me_actor_id: "act_r10_am",
              human_actor_id: "act_r10_h",
              latest_room_seq: r2LatestSeq,
              has_more: false,
              items,
            };
          }
          const items = [
            makePlainTextOutboundEvent(1, "m_r10_r3_1", "R3 msg 1"),
          ].filter(
            (ev) => ev.room_seq <= r3LatestSeq && ev.room_seq > afterSeq,
          );
          return {
            room_id: "room_r3",
            another_me_actor_id: "act_r10_am",
            human_actor_id: "act_r10_h",
            latest_room_seq: r3LatestSeq,
            has_more: false,
            items,
          };
        },
      },
      logger: makeR10Logger(),
      createAdapter: makeCountingAdapter,
    });

    // 1. Initial reconcile with epoch-less R1 snapshot starts runner #1.
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(1);
    expect(supervisor.activeCount()).toBe(1);

    // 2. Switch R1 -> R2 (still without ever having seen outbound_room_epoch
    // in a reconcile snapshot!): CAS commits (room_r2, epoch=1, seq=1).
    activeRoom = "room_r2";
    snapshotMode = "epochless_r2_switch";
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(server.roomId).toBe("room_r2");
      expect(server.roomEpoch).toBe(1);
      expect(server.roomSeq).toBe(1);
      expect(sentTexts).toEqual(["R2 msg 1"]);
    });
    expect(server.rejected).toEqual([]);
    expect(adapterCreateCount).toBe(1);

    // 3. Pause -> resume (simulating airgap/pause toggle), then inject delayed
    // epoch-less R1 snapshots AND lower-epoch (0) R1 snapshot for the same
    // binding.id. Entry Snapshot Epoch Gate MUST block all of them!
    supervisor.setPaused(true);
    await vi.waitFor(() => {
      expect(adapterAbortCount).toBe(1);
      expect(supervisor.activeCount()).toBe(0);
    });

    snapshotMode = "stale_epochless_r1";
    supervisor.setPaused(false);
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(1);
    expect(supervisor.activeCount()).toBe(0);

    snapshotMode = "stale_epochless_r1_prepairing";
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(1);
    expect(supervisor.activeCount()).toBe(0);

    snapshotMode = "stale_epoch0_r1";
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(1);
    expect(supervisor.activeCount()).toBe(0);

    // 4. Authoritative (room_r2, epoch=1) snapshot starts runner #2 cleanly
    // and delivers R2 #2 with zero 409s.
    snapshotMode = "authoritative";
    r2LatestSeq = 2;
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(adapterCreateCount).toBe(2);
      expect(supervisor.activeCount()).toBe(1);
      expect(server.roomSeq).toBe(2);
      expect(sentTexts).toEqual(["R2 msg 1", "R2 msg 2"]);
    });
    expect(server.roomId).toBe("room_r2");
    expect(server.roomEpoch).toBe(1);
    expect(server.rejected).toEqual([]);

    // 5. Simulate runner crash/exit eviction followed by delayed epoch-less R1
    // snapshot -> STILL blocked by supervisor's confirmed epoch cache!
    crashCurrentAdapter?.();
    await vi.waitFor(() => {
      expect(supervisor.activeCount()).toBe(0);
    });
    snapshotMode = "stale_epochless_r1";
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(2);
    expect(supervisor.activeCount()).toBe(0);

    // 6. Authoritative snapshot restores runner #3, and subsequent R2 -> R3
    // switch commits (room_r3, epoch=2) with zero 409 rejections!
    snapshotMode = "authoritative";
    activeRoom = "room_r3";
    r3LatestSeq = 1;
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(adapterCreateCount).toBe(3);
      expect(server.roomId).toBe("room_r3");
      expect(server.roomEpoch).toBe(2);
      expect(server.roomSeq).toBe(1);
      expect(sentTexts).toEqual(["R2 msg 1", "R2 msg 2", "R3 msg 1"]);
    });
    expect(server.rejected).toEqual([]);

    // 7. Control: revoking old binding.id and rotating to a new binding.id
    // cleanly allows the new binding.id to start without inheriting old state.
    await supervisor.revokeBinding("imc_r10_p2", "rotated");
    expect(supervisor.activeCount()).toBe(0);
    snapshotMode = "rotated_binding";
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(4);
    expect(supervisor.activeCount()).toBe(1);

    await supervisor.stop();
  });
});
