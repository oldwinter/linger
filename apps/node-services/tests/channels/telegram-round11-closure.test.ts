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
import {
  buildTelegramCardReplyMarkup,
  telegramCardDecisionTag,
  type TelegramUpdate,
} from "../../src/channels/providers/telegram/index.js";
import {
  recordCommittedRoomSwitchOnRunner,
  shouldDeferRunnerCardCallback,
  type ConfirmedBindingEpoch,
} from "../../src/channels/supervisor-room-state.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  InternalIMChannelBinding,
  InternalIMChannelOutboundPage,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";

const R11_BOT_TOKEN = "987654321:AAH_round11_closure_token_ABCDEFGHIJ";

function makeR11Logger() {
  return createJsonLogger({ service: "channels-r11-test", write: () => {} });
}

function okJson(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function deferred(): { readonly promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeEpochlessBinding(
  overrides: Partial<InternalIMChannelBinding>,
): InternalIMChannelBinding {
  const snap = makeR11Binding(overrides);
  delete snap.outbound_room_epoch;
  return snap;
}

function makeStubAdapter(hooks?: {
  readonly onStart?: (ctx: AdapterRunContext) => void;
  readonly onAbort?: () => void;
  readonly onSendText?: (text: string) => void;
}): ChannelAdapter {
  return {
    provider: "telegram",
    capabilities: {
      maxTextChars: 4000,
      supportsTyping: false,
      commitWatermarkAfterDelivery: true,
    },
    start: (ctx) => {
      hooks?.onStart?.(ctx);
      return new Promise<void>((resolve) => {
        ctx.signal.addEventListener(
          "abort",
          () => {
            hooks?.onAbort?.();
            resolve();
          },
          { once: true },
        );
      });
    },
    sendText: async (msg) => {
      hooks?.onSendText?.(msg.text);
      return { ok: true, sentAtMs: 1735008100000 };
    },
  };
}

function makeR11Binding(
  overrides: Partial<InternalIMChannelBinding> = {},
): InternalIMChannelBinding {
  return {
    id: "imc_tg_r11",
    tenant_id: "ten_r11",
    account_id: "acc_r11",
    human_actor_id: "act_r11_h",
    provider: "telegram",
    enabled: true,
    credentials: { bot_token: R11_BOT_TOKEN },
    config: { remote_user_id: "888", bot_id: "987654321" },
    adapter_state: { chat_id: "888" },
    another_me_actor_id: "act_r11_am",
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
    author_actor_id: "act_r11_am",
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
      decision_owner: { id: "act_r11_h", kind: "human", display_name: "Bob" },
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
    author_actor_id: "act_r11_am",
    author_kind: "agent",
    message_kind: "conversation",
    raw_message: text,
  };
}

function makeCallbackUpdate(
  cbqId: string,
  updateId: number,
  data: string,
  messageId: number,
): TelegramUpdate {
  return {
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
  };
}

/** Dual-field CAS server simulator mirroring TeamHub SQL UpdateIMChannelRuntimeState. */
class Round11CasServer {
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

describe("Telegram + Channels Round-11 out-of-order race closures", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("defers C2 Q1 (9601) callback during delayed cold-start listOutbound without marking stale, removing inline keyboard, or advancing offset, then consumes it on the same offset once replay hydrates (P1)", async () => {
    const c1Card = makeMultiStepQuestionCard(
      "dec_r11_c1",
      "C1 Q1 choose region?",
      "C1 Q2 confirm region?",
      { roomId: "room_r2", roomSeq: 1 },
    );
    const c2Event = makeQuestionOutboundEvent(
      "dec_r11_c2",
      2,
      "C2 Q1 choose deploy target?",
      "C2 Q2 confirm deploy target?",
    );
    const c1Tag = telegramCardDecisionTag(c1Card.decisionId);
    const c2Tag = telegramCardDecisionTag("dec_r11_c2");
    const c2Q1Card = makeMultiStepQuestionCard(
      "dec_r11_c2",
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
      decisionId: "dec_r11_c2",
      version: 1,
      stepIndex: 1,
      questionIndex: 1,
      sourceExternalId: "cbq:987654321:cb_r11_c2_q1",
      sentChunks: 0,
      cardSent: true,
      roomId: "room_r2",
      roomSeq: 2,
      sentMessageId: 9602,
      sentAtMs: 1735008010000,
      sendPatch: {
        active_card_ref: {
          tag: c2Tag,
          decisionId: "dec_r11_c2",
          kind: "question",
          version: 1,
          stepIndex: 1,
          messageId: 9602,
          selectedCheckboxes: [],
        },
      },
    };

    const server = new Round11CasServer({
      roomId: "room_r2",
      roomSeq: 1,
      roomEpoch: 1,
      pendingCard: structuredClone(c1Card) as unknown as Record<
        string,
        unknown
      >,
      adapterState: {
        chat_id: "888",
        update_offset: 10101,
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
              decisionId: "dec_r11_c2",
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

    let releaseOutbound!: () => void;
    const outboundGate = new Promise<void>((resolve) => {
      releaseOutbound = resolve;
    });
    let outboundStarted!: () => void;
    const outboundStartedGate = new Promise<void>((resolve) => {
      outboundStarted = resolve;
    });

    let releaseSecondPoll!: () => void;
    const secondPollGate = new Promise<void>((resolve) => {
      releaseSecondPoll = resolve;
    });
    let secondPollArrived!: () => void;
    const secondPollArrivedGate = new Promise<void>((resolve) => {
      secondPollArrived = resolve;
    });

    const getUpdatesOffsets: Array<number | undefined> = [];
    const callbackAnswers: Array<{ id?: string; text?: string }> = [];
    const editedKeyboards: Array<{ messageId: number; empty: boolean }> = [];
    const sentTexts: string[] = [];
    const submittedDecisions: Array<{
      decisionId: string;
      answers?: Record<string, unknown>;
    }> = [];
    let pollCount = 0;

    const supervisor = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR11Binding({
            id: "imc_r11_p1_coldstart",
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
          outboundStarted();
          await outboundGate;
          return {
            room_id: "room_r2",
            another_me_actor_id: "act_r11_am",
            human_actor_id: "act_r11_h",
            latest_room_seq: 2,
            has_more: false,
            items: afterSeq < 2 ? [c2Event] : [],
          };
        },
      },
      logger: makeR11Logger(),
      fetchImpl: vi.fn(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        if (method === "getUpdates") {
          pollCount += 1;
          const reqOffset =
            typeof body.offset === "number" ? body.offset : undefined;
          getUpdatesOffsets.push(reqOffset);

          if (pollCount === 1) {
            // Cold-start listOutbound is still delayed: user clicks C2 Q1 (9601).
            return okJson({
              ok: true,
              result: [
                makeCallbackUpdate(
                  "cb_r11_c2_q1",
                  10101,
                  validC2Q1CallbackData!,
                  9601,
                ),
              ],
            });
          }
          if (pollCount === 2) {
            secondPollArrived();
            await secondPollGate;
            // Telegram redelivers update 10101 because offset was NOT advanced.
            return okJson({
              ok: true,
              result: [
                makeCallbackUpdate(
                  "cb_r11_c2_q1",
                  10101,
                  validC2Q1CallbackData!,
                  9601,
                ),
              ],
            });
          }
          if (pollCount === 3) {
            // Next update after C2 Q1 is consumed: user clicks C2 Q2 (9602).
            return okJson({
              ok: true,
              result: [
                makeCallbackUpdate(
                  "cb_r11_c2_q2",
                  10102,
                  validC2Q2CallbackData!,
                  9602,
                ),
              ],
            });
          }
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        if (method === "answerCallbackQuery") {
          callbackAnswers.push({
            ...(typeof body.callback_query_id === "string"
              ? { id: body.callback_query_id }
              : {}),
            ...(typeof body.text === "string" ? { text: body.text } : {}),
          });
          return okJson({ ok: true, result: true });
        }
        if (method === "editMessageReplyMarkup") {
          const markup = body.reply_markup as
            | { inline_keyboard?: unknown[] }
            | undefined;
          editedKeyboards.push({
            messageId: Number(body.message_id),
            empty:
              Array.isArray(markup?.inline_keyboard) &&
              markup.inline_keyboard.length === 0,
          });
          return okJson({ ok: true, result: true });
        }
        if (method === "sendMessage") {
          sentTexts.push(typeof body.text === "string" ? body.text : "");
          return okJson({
            ok: true,
            result: { message_id: 9700 + sentTexts.length, date: 1735008020 },
          });
        }
        return okJson({ ok: true, result: true });
      }),
    });

    // 1. Start supervisor while listOutbound is delayed; poll #1 receives C2 Q1 (9601).
    await supervisor.reconcile();
    await outboundStartedGate;
    await secondPollArrivedGate;

    // 2. While listOutbound is STILL blocked:
    //    - Poll #2 MUST request the exact same offset (10101), NOT 10102!
    //    - Keyboard on message 9601 MUST NOT be edited/cleared!
    //    - Callback MUST NOT be answered as stale ("This prompt is no longer active.")!
    //    - Persisted update_offset MUST remain 10101 and NO fake error status reported!
    expect(getUpdatesOffsets).toEqual([10101, 10101]);
    expect(editedKeyboards).toEqual([]);
    expect(callbackAnswers).toEqual([]);
    expect(server.adapterState.update_offset).toBe(10101);
    expect(
      server.accepted.some(
        (r) =>
          r.runtime_status === "error" ||
          r.runtime_error_code === "TELEGRAM_NETWORK_ERROR",
      ),
    ).toBe(false);

    // 3. Release listOutbound so C2 replay hydrates C2 Q1 (9601) without resending C2 Q1.
    releaseOutbound();
    await vi.waitFor(() => {
      expect(server.roomSeq).toBe(2);
      expect(server.pendingCard).toMatchObject({
        decisionId: "dec_r11_c2",
        currentIndex: 0,
      });
    });
    expect(sentTexts).toEqual([]);
    expect(editedKeyboards).toEqual([]);

    // 4. Release poll #2 (same offset 10101): C2 Q1 (9601) is now consumed cleanly,
    //    reuses preserved Q2 WAL (9602) without resending Q2, advances offset to 10102,
    //    and poll #3 consumes C2 Q2 (9602) to submit the decision!
    releaseSecondPoll();
    await vi.waitFor(() => {
      expect(submittedDecisions).toHaveLength(1);
      expect(server.pendingCard).toBeUndefined();
    });

    expect(getUpdatesOffsets.slice(0, 3)).toEqual([10101, 10101, 10102]);
    expect(submittedDecisions).toEqual([
      { decisionId: "dec_r11_c2", answers: { q1: "a", q2: "yes" } },
    ]);
    expect(sentTexts).toEqual([]);
    expect(
      callbackAnswers.some(
        (a) => a.text === "This prompt is no longer active.",
      ),
    ).toBe(false);
    expect(editedKeyboards).toEqual([
      { messageId: 9601, empty: true },
      { messageId: 9602, empty: true },
    ]);
    expect(server.adapterState.pending_question_delivery).toBeUndefined();
    expect(server.rejected).toEqual([]);

    await supervisor.stop();
  });

  it("defers active_card_ref / pending_card_transition callbacks during cold start, terminates cleanly when replayed card is closed, and still rejects provably superseded C1 callbacks (P1 variants + unit)", async () => {
    const c1Card = makeMultiStepQuestionCard(
      "dec_r11_v_c1",
      "C1 Q1?",
      "C1 Q2?",
      { roomId: "room_r2", roomSeq: 1 },
    );
    const c2Event = makeQuestionOutboundEvent(
      "dec_r11_v_c2",
      2,
      "C2 Q1?",
      "C2 Q2?",
    );
    const c1Tag = telegramCardDecisionTag(c1Card.decisionId);
    const c2Tag = telegramCardDecisionTag("dec_r11_v_c2");

    // Variant A: pending_card is undefined on cold start; ONLY active_card_ref (9601)
    // and pending_question_delivery WAL (9602) exist (no outbound_progress).
    const serverA = new Round11CasServer({
      roomId: "room_r2",
      roomSeq: 1,
      roomEpoch: 1,
      adapterState: {
        chat_id: "888",
        update_offset: 10201,
        active_card_ref: {
          tag: c2Tag,
          decisionId: "dec_r11_v_c2",
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: 9601,
          selectedCheckboxes: [],
        },
        pending_question_delivery: {
          phase: "sent_question",
          decisionId: "dec_r11_v_c2",
          version: 1,
          stepIndex: 1,
          questionIndex: 1,
          sourceExternalId: "cbq:987654321:cb_r11_a_q1",
          sentChunks: 0,
          cardSent: true,
          roomId: "room_r2",
          roomSeq: 2,
          sentMessageId: 9602,
          sendPatch: {
            active_card_ref: {
              tag: c2Tag,
              decisionId: "dec_r11_v_c2",
              kind: "question",
              version: 1,
              stepIndex: 1,
              messageId: 9602,
              selectedCheckboxes: [],
            },
          },
        },
      },
    });

    let releaseOutboundA!: () => void;
    const outboundGateA = new Promise<void>((resolve) => {
      releaseOutboundA = resolve;
    });
    let releasePoll2A!: () => void;
    const poll2GateA = new Promise<void>((resolve) => {
      releasePoll2A = resolve;
    });
    let poll2ArrivedA!: () => void;
    const poll2ArrivedGateA = new Promise<void>((resolve) => {
      poll2ArrivedA = resolve;
    });

    let pollCountA = 0;
    const offsetsA: Array<number | undefined> = [];
    const editsA: number[] = [];
    const answersA: Array<{ text?: string }> = [];

    const supA = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR11Binding({
            id: "imc_r11_p1_active_ref",
            another_me_room_id: "room_r2",
            outbound_room_id: serverA.roomId,
            outbound_room_seq: serverA.roomSeq,
            outbound_room_epoch: serverA.roomEpoch,
            adapter_state: structuredClone(serverA.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => serverA.apply(report),
        checkDecisionOpen: async () => "open",
        decideCard: async () => "ok",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async (_id, afterSeq) => {
          await outboundGateA;
          return {
            room_id: "room_r2",
            another_me_actor_id: "act_r11_am",
            human_actor_id: "act_r11_h",
            latest_room_seq: 2,
            has_more: false,
            items: afterSeq < 2 ? [c2Event] : [],
          };
        },
      },
      logger: makeR11Logger(),
      fetchImpl: vi.fn(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<
          string,
          unknown
        >;
        if (method === "getUpdates") {
          pollCountA += 1;
          offsetsA.push(
            typeof body.offset === "number" ? body.offset : undefined,
          );
          if (pollCountA === 1) {
            return okJson({
              ok: true,
              result: [
                makeCallbackUpdate("cb_a_q1", 10201, `qr:${c2Tag}:1:0:0`, 9601),
              ],
            });
          }
          if (pollCountA === 2) {
            poll2ArrivedA();
            await poll2GateA;
            return okJson({
              ok: true,
              result: [
                makeCallbackUpdate("cb_a_q1", 10201, `qr:${c2Tag}:1:0:0`, 9601),
              ],
            });
          }
          return await new Promise<Response>((_res, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
          });
        }
        if (method === "editMessageReplyMarkup") {
          editsA.push(Number(body.message_id));
        }
        if (method === "answerCallbackQuery") {
          answersA.push(
            typeof body.text === "string" ? { text: body.text } : {},
          );
        }
        return okJson({ ok: true, result: true });
      }),
    });

    await supA.reconcile();
    await poll2ArrivedGateA;
    expect(offsetsA).toEqual([10201, 10201]);
    expect(editsA).toEqual([]);
    expect(answersA).toEqual([]);

    releaseOutboundA();
    await vi.waitFor(() => {
      expect(serverA.roomSeq).toBe(2);
      expect(serverA.pendingCard).toMatchObject({
        decisionId: "dec_r11_v_c2",
        currentIndex: 0,
      });
    });
    releasePoll2A();
    await vi.waitFor(() => {
      expect(serverA.pendingCard).toMatchObject({
        decisionId: "dec_r11_v_c2",
        currentIndex: 1,
      });
    });
    expect(serverA.adapterState.active_card_ref).toMatchObject({
      decisionId: "dec_r11_v_c2",
      stepIndex: 1,
      messageId: 9602,
    });
    await supA.stop();

    // Variant B: Layer 2 direct onCardAction during cold-start pending_card_transition
    // returns "deferred" before listOutbound settles, then returns "stale" once
    // listOutbound discovers the card is closed (proving zero infinite deferral).
    let adapterCtxB: AdapterRunContext | undefined;
    let releaseOutboundB!: () => void;
    const outboundGateB = new Promise<void>((resolve) => {
      releaseOutboundB = resolve;
    });
    const serverB = new Round11CasServer({
      roomId: "room_r2",
      roomSeq: 1,
      roomEpoch: 1,
      adapterState: {
        chat_id: "888",
        pending_card_transition: {
          roomId: "room_r2",
          roomSeq: 2,
          decisionId: "dec_r11_v_c2",
          version: 1,
          cardKind: "question",
          stepIndex: 0,
        },
      },
    });
    const directAdapterB: ChannelAdapter = {
      provider: "telegram",
      capabilities: {
        maxTextChars: 4000,
        supportsTyping: false,
        commitWatermarkAfterDelivery: true,
      },
      start: (ctx) => {
        adapterCtxB = ctx;
        return new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      },
      sendText: async () => ({ ok: true }),
    };

    const supB = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR11Binding({
            id: "imc_r11_p1_closed_term",
            another_me_room_id: "room_r2",
            outbound_room_id: serverB.roomId,
            outbound_room_seq: serverB.roomSeq,
            outbound_room_epoch: serverB.roomEpoch,
            adapter_state: structuredClone(serverB.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => serverB.apply(report),
        checkDecisionOpen: async () => "closed",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async (_id, afterSeq) => {
          await outboundGateB;
          return {
            room_id: "room_r2",
            another_me_actor_id: "act_r11_am",
            human_actor_id: "act_r11_h",
            latest_room_seq: 2,
            has_more: false,
            items: afterSeq < 2 ? [c2Event] : [],
          };
        },
      },
      logger: makeR11Logger(),
      createAdapter: () => directAdapterB,
    });

    await supB.reconcile();
    const beforeReplay: CardActionOutcome = await adapterCtxB!.onCardAction!({
      externalId: "cbq:987654321:cb_b_before",
      senderExternalId: "888",
      decisionId: "dec_r11_v_c2",
      expectedVersion: 1,
      stepIndex: 0,
      answerText: "1",
    });
    expect(beforeReplay).toBe("deferred");

    releaseOutboundB();
    await vi.waitFor(() => {
      expect(serverB.roomSeq).toBe(2);
    });
    const afterClosed: CardActionOutcome = await adapterCtxB!.onCardAction!({
      externalId: "cbq:987654321:cb_b_after",
      senderExternalId: "888",
      decisionId: "dec_r11_v_c2",
      expectedVersion: 1,
      stepIndex: 0,
      answerText: "1",
    });
    expect(afterClosed).toBe("stale");
    await supB.stop();

    // Variant C (unit): superseded C1 MUST NOT be deferred while C2 Q1 IS deferred.
    const runnerSnapshot = {
      bindingId: "imc_u_r11",
      adapter: directAdapterB,
      roomId: "room_r2",
      persistedOutboundRoomId: "room_r2",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "act_r11_am",
      humanActorId: "act_r11_h",
      outboundSeq: 1,
      pendingCard: c1Card,
      outboundProgress: {
        roomId: "room_r2",
        roomSeq: 2,
        sentChunks: 0,
        cardSent: true,
        cardPersisted: false,
        cardStatePatch: {
          active_card_ref: {
            tag: c2Tag,
            decisionId: "dec_r11_v_c2",
            kind: "question",
            version: 1,
            stepIndex: 0,
            messageId: 9601,
          },
        },
        sentHtmlAttachments: 0,
        sentDocuments: 0,
      },
      initialOutboundSynced: false,
    };
    expect(
      shouldDeferRunnerCardCallback(runnerSnapshot, {
        tag: c1Tag,
        kind: "question",
        version: 1,
        stepIndex: 0,
        messageId: 9501,
      }),
    ).toBe(false);
    expect(
      shouldDeferRunnerCardCallback(runnerSnapshot, {
        tag: c2Tag,
        kind: "question",
        version: 1,
        stepIndex: 0,
        messageId: 9601,
      }),
    ).toBe(true);
  });

  it("blocks epoch-less stale R1 snapshots while R2/1 room-switch CAS 204 is delayed and monotonically records R2/1 so pause/resume and subsequent switches never retry R1/0 or trigger 409 (P2)", async () => {
    const server = new Round11CasServer({
      roomId: "room_r1",
      roomSeq: 5,
      roomEpoch: 0,
      adapterState: { chat_id: "888" },
    });
    let activeRoom = "room_r1";
    let snapshotMode:
      | "initial_epochless_r1"
      | "epochless_r2_switch"
      | "stale_epochless_r1"
      | "stale_epochless_r1_prepairing"
      | "stale_epoch0_r1"
      | "authoritative" = "initial_epochless_r1";

    const casCommitted = deferred();
    const cas204 = deferred();
    let holdNextR2Switch = true;

    const sentTexts: string[] = [];
    let adapterCreateCount = 0;
    let adapterAbortCount = 0;

    const makeCountingAdapter = (): ChannelAdapter => {
      adapterCreateCount += 1;
      return makeStubAdapter({
        onAbort: () => {
          adapterAbortCount += 1;
        },
        onSendText: (text) => {
          sentTexts.push(text);
        },
      });
    };

    const supervisor = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => {
          if (snapshotMode === "initial_epochless_r1") {
            return [
              makeEpochlessBinding({
                id: "imc_r11_p2_in_flight",
                another_me_room_id: "room_r1",
                outbound_room_id: "room_r1",
                outbound_room_seq: 5,
                adapter_state: structuredClone(server.adapterState),
              }),
            ];
          }
          if (snapshotMode === "epochless_r2_switch") {
            return [
              makeEpochlessBinding({
                id: "imc_r11_p2_in_flight",
                another_me_room_id: "room_r2",
                outbound_room_id: "room_r1",
                outbound_room_seq: 5,
                adapter_state: structuredClone(server.adapterState),
              }),
            ];
          }
          if (snapshotMode === "stale_epochless_r1") {
            return [
              makeEpochlessBinding({
                id: "imc_r11_p2_in_flight",
                another_me_room_id: "room_r1",
                outbound_room_id: "room_r1",
                outbound_room_seq: 5,
              }),
            ];
          }
          if (snapshotMode === "stale_epochless_r1_prepairing") {
            return [
              makeEpochlessBinding({
                id: "imc_r11_p2_in_flight",
                config: { bot_id: "987654321" },
                another_me_room_id: "room_r1",
                outbound_room_id: "room_r1",
                outbound_room_seq: 5,
              }),
            ];
          }
          if (snapshotMode === "stale_epoch0_r1") {
            return [
              makeR11Binding({
                id: "imc_r11_p2_in_flight",
                another_me_room_id: "room_r1",
                outbound_room_id: "room_r1",
                outbound_room_seq: 5,
                outbound_room_epoch: 0,
              }),
            ];
          }
          return [
            makeR11Binding({
              id: "imc_r11_p2_in_flight",
              another_me_room_id: activeRoom,
              outbound_room_id: server.roomId,
              outbound_room_seq: server.roomSeq,
              outbound_room_epoch: server.roomEpoch,
              adapter_state: structuredClone(server.adapterState),
            }),
          ];
        },
        reportStatus: async (_id, report) => {
          const isR2SwitchCas =
            holdNextR2Switch &&
            report.outbound_room_id === "room_r2" &&
            report.expected_outbound_room_id === "room_r1";
          const ok = server.apply(report);
          if (isR2SwitchCas) {
            holdNextR2Switch = false;
            casCommitted.resolve();
            await cas204.promise;
          }
          return ok;
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: activeRoom },
        }),
        listOutbound: async (_id, afterSeq) => {
          const items =
            activeRoom === "room_r2"
              ? [makePlainTextOutboundEvent(1, "m_r11_r2_1", "R2 msg 1")]
              : activeRoom === "room_r3"
                ? [makePlainTextOutboundEvent(1, "m_r11_r3_1", "R3 msg 1")]
                : [];
          return {
            room_id: activeRoom,
            another_me_actor_id: "act_r11_am",
            human_actor_id: "act_r11_h",
            latest_room_seq: activeRoom === "room_r1" ? 5 : 1,
            has_more: false,
            items: items.filter((ev) => ev.room_seq > afterSeq),
          };
        },
      },
      logger: makeR11Logger(),
      createAdapter: makeCountingAdapter,
    });

    // 1. Start runner from epoch-less R1 snapshot.
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(1);

    // 2. Initiate R1 -> R2 CAS; server commits (room_r2, epoch=1) while 204 is held.
    activeRoom = "room_r2";
    snapshotMode = "epochless_r2_switch";
    await supervisor.reconcile();
    await casCommitted.promise;
    expect(server.roomId).toBe("room_r2");
    expect(server.roomEpoch).toBe(1);

    // 3. Before 204 arrives, inject stale epoch-less R1 snapshots (same & pre-pairing).
    //    They MUST be ignored and MUST NOT revert runner.roomId back to R1!
    snapshotMode = "stale_epochless_r1";
    await supervisor.reconcile();
    snapshotMode = "stale_epochless_r1_prepairing";
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(1);
    expect(server.rejected).toEqual([]);

    // 4. Release 204 response -> runner records (room_r2, epoch=1) and delivers R2 msg 1.
    cas204.resolve();
    await vi.waitFor(() => {
      expect(server.roomSeq).toBe(1);
      expect(sentTexts).toEqual(["R2 msg 1"]);
    });
    expect(server.rejected).toEqual([]);

    // 5. Pause -> resume, then inject stale epoch-less R1 & epoch-0 R1 snapshots:
    //    global confirmed-epoch cache MUST block all of them!
    supervisor.setPaused(true);
    await vi.waitFor(() => {
      expect(adapterAbortCount).toBe(1);
      expect(supervisor.activeCount()).toBe(0);
    });
    supervisor.setPaused(false);
    snapshotMode = "stale_epochless_r1";
    await supervisor.reconcile();
    snapshotMode = "stale_epoch0_r1";
    await supervisor.reconcile();
    expect(adapterCreateCount).toBe(1);
    expect(supervisor.activeCount()).toBe(0);

    // 6. Authoritative snapshot restores runner and switches R2/1 -> R3/2 with ZERO 409s.
    snapshotMode = "authoritative";
    activeRoom = "room_r3";
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(adapterCreateCount).toBe(2);
      expect(server.roomId).toBe("room_r3");
      expect(server.roomEpoch).toBe(2);
      expect(sentTexts).toEqual(["R2 msg 1", "R3 msg 1"]);
    });
    expect(server.rejected).toEqual([]);

    await supervisor.stop();
  });

  it("unconditionally and monotonically records committed (R2, 1) on delayed 204 even when runner.roomId diverged to R3 or paused in flight, preventing R1/0 retries and 409s (P2 defense-in-depth)", async () => {
    // Part A: runner.roomId legitimately diverges to R3 via an authoritative snapshot
    // BEFORE R2/1's 204 returns -> 204 handler MUST still record (R2, 1) BEFORE returning
    // false so the queued R3 drain switches R2/1 -> R3/2 with ZERO 409s!
    const serverA = new Round11CasServer({
      roomId: "room_r1",
      roomSeq: 3,
      roomEpoch: 0,
      adapterState: { chat_id: "888" },
    });
    let activeRoomA = "room_r1";
    let modeA: "epochless_r1" | "epochless_r2" | "auth_r3_from_r1_e0" =
      "epochless_r1";
    const r2CasCommittedA = deferred();
    const r2Cas204A = deferred();
    let holdR2OnceA = true;
    const sentA: string[] = [];

    const supA = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => {
          if (modeA === "epochless_r1" || modeA === "epochless_r2") {
            return [
              makeEpochlessBinding({
                id: "imc_r11_p2_diverge",
                another_me_room_id:
                  modeA === "epochless_r2" ? "room_r2" : "room_r1",
                outbound_room_id: "room_r1",
                outbound_room_seq: 3,
              }),
            ];
          }
          return [
            makeR11Binding({
              id: "imc_r11_p2_diverge",
              another_me_room_id: "room_r3",
              outbound_room_id: "room_r1",
              outbound_room_seq: 3,
              outbound_room_epoch: 0,
            }),
          ];
        },
        reportStatus: async (_id, report) => {
          const isR2Cas =
            holdR2OnceA &&
            report.outbound_room_id === "room_r2" &&
            report.expected_outbound_room_id === "room_r1";
          const ok = serverA.apply(report);
          if (isR2Cas) {
            holdR2OnceA = false;
            r2CasCommittedA.resolve();
            await r2Cas204A.promise;
          }
          return ok;
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: activeRoomA },
        }),
        listOutbound: async (_id, afterSeq) => {
          const items =
            activeRoomA === "room_r2"
              ? [makePlainTextOutboundEvent(1, "m_div_r2_1", "R2 msg")]
              : activeRoomA === "room_r3"
                ? [
                    makePlainTextOutboundEvent(
                      1,
                      "m_div_r3_1",
                      "R3 msg after R2/1",
                    ),
                  ]
                : [];
          return {
            room_id: activeRoomA,
            another_me_actor_id: "act_r11_am",
            human_actor_id: "act_r11_h",
            latest_room_seq: activeRoomA === "room_r1" ? 3 : 1,
            has_more: false,
            items: items.filter((ev) => ev.room_seq > afterSeq),
          };
        },
      },
      logger: makeR11Logger(),
      createAdapter: () =>
        makeStubAdapter({
          onSendText: (text) => {
            sentA.push(text);
          },
        }),
    });

    await supA.reconcile();
    activeRoomA = "room_r2";
    modeA = "epochless_r2";
    await supA.reconcile();
    await r2CasCommittedA.promise;
    expect(serverA.roomId).toBe("room_r2");
    expect(serverA.roomEpoch).toBe(1);

    // Move runner.roomId away from room_r2 to room_r3 BEFORE R2/1's 204 returns!
    activeRoomA = "room_r3";
    modeA = "auth_r3_from_r1_e0";
    await supA.reconcile();

    // Release R2/1's 204 -> runner MUST record (room_r2, 1) despite runner.roomId === "room_r3",
    // then immediately switch room_r2/1 -> room_r3/2 with ZERO 409 rejections!
    r2Cas204A.resolve();
    await vi.waitFor(() => {
      expect(serverA.roomId).toBe("room_r3");
      expect(serverA.roomEpoch).toBe(2);
      expect(sentA).toEqual(["R3 msg after R2/1"]);
    });
    expect(serverA.rejected).toEqual([]);
    const r3SwitchReport = serverA.accepted.find(
      (r) => r.outbound_room_id === "room_r3",
    );
    expect(r3SwitchReport?.expected_outbound_room_id).toBe("room_r2");
    expect(r3SwitchReport?.expected_outbound_room_epoch).toBe(1);
    await supA.stop();

    // Part B: supervisor pauses while R2/1 204 is in flight -> 204 resolves after pause ->
    // global confirmed-epoch cache MUST still record (R2, 1) and block stale R1 on resume!
    const serverB = new Round11CasServer({
      roomId: "room_r1",
      roomSeq: 3,
      roomEpoch: 0,
      adapterState: { chat_id: "888" },
    });
    let modeB: "epochless_r1" | "epochless_r2" | "stale_r1" = "epochless_r1";
    const r2CommittedB = deferred();
    const cas204B = deferred();
    let holdR2OnceB = true;
    let createCountB = 0;

    const supB = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeEpochlessBinding({
            id: "imc_r11_p2_pause",
            another_me_room_id:
              modeB === "epochless_r2" ? "room_r2" : "room_r1",
            outbound_room_id: "room_r1",
            outbound_room_seq: 3,
          }),
        ],
        reportStatus: async (_id, report) => {
          const isR2 =
            holdR2OnceB &&
            report.outbound_room_id === "room_r2" &&
            report.expected_outbound_room_id === "room_r1";
          const ok = serverB.apply(report);
          if (isR2) {
            holdR2OnceB = false;
            r2CommittedB.resolve();
            await cas204B.promise;
          }
          return ok;
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async () => ({
          room_id: modeB === "epochless_r2" ? "room_r2" : "room_r1",
          another_me_actor_id: "act_r11_am",
          human_actor_id: "act_r11_h",
          latest_room_seq: 3,
          has_more: false,
          items: [],
        }),
      },
      logger: makeR11Logger(),
      createAdapter: () => {
        createCountB += 1;
        return makeStubAdapter();
      },
    });

    await supB.reconcile();
    modeB = "epochless_r2";
    await supB.reconcile();
    await r2CommittedB.promise;

    // Pause while 204 is still in flight, then release 204 and resume with stale R1.
    supB.setPaused(true);
    cas204B.resolve();
    await vi.waitFor(() => {
      expect(supB.activeCount()).toBe(0);
    });
    modeB = "stale_r1";
    supB.setPaused(false);
    await supB.reconcile();
    expect(createCountB).toBe(1);
    expect(supB.activeCount()).toBe(0);
    expect(serverB.rejected).toEqual([]);
    await supB.stop();

    // Part C (unit): recordCommittedRoomSwitchOnRunner is strictly monotonic.
    const confirmedStore = new Map<string, ConfirmedBindingEpoch>([
      [
        "imc_u_mono",
        { epoch: 2, persistedRoomId: "room_r3", strictEpochRequired: true },
      ],
    ]);
    const monoRunner = {
      bindingId: "imc_u_mono",
      adapter: {
        provider: "telegram" as const,
        capabilities: { maxTextChars: 4000, supportsTyping: false },
        start: async () => undefined,
        sendText: async () => ({ ok: true as const }),
      },
      roomId: "room_r3",
      persistedOutboundRoomId: "room_r3",
      outboundRoomEpoch: 2,
      outboundRoomEpochConfirmed: true,
      strictEpochRequired: true,
      anotherMeActorId: "act_r11_am",
      humanActorId: "act_r11_h",
      outboundSeq: 1,
      pendingCard: undefined,
    };
    const regressed = recordCommittedRoomSwitchOnRunner(
      monoRunner,
      confirmedStore,
      {
        targetRoomId: "room_r2",
        previousPersistedRoom: "room_r1",
        committedEpoch: 1,
        isRevoked: false,
        maxEntries: 100,
      },
    );
    expect(regressed).toBe(false);
    expect(monoRunner.persistedOutboundRoomId).toBe("room_r3");
    expect(monoRunner.outboundRoomEpoch).toBe(2);
    expect(confirmedStore.get("imc_u_mono")).toEqual({
      epoch: 2,
      persistedRoomId: "room_r3",
      strictEpochRequired: true,
    });
  });
});
