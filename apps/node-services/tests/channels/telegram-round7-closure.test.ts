import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type {
  AdapterRunContext,
  CardActionOutcome,
  ChannelAdapter,
} from "../../src/channels/adapter.js";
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

const R7_BOT_TOKEN = "987654321:AAH_round7_closure_token_ABCDEFGHIJ";

function makeR7Logger() {
  return createJsonLogger({ service: "channels-r7-test", write: () => {} });
}

function okJson(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function makeR7Binding(
  overrides: Partial<InternalIMChannelBinding> = {},
): InternalIMChannelBinding {
  return {
    id: "imc_tg_r7",
    tenant_id: "ten_r7",
    account_id: "acc_r7",
    human_actor_id: "act_r7_h",
    provider: "telegram",
    enabled: true,
    credentials: { bot_token: R7_BOT_TOKEN },
    config: { remote_user_id: "888", bot_id: "987654321" },
    adapter_state: { chat_id: "888" },
    another_me_actor_id: "act_r7_am",
    another_me_room_id: "room_r1",
    outbound_room_id: "room_r1",
    outbound_room_seq: 1,
    outbound_room_epoch: 0,
    runtime_status: "connected",
    ...overrides,
  };
}

function makeR7QuestionEvent(
  decisionId: string,
  roomSeq: number,
  q1Prompt: string,
): InternalIMChannelOutboundPage["items"][number] {
  return {
    room_seq: roomSeq,
    event_type: "message_created",
    message_id: `msg_${decisionId}`,
    author_actor_id: "act_r7_am",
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
      decision_owner: { id: "act_r7_h", kind: "human", display_name: "Bob" },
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
            prompt: "Confirm rollout?",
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

/** Dual-field CAS simulator enforcing expected_outbound_room_id + expected_outbound_room_epoch. */
class DualFieldCasServer {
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
      for (const k of [
        "outbound_progress",
        "pending_card_transition",
        "pending_question_delivery",
      ] as const) {
        const entry = this.adapterState[k] as
          | Record<string, unknown>
          | undefined;
        if (!entry || entry.roomId !== report.outbound_room_id) {
          delete this.adapterState[k];
        }
      }
    }
    if (report.adapter_state_patch) {
      this.adapterState = {
        ...this.adapterState,
        ...structuredClone(report.adapter_state_patch),
      };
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

describe("Telegram + Channels Round-7 P1 closure regressions", () => {
  afterEach(() => {
    resetNodeAirgapForTest();
  });

  it("applies room-switch committedEpoch idempotently when a newer snapshot arrives before the HTTP response, preventing epoch 1 -> 2 drift and persistent 409s (P1-2a)", async () => {
    const server = new DualFieldCasServer({
      roomId: "room_r1",
      roomSeq: 1,
      roomEpoch: 0,
      adapterState: { chat_id: "888" },
    });
    let activeRoom = "room_r1";
    let switchCommittedOnServer!: () => void;
    const switchCommittedGate = new Promise<void>((r) => {
      switchCommittedOnServer = r;
    });
    let releaseSwitchHttpResponse!: () => void;
    const switchResponseGate = new Promise<void>((r) => {
      releaseSwitchHttpResponse = r;
    });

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
        return { ok: true, sentAtMs: 1735006000000 };
      },
    };

    const supervisor = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR7Binding({
            id: "imc_r7_p12a",
            another_me_room_id: activeRoom,
            outbound_room_id: server.roomId,
            outbound_room_seq: server.roomSeq,
            outbound_room_epoch: server.roomEpoch,
            adapter_state: structuredClone(server.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
          const isSwitch =
            report.expected_outbound_room_id === "room_r1" &&
            report.outbound_room_id === "room_r2";
          const applied = server.apply(report);
          if (isSwitch && applied) {
            // Server already committed (room_r2, epoch=1), but delay HTTP 204
            // until AFTER a reconcile snapshot delivers epoch=1 to Node!
            switchCommittedOnServer();
            await switchResponseGate;
          }
          return applied;
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: activeRoom },
        }),
        listOutbound: async (_id, afterSeq) => {
          if (activeRoom === "room_r1") {
            return {
              room_id: "room_r1",
              another_me_actor_id: "act_r7_am",
              human_actor_id: "act_r7_h",
              latest_room_seq: 1,
              has_more: false,
              items: [],
            };
          }
          return {
            room_id: "room_r2",
            another_me_actor_id: "act_r7_am",
            human_actor_id: "act_r7_h",
            latest_room_seq: 2,
            has_more: false,
            items:
              afterSeq < 2
                ? [
                    {
                      room_seq: 1,
                      event_type: "message_created" as const,
                      message_id: "m_r2_1",
                      author_actor_id: "act_r7_am",
                      author_kind: "agent",
                      message_kind: "conversation",
                      raw_message: "Hello from R2 #1",
                    },
                    {
                      room_seq: 2,
                      event_type: "message_created" as const,
                      message_id: "m_r2_2",
                      author_actor_id: "act_r7_am",
                      author_kind: "agent",
                      message_kind: "conversation",
                      raw_message: "Hello from R2 #2",
                    },
                  ].filter((ev) => ev.room_seq > afterSeq)
                : [],
          };
        },
      },
      logger: makeR7Logger(),
      createAdapter: () => adapter,
    });

    await supervisor.reconcile();

    // Switch room R1 -> R2. Confirm-switch commits on server (epoch 0 -> 1)
    // and pauses before returning HTTP 204.
    activeRoom = "room_r2";
    await supervisor.reconcile();
    await switchCommittedGate;
    expect(server.roomId).toBe("room_r2");
    expect(server.roomEpoch).toBe(1);

    // Reconcile snapshot carrying authoritative (room_r2, epoch=1) arrives
    // BEFORE the room-switch HTTP 204 returns to #confirmRoomSwitch!
    await supervisor.reconcile();

    // Now release the delayed HTTP 204 response.
    releaseSwitchHttpResponse();

    // Subsequent R2 outbound deliveries MUST succeed with expected_outbound_room_epoch=1
    // (zero 409 rejections; local epoch MUST stay 1, NEVER 2).
    await vi.waitFor(() => {
      expect(sentTexts).toEqual(["Hello from R2 #1", "Hello from R2 #2"]);
      expect(server.roomSeq).toBe(2);
    });
    expect(server.rejected).toEqual([]);
    expect(server.roomEpoch).toBe(1);
    const postSwitchWrites = server.accepted.filter(
      (r) =>
        r.outbound_room_id === "room_r2" && (r.outbound_room_seq ?? 0) >= 1,
    );
    expect(postSwitchWrites.length).toBeGreaterThanOrEqual(2);
    for (const w of postSwitchWrites) {
      expect(w.expected_outbound_room_epoch).toBe(1);
    }
    await supervisor.stop();
  });

  it("discards stale snapshots with lower outbound_room_epoch (or same-epoch regressions) arriving after a confirmed room switch (P1-2b)", async () => {
    const server = new DualFieldCasServer({
      roomId: "room_r1",
      roomSeq: 5,
      roomEpoch: 0,
      adapterState: { chat_id: "888" },
    });
    let activeRoom = "room_r1";
    let nextSnapshotOverride: InternalIMChannelBinding | undefined;
    let r2LatestSeq = 1;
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
        return { ok: true, sentAtMs: 1735006100000 };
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
            makeR7Binding({
              id: "imc_r7_p12b",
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
              another_me_actor_id: "act_r7_am",
              human_actor_id: "act_r7_h",
              latest_room_seq: 5,
              has_more: false,
              items: [],
            };
          }
          const allR2 = [
            {
              room_seq: 1,
              event_type: "message_created" as const,
              message_id: "m_r2_s1",
              author_actor_id: "act_r7_am",
              author_kind: "agent" as const,
              message_kind: "conversation" as const,
              raw_message: "R2 msg 1",
            },
            {
              room_seq: 2,
              event_type: "message_created" as const,
              message_id: "m_r2_s2",
              author_actor_id: "act_r7_am",
              author_kind: "agent" as const,
              message_kind: "conversation" as const,
              raw_message: "R2 msg 2",
            },
          ].filter(
            (ev) => ev.room_seq <= r2LatestSeq && ev.room_seq > afterSeq,
          );
          return {
            room_id: "room_r2",
            another_me_actor_id: "act_r7_am",
            human_actor_id: "act_r7_h",
            latest_room_seq: r2LatestSeq,
            has_more: false,
            items: allR2,
          };
        },
      },
      logger: makeR7Logger(),
      createAdapter: () => adapter,
    });

    await supervisor.reconcile();

    // Switch R1 -> R2 and finish delivering R2 msg 1 (epoch=1, seq=1).
    activeRoom = "room_r2";
    await supervisor.reconcile();
    await vi.waitFor(() => {
      expect(server.roomId).toBe("room_r2");
      expect(server.roomEpoch).toBe(1);
      expect(server.roomSeq).toBe(1);
      expect(sentTexts).toEqual(["R2 msg 1"]);
    });

    // Inject a delayed stale snapshot from BEFORE the switch (room_r1, epoch=0, seq=5).
    nextSnapshotOverride = makeR7Binding({
      id: "imc_r7_p12b",
      another_me_room_id: "room_r1",
      outbound_room_id: "room_r1",
      outbound_room_seq: 5,
      outbound_room_epoch: 0,
      adapter_state: { chat_id: "888" },
    });
    await supervisor.reconcile();

    // Also inject a same-epoch snapshot with a lower watermark (room_r2, epoch=1, seq=0).
    nextSnapshotOverride = makeR7Binding({
      id: "imc_r7_p12b",
      another_me_room_id: "room_r2",
      outbound_room_id: "room_r2",
      outbound_room_seq: 0,
      outbound_room_epoch: 1,
      adapter_state: { chat_id: "888" },
    });
    await supervisor.reconcile();

    // Post R2 msg 2 and wake room_r2: runner MUST stay on (room_r2, epoch=1, seq=1),
    // NEVER re-deliver R2 msg 1, and commit R2 msg 2 cleanly with epoch=1!
    r2LatestSeq = 2;
    supervisor.wakeRoom("room_r2");
    await vi.waitFor(() => {
      expect(server.roomSeq).toBe(2);
      expect(sentTexts).toEqual(["R2 msg 1", "R2 msg 2"]);
    });
    expect(server.roomId).toBe("room_r2");
    expect(server.roomEpoch).toBe(1);
    expect(server.rejected).toEqual([]);
    await supervisor.stop();
  });

  it("protects a later R2 card's Q2 WAL (higher roomSeq) when replaying an earlier R2 card, never clearing the WAL or resending Q1 (P1-3)", async () => {
    const earlierCardC1: InternalIMChannelOutboundPage["items"][number] = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r2_c1",
      author_actor_id: "act_r7_am",
      author_kind: "agent",
      message_kind: "conversation",
      card: {
        card_type: "personal_notice",
        intent: "decision_requested",
        decision_id: "dec_r2_c1",
        version: 1,
        kind: "runtime_permission",
        title: "Earlier card C1",
        status: "pending",
        decision_owner: { id: "act_r7_h", kind: "human", display_name: "Bob" },
      },
    };
    const laterQuestionC2 = makeR7QuestionEvent(
      "dec_r2_c2",
      2,
      "C2 Q1 unique prompt?",
    );
    const c2Tag = telegramCardDecisionTag("dec_r2_c2");

    // DB still lags at room_r1 (or seq 0) while R2's later card C2 (roomSeq=2)
    // already persisted its Q2 sent_question WAL.
    const server = new DualFieldCasServer({
      roomId: "room_r1",
      roomSeq: 3,
      roomEpoch: 0,
      adapterState: {
        chat_id: "888",
        pending_question_delivery: {
          phase: "sent_question",
          decisionId: "dec_r2_c2",
          version: 1,
          stepIndex: 1,
          questionIndex: 1,
          sourceExternalId: "upd_q1_c2",
          sentChunks: 0,
          cardSent: true,
          roomId: "room_r2",
          roomSeq: 2,
          sentMessageId: 9202,
          sentAtMs: 1735006200000,
          sendPatch: {
            active_card_ref: {
              tag: c2Tag,
              decisionId: "dec_r2_c2",
              kind: "question",
              version: 1,
              stepIndex: 1,
              messageId: 9202,
              selectedCheckboxes: [],
            },
          },
        },
      },
    });

    const sentTexts: string[] = [];
    let msgId = 9300;
    const makeFetch = (): typeof fetch =>
      vi.fn(async (input, init) => {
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
          msgId += 1;
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            text?: string;
          };
          sentTexts.push(body.text ?? "");
          return okJson({
            ok: true,
            result: { message_id: msgId, date: 1735006210 },
          });
        }
        return okJson({ ok: true, result: true });
      });

    // First process crashes/stops RIGHT AFTER replaying Event 1 (earlier card C1, room_seq=1)
    // and BEFORE Event 2 (later card C2, room_seq=2), verifying both runtime preservation AND
    // cold-start rehydration of C2's higher-roomSeq Q2 WAL!
    let stopAfterSeq1 = true;
    let seq1Done!: () => void;
    const seq1DoneGate = new Promise<void>((r) => {
      seq1Done = r;
    });

    const sup1 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR7Binding({
            id: "imc_r7_p13",
            another_me_room_id: "room_r2",
            outbound_room_id: server.roomId,
            outbound_room_seq: server.roomSeq,
            outbound_room_epoch: server.roomEpoch,
            pending_card: structuredClone(server.pendingCard),
            adapter_state: structuredClone(server.adapterState),
          }),
        ],
        reportStatus: async (_id, report) => {
          const ok = server.apply(report);
          if (stopAfterSeq1 && report.outbound_room_seq === 1) {
            stopAfterSeq1 = false;
            seq1Done();
          }
          return ok;
        },
        checkDecisionOpen: async () => "open",
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r2" },
        }),
        listOutbound: async (_id, afterSeq) => ({
          room_id: "room_r2",
          another_me_actor_id: "act_r7_am",
          human_actor_id: "act_r7_h",
          latest_room_seq: 2,
          has_more: false,
          items: afterSeq < 1 ? [earlierCardC1] : [],
        }),
      },
      logger: makeR7Logger(),
      fetchImpl: makeFetch(),
    });

    await sup1.reconcile();
    await seq1DoneGate;
    await sup1.stop();

    // After replaying earlier card C1 (room_seq=1), C2's Q2 WAL (roomSeq=2) MUST still be intact!
    expect(server.roomId).toBe("room_r2");
    expect(server.roomSeq).toBe(1);
    expect(server.adapterState.pending_question_delivery).toMatchObject({
      roomId: "room_r2",
      roomSeq: 2,
      decisionId: "dec_r2_c2",
      stepIndex: 1,
      cardSent: true,
    });
    expect(
      server.accepted.some(
        (r) => r.adapter_state_patch?.pending_question_delivery === null,
      ),
    ).toBe(false);

    // Process 2 cold-starts at room_seq=1 (pending_card=C1, WAL=C2 roomSeq=2) and replays Event 2 (C2).
    const sup2 = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR7Binding({
            id: "imc_r7_p13",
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
          another_me_actor_id: "act_r7_am",
          human_actor_id: "act_r7_h",
          latest_room_seq: 2,
          has_more: false,
          items: afterSeq < 2 ? [laterQuestionC2] : [],
        }),
      },
      logger: makeR7Logger(),
      fetchImpl: makeFetch(),
    });

    await sup2.reconcile();
    await vi.waitFor(() => {
      expect(server.roomSeq).toBe(2);
    });
    await sup2.stop();

    // C2's Q1 MUST NEVER have been resent, and C2's Q2 WAL MUST remain intact!
    expect(sentTexts.some((t) => t.includes("C2 Q1 unique prompt?"))).toBe(
      false,
    );
    expect(server.adapterState.pending_question_delivery).toMatchObject({
      roomId: "room_r2",
      roomSeq: 2,
      decisionId: "dec_r2_c2",
      stepIndex: 1,
      cardSent: true,
    });
  });

  it("intercepts valid decision button callbacks targeting superseded Card A during cold-start pending_card_transition at both Telegram adapter and Supervisor #handleCardAction layers (P1-4)", async () => {
    const oldCardA = {
      kind: "approval" as const,
      decisionId: "dec_r7_old_a",
      version: 1,
      title: "Delete cluster?",
      decisionKind: "runtime_permission",
      promptedAtMs: 1735007000000,
    };
    const oldTagA = telegramCardDecisionTag(oldCardA.decisionId);
    const validApproveData =
      buildTelegramCardReplyMarkup(oldCardA)?.inline_keyboard[0]?.[0]
        ?.callback_data;
    expect(validApproveData).toBe(`ap:${oldTagA}:1:1`);

    const makeCallbackUpdate = (
      id: string,
      updateId: number,
    ): TelegramUpdate => ({
      update_id: updateId,
      callback_query: {
        id,
        from: { id: 888, is_bot: false, first_name: "Bob" },
        data: validApproveData!,
        message: {
          message_id: 701,
          date: 1735007000,
          chat: { id: 888, type: "private" },
        },
      },
    });

    // Control check: WITHOUT pending_card_transition, this exact valid callback_data
    // approves Card A (proving the callback payload is 100% genuine and executable).
    const controlDecisions: string[] = [];
    let controlPoll = 0;
    const supControl = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR7Binding({
            id: "imc_r7_p14_ctrl",
            pending_card: structuredClone(oldCardA),
            adapter_state: {
              chat_id: "888",
              active_card_ref: {
                tag: oldTagA,
                decisionId: oldCardA.decisionId,
                kind: "approval",
                version: 1,
                messageId: 701,
                selectedCheckboxes: [],
              },
            },
          }),
        ],
        reportStatus: async () => true,
        decideCard: async (_id, decId) => {
          controlDecisions.push(decId);
          return "ok";
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => ({
          room_id: "room_r1",
          another_me_actor_id: "act_r7_am",
          human_actor_id: "act_r7_h",
          latest_room_seq: 1,
          has_more: false,
          items: [],
        }),
      },
      logger: makeR7Logger(),
      fetchImpl: vi.fn(async (input, init) => {
        const url = typeof input === "string" ? input : input.toString();
        const method = url.split("/").pop() ?? "";
        if (method === "getUpdates") {
          controlPoll += 1;
          if (controlPoll === 1) {
            return okJson({
              ok: true,
              result: [makeCallbackUpdate("cb_ctrl_a", 9801)],
            });
          }
          return await new Promise<Response>((_res, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        return okJson({ ok: true, result: true });
      }),
    });
    await supControl.reconcile();
    await vi.waitFor(() => {
      expect(controlDecisions).toEqual(["dec_r7_old_a"]);
    });
    await supControl.stop();

    // Layer 2 direct Supervisor check: even if an adapter forwards a valid InboundCardAction
    // for Card A directly into onCardAction while pending_card_transition(B) is still unsettled,
    // Supervisor.#handleCardAction MUST immediately intercept it, return "stale", notify user,
    // and NEVER call decideCard(oldCardA)!
    const directDecisions: string[] = [];
    const noticesSent: string[] = [];
    let adapterCtx: AdapterRunContext | undefined;
    let holdOutbound!: () => void;
    const outboundHoldGate = new Promise<void>((r) => {
      holdOutbound = r;
    });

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
      sendText: async (msg) => {
        noticesSent.push(msg.text);
        return { ok: true };
      },
    };

    const supDirect = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeR7Binding({
            id: "imc_r7_p14_direct",
            pending_card: structuredClone(oldCardA),
            adapter_state: {
              chat_id: "888",
              pending_card_transition: {
                roomId: "room_r1",
                roomSeq: 2,
                decisionId: "dec_r7_new_b",
                version: 1,
                cardKind: "approval",
                messageId: "msg_r7_b",
              },
            },
          }),
        ],
        reportStatus: async () => true,
        decideCard: async (_id, decId) => {
          directDecisions.push(decId);
          return "ok";
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => {
          await outboundHoldGate;
          return undefined;
        },
      },
      logger: makeR7Logger(),
      createAdapter: () => directAdapter,
    });

    await supDirect.reconcile();
    expect(adapterCtx?.onCardAction).toBeDefined();

    const outcome: CardActionOutcome = await adapterCtx!.onCardAction!({
      externalId: "cbq:987654321:cb_direct_a",
      senderExternalId: "888",
      decisionId: oldCardA.decisionId,
      expectedVersion: 1,
      answerText: "1",
    });
    expect(outcome).toBe("stale");
    expect(directDecisions).toEqual([]);
    expect(noticesSent).toContain(
      "That prompt was already answered or changed in Linger.",
    );

    holdOutbound();
    await supDirect.stop();
  });
});
