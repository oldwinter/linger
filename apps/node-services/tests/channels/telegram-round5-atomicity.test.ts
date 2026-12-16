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
    id: "imc_tg_r5",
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
 * In-memory TeamHub state simulator that mirrors PostgreSQL UpdateIMChannelRuntimeState
 * monotonic CAS rules on (pending_card, active_card_ref).
 */
class CasTeamHubState {
  outboundSeq: number;
  pendingCard: Record<string, unknown> | undefined;
  adapterState: Record<string, unknown>;
  readonly rejectedReports: InternalIMChannelStatusReport[] = [];

  constructor(initial: {
    outboundSeq: number;
    pendingCard?: Record<string, unknown>;
    adapterState: Record<string, unknown>;
  }) {
    this.outboundSeq = initial.outboundSeq;
    this.pendingCard = initial.pendingCard
      ? structuredClone(initial.pendingCard)
      : undefined;
    this.adapterState = structuredClone(initial.adapterState);
  }

  applyStatus(report: InternalIMChannelStatusReport): boolean {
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

    if (!report.clear_pending_card) {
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

    if (incomingPatch) {
      this.adapterState = {
        ...this.adapterState,
        ...structuredClone(incomingPatch),
      };
    }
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
    return true;
  }
}

describe("Telegram + Channels Round-5 atomic durability & CAS regressions (P0-A, P1-B, P1-C)", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("atomically clears old pending card A and active_card_ref when cold-start replay of superseding card B hits permanent 403 rejection, preventing queued '1' from mis-approving A (P0-A)", async () => {
    const oldCardA = {
      kind: "approval" as const,
      decisionId: "dec_r5_old_a",
      version: 1,
      title: "Delete production DB?",
      decisionKind: "runtime_permission",
      promptedAtMs: 1735001000 * 1000,
    };
    const oldTagA = telegramCardDecisionTag(oldCardA.decisionId);
    const newCardBEvent: InternalIMChannelOutboundPage["items"][number] = {
      room_seq: 2,
      event_type: "message_created",
      message_id: "m_r5_card_b",
      author_actor_id: "act_am",
      author_kind: "agent",
      message_kind: "conversation",
      card: {
        card_type: "personal_notice",
        intent: "decision_requested",
        decision_id: "dec_r5_new_b",
        version: 1,
        kind: "runtime_permission",
        title: "Run smoke test?",
        status: "pending",
        decision_owner: {
          id: "act_h",
          kind: "human",
          display_name: "Alice",
        },
      },
    };

    const db = new CasTeamHubState({
      outboundSeq: 1,
      pendingCard: oldCardA,
      adapterState: {
        chat_id: "777",
        active_card_ref: {
          tag: oldTagA,
          decisionId: oldCardA.decisionId,
          kind: "approval",
          version: 1,
          messageId: 401,
          selectedCheckboxes: [],
        },
      },
    });

    // Process 1: WAL persists for Card B -> Card B is sent -> post-send DB commit fails -> Process 1 crashes!
    let postWriteFailures = 0;
    let proc1Crashed!: () => void;
    const proc1CrashedGate = new Promise<void>((r) => {
      proc1Crashed = r;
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
          result: { message_id: 402, date: 1735001010 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup1 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r5_p0a",
            outbound_room_seq: db.outboundSeq,
            pending_card: structuredClone(db.pendingCard),
            adapter_state: structuredClone(db.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
          if (report.touch_outbound) {
            postWriteFailures += 1;
            if (postWriteFailures >= 2) proc1Crashed();
            return false;
          }
          return db.applyStatus(report);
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
          items: afterSeq < 2 ? [newCardBEvent] : [],
        }),
      },
      logger: silentLogger(),
      fetchImpl: fetchProc1,
    });

    await sup1.reconcile();
    await proc1CrashedGate;
    await sup1.stop();

    expect(db.outboundSeq).toBe(1);
    expect(db.pendingCard?.decisionId).toBe(oldCardA.decisionId);
    expect(db.adapterState.pending_card_transition).toMatchObject({
      roomSeq: 2,
      decisionId: "dec_r5_new_b",
    });

    // Process 2 cold-starts while Telegram has queued plain-text "1" (sent AFTER Card A).
    // Replaying Card B hits HTTP 403 (permanent rejection: bot blocked by user).
    // First, fail the atomic clear+watermark reportStatus once -> verify watermark does NOT advance and "1" stays deferred!
    // Next, allow reportStatus to succeed -> verify old Card A & active_card_ref are atomically cleared,
    // watermark advances to 2, and queued "1" NEVER approves old Card A!
    let failSkipCommitOnce = true;
    let skipCommitFailed!: () => void;
    const skipCommitFailedGate = new Promise<void>((r) => {
      skipCommitFailed = r;
    });
    const decisionsSubmitted: string[] = [];
    const chatInbounds: string[] = [];
    let p2PollCount = 0;
    const queuedReplyUpdate: TelegramUpdate = {
      update_id: 9501,
      message: {
        message_id: 410,
        date: 1735001020,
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
        p2PollCount += 1;
        const offset =
          typeof body.offset === "number" ? body.offset : undefined;
        if (offset === undefined || offset <= 9501) {
          return jsonResponse({ ok: true, result: [queuedReplyUpdate] });
        }
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendMessage") {
        return jsonResponse(
          {
            ok: false,
            error_code: 403,
            description: "Forbidden: bot was blocked by the user",
          },
          403,
        );
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup2 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r5_p0a",
            outbound_room_seq: db.outboundSeq,
            pending_card: structuredClone(db.pendingCard),
            adapter_state: structuredClone(db.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
          if (report.runtime_error_code === "TELEGRAM_BOT_BLOCKED") {
            expect(report.clear_pending_card).toBe(true);
            expect(report.adapter_state_patch).toMatchObject({
              active_card_ref: null,
              pending_question_delivery: null,
              outbound_progress: null,
              pending_card_transition: null,
            });
            if (failSkipCommitOnce) {
              failSkipCommitOnce = false;
              skipCommitFailed();
              return false;
            }
          }
          return db.applyStatus(report);
        },
        decideCard: async (_id, decisionId) => {
          decisionsSubmitted.push(decisionId);
          return "ok";
        },
        ingestInbound: async (_id, req) => {
          chatInbounds.push(req.text ?? "");
          return {
            ok: true,
            value: { accepted: true, kind: "message", room_id: "room_tg" },
          };
        },
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_tg",
          another_me_actor_id: "act_am",
          human_actor_id: "act_h",
          latest_room_seq: 2,
          has_more: false,
          items: afterSeq < 2 ? [newCardBEvent] : [],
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
          fetchImpl: fetchProc2,
          sleepImpl: async () => {
            await new Promise((r) => setTimeout(r, 15));
          },
        }),
    });

    await sup2.reconcile();
    await skipCommitFailedGate;

    // While clear+advance failed once, watermark MUST NOT have advanced and A MUST NOT have been approved.
    expect(db.outboundSeq).toBe(1);
    expect(decisionsSubmitted).toEqual([]);

    // Next retry succeeds: old Card A & active_card_ref are atomically cleared, watermark advances to 2,
    // and queued "1" passes safely as plain chat without EVER approving dec_r5_old_a!
    await vi.waitFor(() => {
      expect(db.outboundSeq).toBe(2);
      expect(db.pendingCard).toBeUndefined();
      expect(db.adapterState.active_card_ref).toBeNull();
      expect(db.adapterState.pending_card_transition).toBeNull();
      expect(chatInbounds).toEqual(["1"]);
    });
    await sup2.stop();

    expect(p2PollCount).toBeGreaterThanOrEqual(2);
    expect(decisionsSubmitted).toEqual([]);
  });

  it("atomically persists Q1 state + ref + cardSent=true + dispatching_question WAL before sending Q2, and never drops dispatching_question or resends Q2 after dual failure + restart (P1-B)", async () => {
    const decisionId = "dec_r5_p1b";
    const tag = telegramCardDecisionTag(decisionId);
    const questionEvent = makeTwoStepQuestionEvent(decisionId, 1);

    // Part A + B: Q1 is sent to Telegram (msg 700), but Q1's outbound commit fails (Q1 is NOT in DB yet!).
    // User clicks Q1 button (update 9601):
    //   1. First attempt fails pre-Q2 atomic WAL write -> assert ZERO Q2 sends!
    //   2. Second attempt succeeds pre-Q2 atomic WAL write (atomically persisting Q1 pending_card,
    //      Q1 active_card_ref msg 700, outbound_progress.cardSent=true, and dispatching_question WAL) ->
    //      Q2 is sent (msg 701) -> BOTH sent_question receipt AND final Q2 commit FAIL -> Process 1 crashes!
    //   3. Process 2 cold-restarts and replays update 9601 -> asserts ZERO duplicate Q1 sends,
    //      ZERO duplicate Q2 sends, and safe prompt suspension!
    const db = new CasTeamHubState({
      outboundSeq: 0,
      adapterState: { chat_id: "777" },
    });

    let q1Sends = 0;
    let q2Sends = 0;
    let q1CommitFailed = 0;
    let allowQ1Click = false;
    let q1UnpersistedReady!: () => void;
    const q1UnpersistedGate = new Promise<void>((r) => {
      q1UnpersistedReady = r;
    });
    let failPreQ2WalOnce = true;
    let preQ2WalFailedOnce!: () => void;
    const preQ2WalFailedGate = new Promise<void>((r) => {
      preQ2WalFailedOnce = r;
    });
    let dualWriteFailed!: () => void;
    const dualWriteFailedGate = new Promise<void>((r) => {
      dualWriteFailed = r;
    });
    let sawAtomicPreQ2Wal = false;

    const q1ClickUpdate: TelegramUpdate = {
      update_id: 9601,
      callback_query: {
        id: "cbq_r5_p1b_q1",
        from: { id: 777, first_name: "Alice" },
        message: {
          message_id: 700,
          chat: { id: 777, type: "private" },
        },
        data: `qr:${tag}:1:0:0`,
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
        if (!allowQ1Click) {
          await q1UnpersistedGate;
        }
        const offset = typeof body.offset === "number" ? body.offset : 0;
        if (offset <= 9601) {
          return jsonResponse({ ok: true, result: [q1ClickUpdate] });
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
            id: "imc_tg_r5_p1b",
            outbound_room_seq: db.outboundSeq,
            ...(db.pendingCard
              ? { pending_card: structuredClone(db.pendingCard) }
              : {}),
            adapter_state: structuredClone(db.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
          // Keep Q1's outbound commit failing so Q1 is unpersisted when user clicks Q1.
          if (report.touch_outbound) {
            q1CommitFailed += 1;
            if (q1CommitFailed >= 2) {
              allowQ1Click = true;
              q1UnpersistedReady();
            }
            return false;
          }
          const patch = report.adapter_state_patch as
            | {
                pending_question_delivery?: {
                  phase?: string;
                  inFlightChunk?: number;
                } | null;
                outbound_progress?: { cardSent?: boolean } | null;
                active_card_ref?: { messageId?: number; stepIndex?: number };
              }
            | undefined;
          if (
            patch?.pending_question_delivery?.phase === "dispatching_question"
          ) {
            if (!sawAtomicPreQ2Wal) {
              // Verify initial pre-Q2 checkpoint atomically includes Q1 pending_card,
              // Q1 active_card_ref, outbound_progress.cardSent=true, AND a clean
              // dispatching_question WAL before the per-chunk in-flight barrier arms.
              expect(report.pending_card).toMatchObject({
                decisionId,
                kind: "question",
                currentIndex: 0,
              });
              expect(patch.active_card_ref).toMatchObject({
                decisionId,
                stepIndex: 0,
                messageId: 700,
              });
              expect(patch.outbound_progress?.cardSent).toBe(true);
              expect(
                patch.pending_question_delivery.inFlightChunk,
              ).toBeUndefined();
              if (failPreQ2WalOnce) {
                failPreQ2WalOnce = false;
                preQ2WalFailedOnce();
                return false;
              }
              sawAtomicPreQ2Wal = true;
            } else {
              // Follow-up write is the beforePhysicalSend barrier arming chunk 0.
              expect(patch.pending_question_delivery.inFlightChunk).toBe(0);
            }
            return db.applyStatus(report);
          }
          // Fail BOTH sent_question receipt write AND final Q2 commit!
          if (patch?.pending_question_delivery?.phase === "sent_question") {
            return false;
          }
          if (
            (report.pending_card as { currentIndex?: number } | undefined)
              ?.currentIndex === 1
          ) {
            dualWriteFailed();
            return false;
          }
          return db.applyStatus(report);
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
    await preQ2WalFailedGate;
    // Before pre-Q2 atomic WAL succeeded, ZERO Q2 sends happened!
    expect(q2Sends).toBe(0);

    await dualWriteFailedGate;
    await sup1.stop();

    expect(sawAtomicPreQ2Wal).toBe(true);
    expect(q1Sends).toBe(1);
    expect(q2Sends).toBe(1);
    expect(db.outboundSeq).toBe(0);
    expect(db.pendingCard).toMatchObject({ decisionId, currentIndex: 0 });
    expect(db.adapterState.outbound_progress).toMatchObject({
      roomSeq: 1,
      cardSent: true,
    });
    expect(db.adapterState.pending_question_delivery).toMatchObject({
      phase: "dispatching_question",
      decisionId,
      stepIndex: 1,
      cardSent: false,
    });

    // Process 2 cold-starts and replays update 9601 -> MUST NOT resend Q1 or Q2!
    const noticesP2: string[] = [];
    const offsetsP2: Array<number | undefined> = [];
    let p2Polls = 0;
    const fetchProc2: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        p2Polls += 1;
        offsetsP2.push(
          typeof body.offset === "number" ? body.offset : undefined,
        );
        if (p2Polls === 1) {
          return jsonResponse({ ok: true, result: [q1ClickUpdate] });
        }
        return await new Promise<Response>((_res, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (method === "sendMessage") {
        const text = typeof body.text === "string" ? body.text : "";
        if (text.includes("Target env?")) q1Sends += 1;
        else if (text.includes("Notify team?")) q2Sends += 1;
        else if (text) noticesP2.push(text);
        return jsonResponse({
          ok: true,
          result: { message_id: 705, date: 1735003020 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup2 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r5_p1b",
            outbound_room_seq: db.outboundSeq,
            ...(db.pendingCard
              ? { pending_card: structuredClone(db.pendingCard) }
              : {}),
            adapter_state: structuredClone(db.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => db.applyStatus(report),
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
          fetchImpl: fetchProc2,
          sleepImpl: async () => {
            await new Promise((r) => setTimeout(r, 15));
          },
        }),
    });

    await sup2.reconcile();
    await vi.waitFor(() => {
      expect(db.outboundSeq).toBe(1);
      expect(db.pendingCard).toBeUndefined();
      expect(db.adapterState.pending_question_delivery).toBeNull();
      expect(
        noticesP2.some((t) =>
          t.includes("Please open Linger to complete this prompt."),
        ),
      ).toBe(true);
    });
    await vi.waitFor(() => {
      expect(offsetsP2.some((o) => o === 9602)).toBe(true);
    });
    await sup2.stop();

    expect(q1Sends).toBe(1);
    expect(q2Sends).toBe(1);

    // Part C: Defensive transition recovery — even if a legacy/corrupted DB snapshot
    // has NO persisted Q1 pending_card and outbound_progress.cardSent=false alongside
    // pending_card_transition + dispatching_question WAL, restart MUST hydrate the
    // uncertain WAL by transition (never drop it!) and suspend safely with 0 Q1/Q2 resends.
    const legacyDb = new CasTeamHubState({
      outboundSeq: 0,
      adapterState: {
        chat_id: "777",
        outbound_progress: {
          roomId: "room_tg",
          roomSeq: 1,
          sentChunks: 0,
          cardSent: false,
          cardPersisted: false,
          sentHtmlAttachments: 0,
          sentDocuments: 0,
        },
        pending_card_transition: {
          roomId: "room_tg",
          roomSeq: 1,
          decisionId,
          version: 1,
          cardKind: "question",
          stepIndex: 0,
          messageId: `m_${decisionId}`,
        },
        pending_question_delivery: {
          phase: "dispatching_question",
          decisionId,
          version: 1,
          stepIndex: 1,
          questionIndex: 1,
          sourceExternalId: "cbq_legacy",
          sentChunks: 0,
          cardSent: false,
          roomId: "room_tg",
          roomSeq: 1,
        },
      },
    });
    let legacyCardSends = 0;
    const legacyNotices: string[] = [];
    const supLegacy = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r5_p1b_legacy",
            outbound_room_seq: legacyDb.outboundSeq,
            adapter_state: structuredClone(legacyDb.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => legacyDb.applyStatus(report),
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
      fetchImpl: vi.fn(async (input, init) => {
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
            reply_markup?: unknown;
          };
          if (body.reply_markup || body.text?.includes("Target env?")) {
            legacyCardSends += 1;
          } else if (body.text) {
            legacyNotices.push(body.text);
          }
          return jsonResponse({
            ok: true,
            result: { message_id: 799, date: 1735003030 },
          });
        }
        return jsonResponse({ ok: true, result: true });
      }),
    });

    await supLegacy.reconcile();
    await vi.waitFor(() => {
      expect(legacyDb.outboundSeq).toBe(1);
      expect(legacyDb.pendingCard).toBeUndefined();
      expect(legacyDb.adapterState.pending_question_delivery).toBeNull();
      expect(
        legacyNotices.some((t) =>
          t.includes("Please open Linger to complete this prompt."),
        ),
      ).toBe(true);
    });
    await supLegacy.stop();
    expect(legacyCardSends).toBe(0);
  });

  it("never resends Q1 or overwrites persisted Q2 + Q2 ref on cold restart even when Q1 WAL still has cardSent=false and watermark has not advanced (P1-C part a)", async () => {
    const decisionId = "dec_r5_p1c_a";
    const tag = telegramCardDecisionTag(decisionId);
    const questionEvent = makeTwoStepQuestionEvent(decisionId, 1);
    const persistedQ2 = {
      kind: "question" as const,
      decisionId,
      messageId: `m_${decisionId}`,
      version: 1,
      title: "Release Config",
      currentIndex: 1,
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
      answers: { q1: "staging" },
      lastExternalId: "cbq_q1_done",
      handledExternalIds: ["cbq_q1_done"],
    };
    const db = new CasTeamHubState({
      outboundSeq: 0,
      pendingCard: persistedQ2,
      adapterState: {
        chat_id: "777",
        active_card_ref: {
          tag,
          decisionId,
          kind: "question",
          version: 1,
          stepIndex: 1,
          messageId: 701,
          selectedCheckboxes: [],
        },
        outbound_progress: {
          roomId: "room_tg",
          roomSeq: 1,
          sentChunks: 0,
          cardSent: false,
          cardPersisted: false,
          sentHtmlAttachments: 0,
          sentDocuments: 0,
        },
        pending_card_transition: {
          roomId: "room_tg",
          roomSeq: 1,
          decisionId,
          version: 1,
          cardKind: "question",
          stepIndex: 0,
          messageId: `m_${decisionId}`,
        },
      },
    });

    let q1Resends = 0;
    const submitted: Array<{
      decisionId: string;
      answers?: Record<string, unknown>;
    }> = [];
    let allowQ2Click = false;
    let watermarkAdvanced!: () => void;
    const watermarkAdvancedGate = new Promise<void>((r) => {
      watermarkAdvanced = r;
    });

    const fetchRestart: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        if (!allowQ2Click) {
          await watermarkAdvancedGate;
        }
        const offset = typeof body.offset === "number" ? body.offset : 0;
        if (offset <= 9701) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 9701,
                callback_query: {
                  id: "cbq_r5_p1c_q2",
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
      if (method === "sendMessage") {
        q1Resends += 1;
        return jsonResponse({
          ok: true,
          result: { message_id: 799, date: 1735004000 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const sup = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeTelegramBinding({
            id: "imc_tg_r5_p1c_a",
            outbound_room_seq: db.outboundSeq,
            pending_card: structuredClone(db.pendingCard),
            adapter_state: structuredClone(db.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
          const ok = db.applyStatus(report);
          if (ok && db.outboundSeq === 1 && !allowQ2Click) {
            allowQ2Click = true;
            watermarkAdvanced();
          }
          return ok;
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
      fetchImpl: fetchRestart,
    });

    await sup.reconcile();
    await watermarkAdvancedGate;

    // Immediately after cold-start replay advances watermark to 1:
    // Q1 was NEVER resent, Q2 state & Q2 active_card_ref (701) are completely preserved,
    // and Q1 WAL markers are cleaned up.
    expect(q1Resends).toBe(0);
    expect(db.outboundSeq).toBe(1);
    expect(db.pendingCard).toMatchObject({ decisionId, currentIndex: 1 });
    expect(db.adapterState.active_card_ref).toMatchObject({
      decisionId,
      stepIndex: 1,
      messageId: 701,
    });
    expect(db.adapterState.outbound_progress).toBeNull();
    expect(db.adapterState.pending_card_transition).toBeNull();

    // User clicks Q2 button (msg 701) -> submits both Q1 & Q2 answers cleanly!
    await vi.waitFor(() => {
      expect(submitted).toHaveLength(1);
    });
    await sup.stop();
    expect(submitted).toEqual([
      { decisionId, answers: { q1: "staging", q2: "no" } },
    ]);
  });

  it("rejects a delayed in-flight Q1 DB update arriving after Q2 committed via CAS, preserving Q2 and Q2 active_card_ref and recovering cleanly on retry (P1-C part b)", async () => {
    const decisionId = "dec_r5_p1c_b";
    const tag = telegramCardDecisionTag(decisionId);
    const questionEvent = makeTwoStepQuestionEvent(decisionId, 1);
    const db = new CasTeamHubState({
      outboundSeq: 0,
      adapterState: { chat_id: "777" },
    });

    let releaseDelayedQ1Write!: () => void;
    const delayedQ1WriteGate = new Promise<void>((r) => {
      releaseDelayedQ1Write = r;
    });
    let q1WriteHeldInFlight!: () => void;
    const q1WriteInFlightGate = new Promise<void>((r) => {
      q1WriteHeldInFlight = r;
    });
    let heldFirstQ1Write = false;
    let q2Committed!: () => void;
    const q2CommittedGate = new Promise<void>((r) => {
      q2Committed = r;
    });

    const fetchRace: typeof fetch = vi.fn(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = url.split("/").pop() ?? "";
      const body =
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      if (method === "getUpdates") {
        await q1WriteInFlightGate;
        const offset = typeof body.offset === "number" ? body.offset : 0;
        if (offset <= 9801) {
          return jsonResponse({
            ok: true,
            result: [
              {
                update_id: 9801,
                callback_query: {
                  id: "cbq_r5_p1c_race_q1",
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
          return jsonResponse({
            ok: true,
            result: { message_id: 700, date: 1735005000 },
          });
        }
        if (text.includes("Notify team?")) {
          return jsonResponse({
            ok: true,
            result: { message_id: 701, date: 1735005005 },
          });
        }
        return jsonResponse({
          ok: true,
          result: { message_id: 702, date: 1735005006 },
        });
      }
      return jsonResponse({ ok: true, result: true });
    });

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [
        makeTelegramBinding({
          id: "imc_tg_r5_p1c_b",
          outbound_room_seq: db.outboundSeq,
          adapter_state: structuredClone(db.adapterState),
        }),
      ],
      reportStatus: async (_id, report) => {
        const pendingIdx = (
          report.pending_card as { currentIndex?: number } | undefined
        )?.currentIndex;
        // Hold the FIRST outbound Q1 final commit in flight so Q2 commits first!
        if (report.touch_outbound && pendingIdx === 0 && !heldFirstQ1Write) {
          heldFirstQ1Write = true;
          q1WriteHeldInFlight();
          await delayedQ1WriteGate;
        }
        const ok = db.applyStatus(report);
        if (ok && report.touch_inbound && pendingIdx === 1) {
          q2Committed();
        }
        return ok;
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
    };

    const sup = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      fetchImpl: fetchRace,
    });

    await sup.reconcile();
    // Wait until Q2 commits to DB while Q1's outbound commit is still delayed in flight!
    await q2CommittedGate;
    expect(db.pendingCard).toMatchObject({ decisionId, currentIndex: 1 });
    expect(db.adapterState.active_card_ref).toMatchObject({
      decisionId,
      stepIndex: 1,
      messageId: 701,
    });

    // Release delayed Q1 write -> DB CAS MUST reject it, and retry re-reads Q2 and advances watermark to 1!
    releaseDelayedQ1Write();
    await vi.waitFor(() => {
      expect(db.rejectedReports.length).toBeGreaterThanOrEqual(1);
      expect(db.outboundSeq).toBe(1);
    });
    await sup.stop();

    // Delayed Q1 payload was explicitly rejected by CAS, and Q2 + Q2 ref (msg 701) remain completely intact!
    expect(db.rejectedReports[0]?.pending_card).toMatchObject({
      decisionId,
      currentIndex: 0,
    });
    expect(db.pendingCard).toMatchObject({ decisionId, currentIndex: 1 });
    expect(db.adapterState.active_card_ref).toMatchObject({
      decisionId,
      stepIndex: 1,
      messageId: 701,
    });
  });
});
