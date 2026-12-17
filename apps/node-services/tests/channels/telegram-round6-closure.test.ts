import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import { handlePendingCardReply } from "../../src/channels/pending-card-reply.js";
import {
  buildTelegramCardReplyMarkup,
  telegramCardDecisionTag,
  type TelegramUpdate,
} from "../../src/channels/providers/telegram/index.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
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
    id: "imc_tg_r6",
    tenant_id: "ten_1",
    account_id: "acc_1",
    human_actor_id: "act_h",
    provider: "telegram",
    enabled: true,
    credentials: { bot_token: TEST_BOT_TOKEN },
    config: { remote_user_id: "777", bot_id: "123456789" },
    adapter_state: { chat_id: "777" },
    another_me_actor_id: "act_am",
    another_me_room_id: "room_r1",
    outbound_room_id: "room_r1",
    outbound_room_seq: 1,
    outbound_room_epoch: 0,
    runtime_status: "connected",
    ...overrides,
  };
}

function makeTwoStepQuestionEvent(
  decisionId: string,
  roomSeq = 1,
): InternalIMChannelOutboundPage["items"][number] {
  return {
    room_seq: roomSeq,
    event_type: "message_created",
    message_id: `m_${decisionId}`,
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
}

/**
 * In-memory TeamHub simulator mirroring PostgreSQL UpdateIMChannelRuntimeState
 * strict cross-room CAS (expected_outbound_room_id + outbound_room_epoch) and
 * monotonic card/ref CAS.
 */
class StrictCrossRoomCasState {
  outboundRoomId: string | undefined;
  outboundSeq: number;
  outboundRoomEpoch: number;
  pendingCard: Record<string, unknown> | undefined;
  adapterState: Record<string, unknown>;
  readonly appliedReports: InternalIMChannelStatusReport[] = [];
  readonly rejectedReports: InternalIMChannelStatusReport[] = [];

  constructor(initial: {
    outboundRoomId?: string;
    outboundSeq: number;
    outboundRoomEpoch?: number;
    pendingCard?: Record<string, unknown>;
    adapterState: Record<string, unknown>;
  }) {
    this.outboundRoomId = initial.outboundRoomId;
    this.outboundSeq = initial.outboundSeq;
    this.outboundRoomEpoch = initial.outboundRoomEpoch ?? 0;
    this.pendingCard = initial.pendingCard
      ? structuredClone(initial.pendingCard)
      : undefined;
    this.adapterState = structuredClone(initial.adapterState);
  }

  applyStatus(report: InternalIMChannelStatusReport): boolean {
    const currentRoom = this.outboundRoomId ?? "";
    if (
      report.expected_outbound_room_id !== undefined &&
      report.expected_outbound_room_id !== currentRoom
    ) {
      this.rejectedReports.push(structuredClone(report));
      return false;
    }
    if (
      report.expected_outbound_room_epoch !== undefined &&
      report.expected_outbound_room_epoch !== this.outboundRoomEpoch
    ) {
      this.rejectedReports.push(structuredClone(report));
      return false;
    }
    const roomTransitioned =
      report.outbound_room_id !== undefined &&
      report.outbound_room_id !== currentRoom;
    if (
      roomTransitioned &&
      (report.expected_outbound_room_id !== currentRoom ||
        report.expected_outbound_room_epoch !== this.outboundRoomEpoch)
    ) {
      this.rejectedReports.push(structuredClone(report));
      return false;
    }
    const roomSwitched = currentRoom !== "" && roomTransitioned;

    const incomingCard = report.pending_card;
    const incomingPatch = report.adapter_state_patch;
    const incomingRef =
      incomingPatch &&
      typeof incomingPatch.active_card_ref === "object" &&
      incomingPatch.active_card_ref !== null
        ? (incomingPatch.active_card_ref as Record<string, unknown>)
        : undefined;
    const existingCard = this.pendingCard;
    const existingRef =
      typeof this.adapterState.active_card_ref === "object" &&
      this.adapterState.active_card_ref !== null
        ? (this.adapterState.active_card_ref as Record<string, unknown>)
        : undefined;

    if (!roomSwitched && !report.clear_pending_card) {
      if (
        incomingCard &&
        existingCard &&
        incomingCard.decisionId === existingCard.decisionId
      ) {
        const inVer = Number(incomingCard.version ?? 0);
        const exVer = Number(existingCard.version ?? 0);
        const inIdx = Number(incomingCard.currentIndex ?? 0);
        const exIdx = Number(existingCard.currentIndex ?? 0);
        if (
          inVer < exVer ||
          (inVer === exVer &&
            existingCard.kind === "question" &&
            incomingCard.kind === "question" &&
            inIdx < exIdx)
        ) {
          this.rejectedReports.push(structuredClone(report));
          return false;
        }
      }
      if (incomingRef) {
        if (
          existingCard &&
          incomingRef.decisionId === existingCard.decisionId &&
          existingCard.kind === "question" &&
          typeof incomingRef.stepIndex === "number" &&
          incomingRef.stepIndex < Number(existingCard.currentIndex ?? 0)
        ) {
          this.rejectedReports.push(structuredClone(report));
          return false;
        }
        if (
          existingRef &&
          incomingRef.decisionId === existingRef.decisionId &&
          typeof incomingRef.stepIndex === "number" &&
          typeof existingRef.stepIndex === "number" &&
          incomingRef.stepIndex < existingRef.stepIndex
        ) {
          this.rejectedReports.push(structuredClone(report));
          return false;
        }
      }
    }

    if (roomSwitched) {
      delete this.adapterState.active_card_ref;
      for (const walKey of [
        "outbound_progress",
        "pending_card_transition",
        "pending_question_delivery",
      ] as const) {
        const raw = this.adapterState[walKey] as
          | Record<string, unknown>
          | undefined;
        if (!raw || raw.roomId !== report.outbound_room_id) {
          delete this.adapterState[walKey];
        }
      }
    }
    if (incomingPatch) {
      const patchToApply = structuredClone(incomingPatch);
      if (
        !roomSwitched &&
        report.clear_pending_card &&
        report.clear_pending_card_decision_id &&
        existingCard &&
        existingCard.decisionId !== report.clear_pending_card_decision_id &&
        patchToApply.active_card_ref === null
      ) {
        delete patchToApply.active_card_ref;
      }
      this.adapterState = { ...this.adapterState, ...patchToApply };
    }
    if (report.outbound_room_id !== undefined) {
      this.outboundRoomId = report.outbound_room_id;
    }
    if (roomTransitioned) {
      this.outboundRoomEpoch += 1;
    }
    if (roomSwitched) {
      this.outboundSeq = report.outbound_room_seq ?? 0;
      this.pendingCard = report.clear_pending_card
        ? undefined
        : incomingCard
          ? structuredClone(incomingCard)
          : undefined;
    } else {
      if (report.clear_pending_card) {
        const targetDec = report.clear_pending_card_decision_id;
        if (!targetDec || this.pendingCard?.decisionId === targetDec) {
          this.pendingCard = undefined;
        }
      } else if (incomingCard) {
        this.pendingCard = structuredClone(incomingCard);
      }
      if (
        report.outbound_room_seq !== undefined &&
        report.outbound_room_seq > this.outboundSeq
      ) {
        this.outboundSeq = report.outbound_room_seq;
      }
    }
    this.appliedReports.push(structuredClone(report));
    return true;
  }
}

describe("Telegram + Channels Round-6 final closure regressions (P0, P1-3)", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("unconditionally clears old active card A, active_card_ref, and adapter cache when replayed pending_card_transition(B) is already closed on server, preventing queued '1' from mis-approving A (P0)", async () => {
    const oldCardA = {
      kind: "approval" as const,
      decisionId: "dec_r6_old_a",
      version: 1,
      title: "Drop production database?",
      decisionKind: "runtime_permission",
      promptedAtMs: 1735002000 * 1000,
    };
    const oldTagA = telegramCardDecisionTag(oldCardA.decisionId);
    const newCardBEvent: InternalIMChannelOutboundPage["items"][number] = {
      room_seq: 2,
      event_type: "message_created",
      message_id: "m_r6_card_b",
      author_actor_id: "act_am",
      author_kind: "agent",
      message_kind: "conversation",
      card: {
        card_type: "personal_notice",
        intent: "decision_requested",
        decision_id: "dec_r6_new_b",
        version: 1,
        kind: "runtime_permission",
        title: "Run lint check?",
        status: "pending",
        decision_owner: {
          id: "act_h",
          kind: "human",
          display_name: "Alice",
        },
      },
    };

    const db = new StrictCrossRoomCasState({
      outboundRoomId: "room_r1",
      outboundSeq: 1,
      outboundRoomEpoch: 0,
      pendingCard: oldCardA,
      adapterState: {
        chat_id: "777",
        active_card_ref: {
          tag: oldTagA,
          decisionId: oldCardA.decisionId,
          kind: "approval",
          version: 1,
          messageId: 601,
          selectedCheckboxes: [],
        },
      },
    });

    // Process 1: WAL persists pending_card_transition(B), sends Card B to Telegram,
    // post-send DB commit fails, Process 1 crashes while Card A remains in DB.
    let postWriteFailures = 0;
    let proc1Done!: () => void;
    const proc1DoneGate = new Promise<void>((r) => {
      proc1Done = r;
    });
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
        return jsonResponse({
          ok: true,
          result: { message_id: 602, date: 1735002010 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup1 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r6_p0",
            outbound_room_id: db.outboundRoomId,
            outbound_room_seq: db.outboundSeq,
            outbound_room_epoch: db.outboundRoomEpoch,
            pending_card: structuredClone(db.pendingCard),
            adapter_state: structuredClone(db.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
          if (report.touch_outbound) {
            postWriteFailures += 1;
            if (postWriteFailures >= 2) proc1Done();
            return false;
          }
          return db.applyStatus(report);
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_r1",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 2,
          has_more: false,
          items: afterSeq < 2 ? [newCardBEvent] : [],
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchProc1,
    });

    await sup1.reconcile();
    await proc1DoneGate;
    await sup1.stop();

    expect(db.outboundSeq).toBe(1);
    expect(db.pendingCard?.decisionId).toBe(oldCardA.decisionId);
    expect(db.adapterState.pending_card_transition).toMatchObject({
      roomId: "room_r1",
      roomSeq: 2,
      decisionId: "dec_r6_new_b",
    });

    // Card B is now closed/resolved by another client on TeamHub, while Card A is STILL open!
    // Process 2 cold-starts while Telegram has BOTH a valid button click on Card A
    // (arriving BEFORE Card B clears!) AND a queued plain-text "1".
    let allowClosedClear = false;
    let firstClearFailed!: () => void;
    const firstClearFailedGate = new Promise<void>((r) => {
      firstClearFailed = r;
    });
    let releaseSecondPoll!: () => void;
    const secondPollGate = new Promise<void>((r) => {
      releaseSecondPoll = r;
    });
    const decisionsSubmitted: string[] = [];
    const chatInbounds: string[] = [];
    const callbackNotices: string[] = [];
    const clearedKeyboardMessageIds: number[] = [];
    let p2Poll = 0;

    const validApproveCardAData =
      buildTelegramCardReplyMarkup(oldCardA)?.inline_keyboard[0]?.[0]
        ?.callback_data;
    expect(validApproveCardAData).toBe(`ap:${oldTagA}:1:1`);

    const oldCardAButtonUpdate: TelegramUpdate = {
      update_id: 9601,
      callback_query: {
        id: "cb_old_a_1",
        from: { id: 777, is_bot: false, first_name: "Alice" },
        data: validApproveCardAData!,
        message: {
          message_id: 601,
          date: 1735002000,
          chat: { id: 777, type: "private" },
        },
      },
    };
    const queuedReplyUpdate: TelegramUpdate = {
      update_id: 9602,
      message: {
        message_id: 610,
        date: 1735002020,
        chat: { id: 777, type: "private" },
        from: { id: 777, is_bot: false, first_name: "Alice" },
        text: "1",
      },
    };

    const fetchProc2: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        p2Poll += 1;
        if (p2Poll === 1) {
          return jsonResponse({
            ok: true,
            result: [oldCardAButtonUpdate, queuedReplyUpdate],
          });
        }
        if (p2Poll === 2) {
          await secondPollGate;
          return jsonResponse({
            ok: true,
            result: [queuedReplyUpdate],
          });
        }
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "answerCallbackQuery") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text?: string;
        };
        callbackNotices.push(body.text ?? "");
        return jsonResponse({ ok: true, result: true });
      }
      if (method === "editMessageReplyMarkup") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          message_id?: number;
        };
        if (typeof body.message_id === "number") {
          clearedKeyboardMessageIds.push(body.message_id);
        }
        return jsonResponse({ ok: true, result: true });
      }
      if (method === "sendMessage") {
        return jsonResponse({
          ok: true,
          result: { message_id: 611, date: 1735002025 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup2 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r6_p0",
            outbound_room_id: db.outboundRoomId,
            outbound_room_seq: db.outboundSeq,
            outbound_room_epoch: db.outboundRoomEpoch,
            pending_card: structuredClone(db.pendingCard),
            adapter_state: structuredClone(db.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
          if (
            !allowClosedClear &&
            report.clear_pending_card &&
            report.outbound_room_seq === 2
          ) {
            // Verify clear is strictly scoped to proven superseded old Card A + active_card_ref=null
            // (never unconditional so concurrent newer Card C is protected under R13-P1-3).
            expect(report.clear_pending_card_decision_id).toBe(
              oldCardA.decisionId,
            );
            expect(report.adapter_state_patch?.active_card_ref).toBeNull();
            expect(
              report.adapter_state_patch?.pending_card_transition,
            ).toBeNull();
            firstClearFailed();
            return false;
          }
          return db.applyStatus(report);
        },
        checkDecisionOpen: async (_id, decId) =>
          decId === "dec_r6_new_b" ? "closed" : "open",
        decideCard: async (_id, decisionId) => {
          decisionsSubmitted.push(decisionId);
          return "ok";
        },
        ingestInbound: async (_id, req) => {
          chatInbounds.push(req.text ?? "");
          return {
            ok: true,
            value: {
              accepted: true,
              kind: "message",
              room_id: "room_r1",
              message_id: `in_${req.external_id}`,
            },
          };
        },
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_r1",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 2,
          has_more: false,
          items: afterSeq < 2 ? [newCardBEvent] : [],
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchProc2,
      reconcileRetryBaseMs: 5,
    });

    await sup2.reconcile();
    await firstClearFailedGate;

    // While DB clear failed, watermark must NOT advance, transition must remain armed,
    // valid button click on Card A MUST be intercepted with explicit stale notice (NEVER approving A),
    // and queued "1" must NOT approve A.
    await vi.waitFor(() => {
      expect(callbackNotices).toContain("This prompt is no longer active.");
      expect(clearedKeyboardMessageIds).toContain(601);
    });
    expect(db.outboundSeq).toBe(1);
    expect(db.adapterState.pending_card_transition).toBeTruthy();
    expect(decisionsSubmitted).toEqual([]);

    // Trigger retry -> DB clear succeeds atomically, then release poll 2 for queued "1".
    allowClosedClear = true;
    sup2.wakeRoom("room_r1");
    await vi.waitFor(() => {
      expect(db.outboundSeq).toBe(2);
    });
    releaseSecondPoll();
    await vi.waitFor(
      () => {
        expect(chatInbounds).toContain("1");
      },
      { timeout: 3_000 },
    );

    // Old Card A, active_card_ref, and pending_card_transition must all be cleared in DB,
    // and neither queued "1" nor stale button click on A may ever decide Card A!
    expect(db.pendingCard).toBeUndefined();
    expect(db.adapterState.active_card_ref).toBeNull();
    expect(db.adapterState.pending_card_transition).toBeNull();
    expect(decisionsSubmitted).toEqual([]);
    await sup2.stop();
  });

  it("confirms cross-room R1->R2 switch CAS before delivering R2 cards, advances R2 to Q2 with room sync, and rejects delayed R1 Q1 write-back with 409 without damaging R2 Q2 (P1-3a)", async () => {
    const db = new StrictCrossRoomCasState({
      outboundRoomId: "room_r1",
      outboundSeq: 1,
      outboundRoomEpoch: 0,
      pendingCard: {
        kind: "question",
        decisionId: "dec_r1_q1",
        version: 1,
        currentIndex: 0,
        title: "Old R1",
        questions: [],
        answers: {},
      },
      adapterState: {
        chat_id: "777",
        active_card_ref: {
          tag: telegramCardDecisionTag("dec_r1_q1"),
          decisionId: "dec_r1_q1",
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: 700,
          selectedCheckboxes: [],
        },
      },
    });

    let activeRoomId = "room_r1";
    const r2QuestionEvent = makeTwoStepQuestionEvent("dec_r2_wizard", 1);
    const sendLog: string[] = [];
    let sendMsgSeq = 800;
    let pollCount = 0;
    let r2Q1Sent!: () => void;
    const r2Q1SentGate = new Promise<void>((r) => {
      r2Q1Sent = r;
    });
    let releaseQ1Reply!: () => void;
    const q1ReplyGate = new Promise<void>((r) => {
      releaseQ1Reply = r;
    });

    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      if (method === "getUpdates") {
        pollCount += 1;
        if (pollCount === 1) {
          await q1ReplyGate;
          const q1AnswerUpdate: TelegramUpdate = {
            update_id: 9701,
            message: {
              message_id: 810,
              date: 1735003050,
              chat: { id: 777, type: "private" },
              from: { id: 777, is_bot: false, first_name: "Alice" },
              text: "1",
            },
          };
          return jsonResponse({ ok: true, result: [q1AnswerUpdate] });
        }
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendMessage") {
        sendMsgSeq += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text?: string;
        };
        sendLog.push(body.text ?? "");
        if ((body.text ?? "").includes("Target env?")) {
          // Verify DB ALREADY switched to room_r2 BEFORE R2 Q1 was physically sent!
          expect(db.outboundRoomId).toBe("room_r2");
          expect(db.outboundRoomEpoch).toBe(1);
          r2Q1Sent();
        }
        return jsonResponse({
          ok: true,
          result: { message_id: sendMsgSeq, date: 1735003000 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r6_p13a",
            another_me_room_id: activeRoomId,
            outbound_room_id: db.outboundRoomId,
            outbound_room_seq: db.outboundSeq,
            outbound_room_epoch: db.outboundRoomEpoch,
            pending_card: structuredClone(db.pendingCard),
            adapter_state: structuredClone(db.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => db.applyStatus(report),
        checkDecisionOpen: async () => "open",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: activeRoomId },
        }),
        listOutbound: async (_id, afterSeq) => {
          if (activeRoomId === "room_r1") {
            return {
              room_id: "room_r1",
              another_me_actor_id: "act_am",
              human_actor_id: "act_h",
              latest_room_seq: 1,
              has_more: false,
              items: [],
            };
          }
          return {
            room_id: "room_r2",
            another_me_actor_id: "act_am",
            human_actor_id: "act_h",
            latest_room_seq: 1,
            has_more: false,
            items: afterSeq < 1 ? [r2QuestionEvent] : [],
          };
        },
      },
      logger: silentLogger(),
      fetchImpl,
    });

    await sup.reconcile();

    // Switch Another Me room from room_r1 -> room_r2 and wake room_r2.
    activeRoomId = "room_r2";
    await sup.reconcile();
    await r2Q1SentGate;

    // Confirm the pre-send room switch report used explicit expected_outbound_room_id="room_r1".
    const switchReport = db.appliedReports.find(
      (r) =>
        r.expected_outbound_room_id === "room_r1" &&
        r.outbound_room_id === "room_r2",
    );
    expect(switchReport).toBeDefined();

    // Wait for R2 Q1 to finish persisting, then answer Q1 -> advances R2 to Q2!
    await vi.waitFor(() => {
      expect(db.pendingCard?.decisionId).toBe("dec_r2_wizard");
      expect(db.pendingCard?.currentIndex).toBe(0);
    });
    releaseQ1Reply();
    await vi.waitFor(() => {
      expect(db.pendingCard?.decisionId).toBe("dec_r2_wizard");
      expect(db.pendingCard?.currentIndex).toBe(1);
    });

    const r2Q2RefBefore = structuredClone(db.adapterState.active_card_ref);

    // Delayed R1 Q1 write-back arrives after R2 has committed Q2 -> MUST be rejected (409)!
    const lateR1Accepted = db.applyStatus({
      outbound_room_id: "room_r1",
      outbound_room_seq: 1,
      pending_card: {
        kind: "question",
        decisionId: "dec_r1_q1",
        version: 1,
        currentIndex: 0,
      },
      adapter_state_patch: {
        active_card_ref: {
          tag: telegramCardDecisionTag("dec_r1_q1"),
          decisionId: "dec_r1_q1",
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: 700,
        },
      },
    });
    expect(lateR1Accepted).toBe(false);
    expect(db.outboundRoomId).toBe("room_r2");
    expect(db.outboundRoomEpoch).toBe(1);
    expect(db.pendingCard?.decisionId).toBe("dec_r2_wizard");
    expect(db.pendingCard?.currentIndex).toBe(1);
    expect(db.adapterState.active_card_ref).toEqual(r2Q2RefBefore);
    await sup.stop();
  });

  it("preserves new-room R2 WAL across cold start when DB outbound_room_id still lags at R1, and syncs new room in pending-card-reply.ts (P1-3b)", async () => {
    const r2QuestionEvent = makeTwoStepQuestionEvent("dec_r2_wal", 1);
    const r2Tag = telegramCardDecisionTag("dec_r2_wal");
    const db = new StrictCrossRoomCasState({
      outboundRoomId: "room_r1",
      outboundSeq: 5,
      outboundRoomEpoch: 0,
      pendingCard: {
        kind: "approval",
        decisionId: "dec_r1_old",
        version: 1,
        title: "Stale R1 approval",
        decisionKind: "runtime_permission",
      },
      adapterState: {
        chat_id: "777",
        // R2 WAL already persisted while DB outbound_room_id still lagged at room_r1.
        pending_question_delivery: {
          phase: "sent_question",
          decisionId: "dec_r2_wal",
          version: 1,
          stepIndex: 1,
          questionIndex: 1,
          sourceExternalId: "9801",
          sentChunks: 0,
          cardSent: true,
          roomId: "room_r2",
          roomSeq: 1,
          sentMessageId: 902,
          sentAtMs: 1735004010 * 1000,
          sendPatch: {
            active_card_ref: {
              tag: r2Tag,
              decisionId: "dec_r2_wal",
              kind: "question",
              version: 1,
              stepIndex: 1,
              messageId: 902,
              selectedCheckboxes: [],
            },
          },
        },
      },
    });

    const sentTexts: string[] = [];
    const fetchImpl: typeof fetch = vi.fn(async (input, init) => {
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
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          text?: string;
        };
        sentTexts.push(body.text ?? "");
        return jsonResponse({
          ok: true,
          result: { message_id: 999, date: 1735004020 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    // Cold-start supervisor with another_me_room_id="room_r2" while DB outbound_room_id="room_r1".
    const sup = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r6_p13b",
            another_me_room_id: "room_r2",
            outbound_room_id: db.outboundRoomId,
            outbound_room_seq: db.outboundSeq,
            outbound_room_epoch: db.outboundRoomEpoch,
            pending_card: structuredClone(db.pendingCard),
            adapter_state: structuredClone(db.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => db.applyStatus(report),
        checkDecisionOpen: async () => "open",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_r2",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 1,
          has_more: false,
          items: afterSeq < 1 ? [r2QuestionEvent] : [],
        }),
      },
      logger: silentLogger(),
      fetchImpl,
    });

    await sup.reconcile();
    await vi.waitFor(() => {
      expect(db.outboundRoomId).toBe("room_r2");
      expect(db.outboundSeq).toBe(1);
    });

    // R2's sent_question WAL MUST have been preserved across the room switch,
    // so Q1 was NOT resent to Telegram!
    expect(sentTexts).toEqual([]);
    expect(db.adapterState.pending_question_delivery).toMatchObject({
      roomId: "room_r2",
      decisionId: "dec_r2_wal",
      stepIndex: 1,
      cardSent: true,
    });
    await sup.stop();

    // Direct verification of handlePendingCardReply room sync + pre-Q2 CAS switch:
    const directDb = new StrictCrossRoomCasState({
      outboundRoomId: "room_r1",
      outboundSeq: 4,
      outboundRoomEpoch: 0,
      adapterState: { chat_id: "777" },
    });
    const directRunner = {
      bindingId: "imc_tg_r6_direct",
      adapter: {
        provider: "telegram" as const,
        capabilities: {
          maxTextChars: 4000,
          supportsTyping: false,
          commitWatermarkAfterDelivery: true,
        },
        start: async () => {},
        sendText: async () => ({ ok: true as const, sentAtMs: 1735005000000 }),
        sendCard: async () => ({
          ok: true as const,
          sentAtMs: 1735005010000,
          sentMessageId: 910,
          adapterStatePatch: {
            active_card_ref: {
              tag: r2Tag,
              decisionId: "dec_r2_wal",
              kind: "question",
              version: 1,
              stepIndex: 1,
              messageId: 910,
              selectedCheckboxes: [],
            },
          },
        }),
        syncPendingCard: vi.fn(),
        getPendingCardStatePatch: () => ({
          active_card_ref: {
            tag: r2Tag,
            decisionId: "dec_r2_wal",
            kind: "question",
            version: 1,
            stepIndex: 0,
            messageId: 909,
            selectedCheckboxes: [],
          },
        }),
      },
      roomId: "room_r2",
      persistedOutboundRoomId: "room_r1",
      outboundRoomEpoch: 0,
      anotherMeActorId: "act_am",
      humanActorId: "act_h",
      outboundSeq: 1,
      pendingCard: {
        kind: "question" as const,
        decisionId: "dec_r2_wal",
        version: 1,
        title: "Release Config",
        currentIndex: 0,
        questions: [
          {
            id: "q1",
            prompt: "Target env?",
            input: "radio" as const,
            options: [
              { id: "staging", label: "Staging" },
              { id: "prod", label: "Prod" },
            ],
          },
          {
            id: "q2",
            prompt: "Notify team?",
            input: "radio" as const,
            options: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
          },
        ],
        answers: {},
      },
      pendingCardTransition: {
        roomId: "room_r2",
        roomSeq: 1,
        decisionId: "dec_r2_wal",
        version: 1,
        cardKind: "question" as const,
        stepIndex: 0,
      },
      pendingQuestionDelivery: undefined,
    };

    const result = await handlePendingCardReply(
      directRunner,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          reportStatus: async (_id, report) => directDb.applyStatus(report),
          checkDecisionOpen: async () => "open",
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        rememberHandledCard: () => {},
        sendNotice: async () => {},
        setTypingBestEffort: () => {},
        onBindingRevoked: () => {},
      },
      "ext_direct_1",
      "777",
      "1",
      undefined,
      true,
    );

    expect(result.handled).toBe(true);
    expect(result.patchPersisted).toBe(true);
    expect(directDb.outboundRoomId).toBe("room_r2");
    expect(directDb.outboundRoomEpoch).toBe(1);
    expect(directRunner.persistedOutboundRoomId).toBe("room_r2");
    expect(directRunner.roomId).toBe("room_r2");
    expect(directRunner.outboundRoomEpoch).toBe(1);
    expect(directDb.pendingCard?.currentIndex).toBe(1);
    expect(directDb.appliedReports[0]?.expected_outbound_room_id).toBe(
      "room_r1",
    );
    expect(directDb.appliedReports[0]?.outbound_room_id).toBe("room_r2");
    expect(
      directDb.appliedReports[directDb.appliedReports.length - 1]
        ?.outbound_room_id,
    ).toBe("room_r2");
  });
});
