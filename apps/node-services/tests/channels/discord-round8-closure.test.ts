import type {
  PendingApprovalCardState,
  PendingQuestionCardState,
} from "@linger/service-kit/channel-bridge";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  resetNodeAirgapForTest,
  syncNodeAirgapState,
} from "../../src/airgap-runtime.js";
import type {
  AdapterRunContext,
  AdapterStatusWriteOutcome,
  InboundCardAction,
} from "../../src/channels/adapter.js";
import { channelCardDecisionTag } from "../../src/channels/card-ref.js";
import {
  deliverChannelEvent,
  parseOutboundEventProgress,
  type OutboundDeliveryContext,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery.js";
import { runConditionalAdapterStatusClear } from "../../src/channels/outbound-delivery-wal.js";
import { attachPendingCardOriginMeta } from "../../src/channels/pending-card-codec.js";
import { DiscordBotAdapter } from "../../src/channels/providers/discord/index.js";
import { TelegramBotAdapter } from "../../src/channels/providers/telegram/index.js";
import {
  applyReconciledBindingRoomUpdate,
  buildAdapterStatusReport,
  isPendingCardSuperseded,
} from "../../src/channels/supervisor-room-state.js";
import type {
  InternalIMChannelBinding,
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
  StatusReportOutcome,
} from "../../src/channels/teamhub-client.js";
import {
  BOT_ID,
  ControlledSocket,
  DM_CHANNEL_ID,
  OWNER_ID,
  VALID_DISCORD_TOKEN,
  VALID_TELEGRAM_TOKEN,
  requestUrl,
  silentLogger,
} from "./discord-round6-helpers.js";

function makeBinding(
  overrides: Partial<InternalIMChannelBinding> = {},
): InternalIMChannelBinding {
  return {
    id: "imc_r8_1",
    tenant_id: "ten_1",
    account_id: "acc_1",
    human_actor_id: "human_1",
    provider: "discord",
    enabled: true,
    credentials: { bot_token: VALID_DISCORD_TOKEN },
    config: { bot_id: BOT_ID, remote_user_id: OWNER_ID },
    adapter_state: { dm_channel_id: DM_CHANNEL_ID },
    another_me_actor_id: "bot_1",
    another_me_room_id: "room_R1",
    outbound_room_id: "room_R1",
    outbound_room_seq: 1,
    outbound_room_epoch: 1,
    runtime_status: "connected",
    ...overrides,
  };
}

function makeApprovalCard(
  decisionId: string,
  roomId: string,
  roomSeq: number,
  version = 1,
): PendingApprovalCardState {
  return attachPendingCardOriginMeta(
    {
      kind: "approval",
      decisionId,
      version,
      title: `Approval ${decisionId}`,
      decisionKind: "approval",
    },
    { roomId, roomSeq },
  ) as PendingApprovalCardState;
}

function makeQuestionCard(
  decisionId: string,
  roomId: string,
  roomSeq: number,
  currentIndex = 0,
): PendingQuestionCardState {
  return attachPendingCardOriginMeta(
    {
      kind: "question",
      decisionId,
      version: 1,
      title: `Question ${decisionId}`,
      currentIndex,
      questions: [
        {
          id: "q1",
          prompt: "Pick region",
          input: "radio",
          options: [
            { id: "us", label: "US" },
            { id: "eu", label: "EU" },
          ],
        },
        {
          id: "q2",
          prompt: "Confirm deploy",
          input: "radio",
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        },
      ],
      answers: currentIndex > 0 ? { q1: "us" } : {},
    },
    { roomId, roomSeq },
  ) as PendingQuestionCardState;
}

describe("PR #1603 Codex Round 8 — Final Closure (R8-P1-1, R8-P1-2, R8-P1-3, R8-P2-1)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
  });

  it("R8-P1-1: same-room watermark advance A3 -> B5 loads Card B and active_card_ref so Discord & Telegram button clicks hit B without stripping buttons, while preserving strictly newer local cards", async () => {
    const cardA = makeApprovalCard("dec_r8_A3", "room_R1", 3);
    const cardB = makeApprovalCard("dec_r8_B5", "room_R1", 5);
    const tagA = channelCardDecisionTag(cardA.decisionId);
    const tagB = channelCardDecisionTag(cardB.decisionId);

    // Part A: Discord live runner advancing same-room A3 -> B5.
    const discordRefA = {
      tag: tagA,
      decisionId: cardA.decisionId,
      kind: "approval",
      version: 1,
      messageId: "800000000000000101",
    };
    const discordRefB = {
      tag: tagB,
      decisionId: cardB.decisionId,
      kind: "approval",
      version: 1,
      messageId: "800000000000000202",
    };

    const discordButtonStrips: string[] = [];
    const discordButtonStripsBeforeAction: string[] = [];
    const discordEphemerals: string[] = [];
    const discordCardActions: InboundCardAction[] = [];
    const sock = new ControlledSocket();

    const discordAdapter = new DiscordBotAdapter({
      bindingId: "imc_r8_p1_1_dc",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: discordRefA,
      },
      initialPendingCard: cardA,
      deferredInteractionRetryDelayMs: 5,
      deferredInteractionMaxRetries: 2,
      logger: silentLogger(),
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        if (url.endsWith("/gateway/bot")) {
          return Response.json({ url: "wss://gateway.discord.gg" });
        }
        if (
          init?.method === "POST" &&
          url.includes("/interactions/") &&
          url.endsWith("/callback")
        ) {
          return new Response(null, { status: 204 });
        }
        if (init?.method === "PATCH" && url.includes("/messages/")) {
          const body = JSON.parse(
            typeof init.body === "string" ? init.body : "{}",
          ) as { components?: unknown[] };
          if (Array.isArray(body.components) && body.components.length === 0) {
            discordButtonStrips.push(url);
          }
          return Response.json({ id: "patched" });
        }
        if (init?.method === "POST" && url.includes("/webhooks/")) {
          const body = JSON.parse(
            typeof init.body === "string" ? init.body : "{}",
          ) as { content?: string };
          if (body.content) discordEphemerals.push(body.content);
          return Response.json({ id: "followup" });
        }
        return Response.json({ id: "ok" });
      },
      webSocketFactory: () => {
        queueMicrotask(() => sock.bootReady("sess_r8_p1_1"));
        return sock;
      },
    });

    const discordRunner: OutboundRunnerState = {
      bindingId: "imc_r8_p1_1_dc",
      adapter: discordAdapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 3,
      pendingCard: cardA,
      initialActiveCardRef: discordRefA,
      initialOutboundSynced: true,
      outboundProgress: {
        roomId: "room_R1",
        roomSeq: 3,
        sentChunks: 0,
        cardSent: true,
        cardPersisted: false,
        cardStatePatch: { active_card_ref: discordRefA },
        sentHtmlAttachments: 0,
        sentDocuments: 0,
      },
      armedCardProgressKey: `room_R1:3:${cardA.decisionId}:1`,
    };

    const acDc = new AbortController();
    const runDc = discordAdapter.start({
      signal: acDc.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: async () => ({ ok: true, runtimeCleared: true }),
      onCardAction: async (action) => {
        discordButtonStripsBeforeAction.push(...discordButtonStrips);
        discordCardActions.push(action);
        return "submitted";
      },
      shouldDeferCardCallback: () => false,
    });
    await vi.waitFor(() => expect(sock.sent.length).toBeGreaterThan(0));

    // Reconcile snapshot advances same-room watermark A3 -> B5.
    const dcUpdate = applyReconciledBindingRoomUpdate(
      discordRunner,
      makeBinding({
        id: "imc_r8_p1_1_dc",
        another_me_room_id: "room_R1",
        outbound_room_id: "room_R1",
        outbound_room_seq: 5,
        outbound_room_epoch: 1,
        pending_card: cardB as unknown as Record<string, unknown>,
        adapter_state: {
          dm_channel_id: DM_CHANNEL_ID,
          active_card_ref: discordRefB,
        },
      }),
    );

    expect(dcUpdate.roomSwitched).toBe(false);
    expect(discordRunner.outboundSeq).toBe(5);
    expect(discordRunner.outboundProgress).toBeUndefined();
    expect(discordRunner.armedCardProgressKey).toBeUndefined();
    expect(discordRunner.pendingCard?.decisionId).toBe(cardB.decisionId);
    expect(discordRunner.initialActiveCardRef).toEqual(discordRefB);
    expect(isPendingCardSuperseded(discordRunner, cardB)).toBe(false);
    expect(discordAdapter.getPendingCardStatePatch(cardB)).toMatchObject({
      active_card_ref: discordRefB,
    });

    // Click Approve on Card B: MUST submit B and NEVER strip B's buttons as stale!
    sock.emit({
      op: 0,
      s: 2,
      t: "INTERACTION_CREATE",
      d: {
        id: "ix_r8_click_B",
        token: "tok_r8_click_B",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID, username: "owner" },
        message: { id: discordRefB.messageId, channel_id: DM_CHANNEL_ID },
        data: { component_type: 2, custom_id: `ap:${tagB}:1:1` },
      },
    });
    await vi.waitFor(() => expect(discordCardActions).toHaveLength(1));
    expect(discordCardActions[0]).toMatchObject({
      decisionId: cardB.decisionId,
      expectedVersion: 1,
      answerText: "1",
    });
    expect(discordButtonStripsBeforeAction).toEqual([]);
    expect(
      discordEphemerals.some((msg) => msg.includes("no longer active")),
    ).toBe(false);

    // Click old Card A: MUST NOT submit A (stale prompt stripped).
    sock.emit({
      op: 0,
      s: 3,
      t: "INTERACTION_CREATE",
      d: {
        id: "ix_r8_click_A",
        token: "tok_r8_click_A",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID, username: "owner" },
        message: { id: discordRefA.messageId, channel_id: DM_CHANNEL_ID },
        data: { component_type: 2, custom_id: `ap:${tagA}:1:1` },
      },
    });
    await vi.waitFor(() =>
      expect(
        discordButtonStrips.some((u) => u.includes(discordRefA.messageId)),
      ).toBe(true),
    );
    expect(discordCardActions).toHaveLength(1);

    acDc.abort();
    await runDc;

    // Part B: Telegram live runner advancing same-room A3 -> B5.
    const TG_OWNER_ID = "222333444";
    const tgRefA = {
      tag: tagA,
      decisionId: cardA.decisionId,
      kind: "approval",
      version: 1,
      messageId: 101,
    };
    const tgRefB = {
      tag: tagB,
      decisionId: cardB.decisionId,
      kind: "approval",
      version: 1,
      messageId: 202,
    };

    const tgStrippedMsgIds: number[] = [];
    const tgStrippedBeforeAction: number[] = [];
    const tgStaleAlerts: string[] = [];
    const tgCardActions: InboundCardAction[] = [];
    const acTg = new AbortController();
    let deliveredTgCallback = false;
    let releaseTgPoll!: () => void;
    const tgPollGate = new Promise<void>((resolve) => {
      releaseTgPoll = resolve;
    });

    const tgAdapter = new TelegramBotAdapter({
      bindingId: "imc_r8_p1_1_tg",
      botToken: VALID_TELEGRAM_TOKEN,
      remoteUserId: TG_OWNER_ID,
      initialState: {
        chat_id: TG_OWNER_ID,
        active_card_ref: tgRefA,
      },
      initialPendingCard: cardA,
      logger: silentLogger(),
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        if (url.endsWith("/getMe")) {
          return Response.json({
            ok: true,
            result: { id: 123456789, is_bot: true, username: "linger_bot" },
          });
        }
        if (url.includes("/getUpdates")) {
          if (!deliveredTgCallback) {
            await tgPollGate;
            deliveredTgCallback = true;
            return Response.json({
              ok: true,
              result: [
                {
                  update_id: 5001,
                  callback_query: {
                    id: "cbq_r8_B",
                    from: { id: Number(TG_OWNER_ID), is_bot: false },
                    message: {
                      message_id: tgRefB.messageId,
                      chat: { id: Number(TG_OWNER_ID), type: "private" },
                      date: Math.floor(Date.now() / 1000),
                    },
                    data: `ap:${tagB}:1:1`,
                  },
                },
              ],
            });
          }
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(new DOMException("Aborted", "AbortError")),
            );
          });
        }
        if (url.endsWith("/editMessageReplyMarkup")) {
          const body = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as {
            message_id?: number;
            reply_markup?: { inline_keyboard?: unknown[] };
          };
          if (
            typeof body.message_id === "number" &&
            Array.isArray(body.reply_markup?.inline_keyboard) &&
            body.reply_markup.inline_keyboard.length === 0
          ) {
            tgStrippedMsgIds.push(body.message_id);
          }
          return Response.json({ ok: true, result: true });
        }
        if (url.endsWith("/answerCallbackQuery")) {
          const body = JSON.parse(
            typeof init?.body === "string" ? init.body : "{}",
          ) as { text?: string };
          if (body.text) tgStaleAlerts.push(body.text);
          return Response.json({ ok: true, result: true });
        }
        return Response.json({ ok: true, result: true });
      },
    });

    const tgRunner: OutboundRunnerState = {
      bindingId: "imc_r8_p1_1_tg",
      adapter: tgAdapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 3,
      pendingCard: cardA,
      initialActiveCardRef: tgRefA,
      initialOutboundSynced: true,
      outboundProgress: {
        roomId: "room_R1",
        roomSeq: 3,
        sentChunks: 0,
        cardSent: true,
        cardPersisted: false,
        cardStatePatch: { active_card_ref: tgRefA },
        sentHtmlAttachments: 0,
        sentDocuments: 0,
      },
      armedCardProgressKey: `room_R1:3:${cardA.decisionId}:1`,
    };

    const runTg = tgAdapter.start({
      signal: acTg.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onCardAction: async (action) => {
        tgStrippedBeforeAction.push(...tgStrippedMsgIds);
        tgCardActions.push(action);
        return "submitted";
      },
      shouldDeferCardCallback: () => false,
    });

    const tgUpdate = applyReconciledBindingRoomUpdate(
      tgRunner,
      makeBinding({
        id: "imc_r8_p1_1_tg",
        provider: "telegram",
        credentials: { bot_token: VALID_TELEGRAM_TOKEN },
        config: { remote_user_id: TG_OWNER_ID },
        another_me_room_id: "room_R1",
        outbound_room_id: "room_R1",
        outbound_room_seq: 5,
        outbound_room_epoch: 1,
        pending_card: cardB as unknown as Record<string, unknown>,
        adapter_state: {
          chat_id: TG_OWNER_ID,
          active_card_ref: tgRefB,
        },
      }),
    );

    expect(tgUpdate.roomSwitched).toBe(false);
    expect(tgRunner.outboundSeq).toBe(5);
    expect(tgRunner.pendingCard?.decisionId).toBe(cardB.decisionId);
    expect(tgRunner.initialActiveCardRef).toEqual(tgRefB);
    expect(tgAdapter.getPendingCardStatePatch(cardB)).toMatchObject({
      active_card_ref: tgRefB,
    });

    // Release callback_query for Card B: MUST submit B without stripping B's inline keyboard!
    releaseTgPoll();
    await vi.waitFor(() => expect(tgCardActions).toHaveLength(1));
    expect(tgCardActions[0]).toMatchObject({
      decisionId: cardB.decisionId,
      expectedVersion: 1,
      answerText: "1",
    });
    expect(tgStrippedBeforeAction).not.toContain(tgRefB.messageId);
    expect(tgStaleAlerts.some((msg) => msg.includes("no longer active"))).toBe(
      false,
    );

    acTg.abort();
    await runTg;

    // Part C: Strictly newer local Card C7 > DB B5 MUST NOT be overwritten!
    const cardC = makeApprovalCard("dec_r8_C7", "room_R1", 7);
    const refC = {
      tag: channelCardDecisionTag(cardC.decisionId),
      decisionId: cardC.decisionId,
      kind: "approval",
      version: 1,
      messageId: "800000000000000303",
    };
    const newerAdapter = new DiscordBotAdapter({
      bindingId: "imc_r8_p1_1_newer",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refC },
      initialPendingCard: cardC,
      logger: silentLogger(),
    });
    const newerRunner: OutboundRunnerState = {
      bindingId: "imc_r8_p1_1_newer",
      adapter: newerAdapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 3,
      pendingCard: cardC,
      initialActiveCardRef: refC,
      outboundProgress: {
        roomId: "room_R1",
        roomSeq: 7,
        sentChunks: 0,
        cardSent: true,
        cardPersisted: false,
        cardStatePatch: { active_card_ref: refC },
        sentHtmlAttachments: 0,
        sentDocuments: 0,
      },
      armedCardProgressKey: `room_R1:7:${cardC.decisionId}:1`,
    };
    applyReconciledBindingRoomUpdate(
      newerRunner,
      makeBinding({
        id: "imc_r8_p1_1_newer",
        another_me_room_id: "room_R1",
        outbound_room_id: "room_R1",
        outbound_room_seq: 5,
        outbound_room_epoch: 1,
        pending_card: cardB as unknown as Record<string, unknown>,
        adapter_state: {
          dm_channel_id: DM_CHANNEL_ID,
          active_card_ref: discordRefB,
        },
      }),
    );
    expect(newerRunner.pendingCard?.decisionId).toBe(cardC.decisionId);
    expect(newerRunner.outboundProgress?.roomSeq).toBe(7);
    expect(newerAdapter.getPendingCardStatePatch(cardC)).toMatchObject({
      active_card_ref: refC,
    });

    // Part D: Locally advanced question card Q2 MUST NOT regress back to DB Q1.
    const cardBQ1 = makeQuestionCard("dec_r8_Q", "room_R1", 5, 0);
    const cardBQ2 = makeQuestionCard("dec_r8_Q", "room_R1", 5, 1);
    const qRunner: OutboundRunnerState = {
      bindingId: "imc_r8_p1_1_q",
      adapter: newerAdapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 3,
      pendingCard: cardBQ2,
    };
    applyReconciledBindingRoomUpdate(
      qRunner,
      makeBinding({
        id: "imc_r8_p1_1_q",
        another_me_room_id: "room_R1",
        outbound_room_id: "room_R1",
        outbound_room_seq: 5,
        outbound_room_epoch: 1,
        pending_card: cardBQ1 as unknown as Record<string, unknown>,
      }),
    );
    expect(qRunner.pendingCard?.kind).toBe("question");
    if (qRunner.pendingCard?.kind === "question") {
      expect(qRunner.pendingCard.currentIndex).toBe(1);
    }
  });

  it("R8-P1-2: pausing/aborting while inFlightIntent arming committed in TeamHub (0 physical POSTs) CAS-revokes ONLY the original intentId via independent short-timeout call, prevents cold-start halt, and never revokes a newer intent", async () => {
    const applyStrictIntentCas = (
      stateRef: {
        adapterState: Record<string, unknown>;
        roomId: string;
        roomSeq: number;
        roomEpoch: number;
      },
      report: InternalIMChannelStatusReport,
    ): StatusReportOutcome => {
      if (
        report.expected_outbound_room_id !== undefined &&
        report.expected_outbound_room_id !== stateRef.roomId
      ) {
        return { ok: false, reason: "conflict", status: 409 };
      }
      if (
        report.expected_outbound_room_epoch !== undefined &&
        report.expected_outbound_room_epoch !== stateRef.roomEpoch
      ) {
        return { ok: false, reason: "conflict", status: 409 };
      }
      if (report.expected_outbound_intent_id !== undefined) {
        const curProg = parseOutboundEventProgress(
          stateRef.adapterState.outbound_progress,
        );
        if (
          !curProg ||
          curProg.ambiguousDelivery ||
          curProg.inFlightIntent?.intentId !==
            report.expected_outbound_intent_id
        ) {
          return { ok: false, reason: "conflict", status: 409 };
        }
      }
      if (report.outbound_room_seq !== undefined) {
        stateRef.roomSeq = report.outbound_room_seq;
      }
      if (report.adapter_state_patch) {
        stateRef.adapterState = {
          ...stateRef.adapterState,
          ...report.adapter_state_patch,
        };
      }
      return { ok: true };
    };

    const event: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r8_p1_2",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Critical payment confirmation",
    };

    // Part A: Arming PUT commits in TeamHub DB, then runner pauses/aborts
    // BEFORE response returns (both ok:true post-abort and uncertain-on-abort).
    for (const mode of ["ok_after_pause", "uncertain_after_commit"] as const) {
      const db = {
        adapterState: { dm_channel_id: DM_CHANNEL_ID } as Record<
          string,
          unknown
        >,
        roomId: "room_R1",
        roomSeq: 0,
        roomEpoch: 1,
      };
      let discordPosts = 0;
      let runnerActive = true;
      const pauseController = new AbortController();
      let armedIntentId: string | undefined;
      let sawCleanupReport: InternalIMChannelStatusReport | undefined;
      let cleanupSignalAborted: boolean | undefined;

      const makeAdapter = (initialState: Record<string, unknown>) =>
        new DiscordBotAdapter({
          bindingId: `imc_r8_p1_2_${mode}`,
          botToken: VALID_DISCORD_TOKEN,
          botId: BOT_ID,
          remoteUserId: OWNER_ID,
          initialState,
          logger: silentLogger(),
          fetchImpl: async () => {
            discordPosts += 1;
            return Response.json({ id: `dc_${mode}_${String(discordPosts)}` });
          },
        });

      const runner: OutboundRunnerState = {
        bindingId: `imc_r8_p1_2_${mode}`,
        adapter: makeAdapter(db.adapterState),
        signal: pauseController.signal,
        isActive: () => runnerActive,
        roomId: "room_R1",
        persistedOutboundRoomId: "room_R1",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        anotherMeActorId: "bot_1",
        humanActorId: "human_1",
        outboundSeq: 0,
        pendingCard: undefined,
      };

      const ctx: OutboundDeliveryContext = {
        teamHub: {
          listEnabledBindings: async () => [],
          verifyBindingActive: async () => "active",
          reportStatus: async (_id, report) =>
            applyStrictIntentCas(db, report).ok,
          reportStatusDetailed: async (_id, report, signal) => {
            const incomingProg = parseOutboundEventProgress(
              report.adapter_state_patch?.outbound_progress,
            );
            if (incomingProg?.inFlightIntent && !armedIntentId) {
              // TeamHub commits the intent to DB, THEN runner pauses/aborts
              // BEFORE the response reaches the caller!
              const res = applyStrictIntentCas(db, report);
              expect(res.ok).toBe(true);
              armedIntentId = incomingProg.inFlightIntent.intentId;
              expect(armedIntentId).toBeTruthy();
              runnerActive = false;
              pauseController.abort();
              if (mode === "uncertain_after_commit") {
                return { ok: false, reason: "uncertain", status: 0 };
              }
              return res;
            }
            if (report.expected_outbound_intent_id !== undefined) {
              sawCleanupReport = report;
              cleanupSignalAborted = signal?.aborted;
              return applyStrictIntentCas(db, report);
            }
            return applyStrictIntentCas(db, report);
          },
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        setTypingBestEffort: () => {},
      };

      expect(await deliverChannelEvent(runner, event, ctx, "room_R1")).toBe(
        false,
      );
      expect(discordPosts).toBe(0);
      expect(armedIntentId).toBeTruthy();
      expect(sawCleanupReport).toBeDefined();
      expect(sawCleanupReport?.expected_outbound_intent_id).toBe(armedIntentId);
      expect(sawCleanupReport?.expected_outbound_room_id).toBe("room_R1");
      expect(sawCleanupReport?.expected_outbound_room_epoch).toBe(1);
      // Cleanup call MUST use an independent non-aborted signal!
      expect(cleanupSignalAborted).toBe(false);
      // DB MUST have NO residual inFlightIntent after revocation!
      expect(
        parseOutboundEventProgress(db.adapterState.outbound_progress)
          ?.inFlightIntent,
      ).toBeUndefined();

      // Cold restart from DB snapshot MUST deliver cleanly (1 POST, seq=1, no false halt)!
      const restartRunner: OutboundRunnerState = {
        bindingId: `imc_r8_p1_2_${mode}`,
        adapter: makeAdapter(db.adapterState),
        roomId: "room_R1",
        persistedOutboundRoomId: "room_R1",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        anotherMeActorId: "bot_1",
        humanActorId: "human_1",
        outboundSeq: db.roomSeq,
        pendingCard: undefined,
        outboundProgress: parseOutboundEventProgress(
          db.adapterState.outbound_progress,
        ),
      };
      const restartOk = await deliverChannelEvent(
        restartRunner,
        event,
        {
          teamHub: {
            listEnabledBindings: async () => [],
            verifyBindingActive: async () => "active",
            reportStatus: async (_id, report) =>
              applyStrictIntentCas(db, report).ok,
            reportStatusDetailed: async (_id, report) =>
              applyStrictIntentCas(db, report),
            ingestInbound: async () => ({
              ok: true,
              value: { accepted: true, kind: "message" },
            }),
            listOutbound: async () => undefined,
          },
          logger: silentLogger(),
          setTypingBestEffort: () => {},
        },
        "room_R1",
      );
      expect(restartOk).toBe(true);
      expect(discordPosts).toBe(1);
      expect(db.roomSeq).toBe(1);
    }

    // Part B: Delayed cleanup for tok_1 MUST NOT revoke a newer intent tok_2!
    const dbRace = {
      adapterState: { dm_channel_id: DM_CHANNEL_ID } as Record<string, unknown>,
      roomId: "room_R1",
      roomSeq: 0,
      roomEpoch: 1,
    };
    const pauseRace = new AbortController();
    let tok1: string | undefined;
    let cleanupOutcome: StatusReportOutcome | undefined;
    const newerIntentId = "intent_newer_tok_2";

    const raceRunner: OutboundRunnerState = {
      bindingId: "imc_r8_p1_2_race",
      adapter: new DiscordBotAdapter({
        bindingId: "imc_r8_p1_2_race",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: dbRace.adapterState,
        logger: silentLogger(),
        fetchImpl: async () => {
          throw new Error("physical POST must never run");
        },
      }),
      signal: pauseRace.signal,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };

    const raceOk = await deliverChannelEvent(
      raceRunner,
      event,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          verifyBindingActive: async () => "active",
          reportStatus: async (_id, report) =>
            applyStrictIntentCas(dbRace, report).ok,
          reportStatusDetailed: async (_id, report) => {
            const incomingProg = parseOutboundEventProgress(
              report.adapter_state_patch?.outbound_progress,
            );
            if (incomingProg?.inFlightIntent && !tok1) {
              applyStrictIntentCas(dbRace, report);
              tok1 = incomingProg.inFlightIntent.intentId;
              pauseRace.abort();
              // Before tok_1's cleanup executes, a newer runner replaces DB
              // with newerIntentId (tok_2)!
              dbRace.adapterState = {
                ...dbRace.adapterState,
                outbound_progress: {
                  ...incomingProg,
                  inFlightIntent: {
                    ...incomingProg.inFlightIntent,
                    intentId: newerIntentId,
                  },
                },
              };
              return { ok: true };
            }
            cleanupOutcome = applyStrictIntentCas(dbRace, report);
            return cleanupOutcome;
          },
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        setTypingBestEffort: () => {},
      },
      "room_R1",
    );
    expect(raceOk).toBe(false);
    expect(tok1).toBeTruthy();
    expect(cleanupOutcome).toMatchObject({
      ok: false,
      reason: "conflict",
      status: 409,
    });
    // Newer intent tok_2 MUST remain intact in DB!
    expect(
      parseOutboundEventProgress(dbRace.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(newerIntentId);

    // Part C: Pre-POST Airgap turning on while arming revokes original intent cleanly.
    const dbAirgap = {
      adapterState: { dm_channel_id: DM_CHANNEL_ID } as Record<string, unknown>,
      roomId: "room_R1",
      roomSeq: 0,
      roomEpoch: 1,
    };
    let airgapPosts = 0;
    const airgapRunner: OutboundRunnerState = {
      bindingId: "imc_r8_p1_2_airgap",
      adapter: new DiscordBotAdapter({
        bindingId: "imc_r8_p1_2_airgap",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: dbAirgap.adapterState,
        logger: silentLogger(),
        fetchImpl: async () => {
          airgapPosts += 1;
          return Response.json({ id: "dc_airgap" });
        },
      }),
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };
    let airgapArmed = false;
    await deliverChannelEvent(
      airgapRunner,
      event,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          verifyBindingActive: async () => "active",
          reportStatus: async (_id, report) =>
            applyStrictIntentCas(dbAirgap, report).ok,
          reportStatusDetailed: async (_id, report) => {
            const res = applyStrictIntentCas(dbAirgap, report);
            const incomingProg = parseOutboundEventProgress(
              report.adapter_state_patch?.outbound_progress,
            );
            if (!airgapArmed && incomingProg?.inFlightIntent) {
              airgapArmed = true;
              syncNodeAirgapState({
                enabled: true,
                source: "teamhub-sync",
                generation: 1,
              });
            }
            return res;
          },
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        setTypingBestEffort: () => {},
      },
      "room_R1",
    );
    expect(airgapPosts).toBe(0);
    expect(
      parseOutboundEventProgress(dbAirgap.adapterState.outbound_progress)
        ?.inFlightIntent,
    ).toBeUndefined();
  });

  it("R8-P1-3: when chunk 0 succeeds 200 OK but clean checkpoint hits 503, retries flush clean checkpoint BEFORE chunk 1 auth GET and never leak stale chunk-0 DB intent into cold restart", async () => {
    let dbState: Record<string, unknown> = { dm_channel_id: DM_CHANNEL_ID };
    let dbSeq = 0;
    const timeline: string[] = [];
    let authCalls = 0;
    let postCalls = 0;
    let checkpointFailuresRemaining = 2; // 1st on initial attempt, 2nd on retry #1!
    let midChunk1AuthSnapshot: Record<string, unknown> | undefined;

    const twoChunkText = `${"a".repeat(1900)}\n\n${"b".repeat(1900)}`;
    const event: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r8_p1_3",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: twoChunkText,
    };

    const makeAdapter = (
      initialState: Record<string, unknown>,
      onPost: (content: string) => Promise<Response>,
    ) =>
      new DiscordBotAdapter({
        bindingId: "imc_r8_p1_3",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState,
        logger: silentLogger(),
        fetchImpl: async (input, init) => {
          const url = requestUrl(input);
          if (
            init?.method === "POST" &&
            url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
          ) {
            const parsed = JSON.parse(
              typeof init.body === "string" ? init.body : "{}",
            ) as { content: string };
            return onPost(parsed.content);
          }
          return Response.json({ id: "unexpected" });
        },
      });

    const runner: OutboundRunnerState = {
      bindingId: "imc_r8_p1_3",
      adapter: makeAdapter(dbState, async () => {
        postCalls += 1;
        timeline.push(`post_chunk_${String(postCalls - 1)}`);
        return Response.json({ id: `dc_r8_chunk_${String(postCalls)}` });
      }),
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };

    const ctx: OutboundDeliveryContext = {
      teamHub: {
        listEnabledBindings: async () => [],
        verifyBindingActive: async () => {
          authCalls += 1;
          const dbProg = parseOutboundEventProgress(dbState.outbound_progress);
          // INVARIANT: At EVERY auth GET /active (especially chunk 1!), DB MUST
          // NEVER carry a stale inFlightIntent from chunk 0!
          expect(dbProg?.inFlightIntent).toBeUndefined();
          timeline.push(
            `auth_get_${String(authCalls)}_db_sent_${String(dbProg?.sentChunks ?? 0)}`,
          );
          if (dbProg?.sentChunks === 1 && !midChunk1AuthSnapshot) {
            midChunk1AuthSnapshot = structuredClone(dbState);
          }
          return "active";
        },
        reportStatus: async (_id, report) => {
          const incomingProg = parseOutboundEventProgress(
            report.adapter_state_patch?.outbound_progress,
          );
          // Inject HTTP 503 on clean checkpoint writes for sentChunks=1 (twice).
          if (
            incomingProg &&
            incomingProg.sentChunks === 1 &&
            !incomingProg.inFlightIntent &&
            checkpointFailuresRemaining > 0
          ) {
            checkpointFailuresRemaining -= 1;
            timeline.push("checkpoint_503");
            return false;
          }
          if (report.outbound_room_seq !== undefined) {
            dbSeq = report.outbound_room_seq;
          }
          if (report.adapter_state_patch) {
            dbState = { ...dbState, ...report.adapter_state_patch };
          }
          if (incomingProg && !incomingProg.inFlightIntent) {
            timeline.push(
              `checkpoint_saved_sent_${String(incomingProg.sentChunks)}`,
            );
          }
          return true;
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => undefined,
      },
      logger: silentLogger(),
      setTypingBestEffort: () => {},
    };

    // Attempt 1: Chunk 0 POSTs 200 OK, clean checkpoint hits 503.
    expect(await deliverChannelEvent(runner, event, ctx, "room_R1")).toBe(
      false,
    );
    const authAfterChunk0 = authCalls;
    expect(authAfterChunk0).toBeGreaterThanOrEqual(1);
    expect(postCalls).toBe(1);
    expect(runner.outboundProgress?.sentChunks).toBe(1);
    expect(runner.outboundProgress?.checkpointPersistPending).toBe(true);
    // DB still holds chunk 0's old inFlightIntent after the 503!
    expect(
      parseOutboundEventProgress(dbState.outbound_progress)?.inFlightIntent,
    ).toMatchObject({ stage: "chunk", index: 0 });

    // Retry #1: Checkpoint flush hits 503 AGAIN -> MUST abort BEFORE chunk 1 auth GET!
    expect(await deliverChannelEvent(runner, event, ctx, "room_R1")).toBe(
      false,
    );
    expect(authCalls).toBe(authAfterChunk0); // ZERO new GET /active!
    expect(postCalls).toBe(1); // ZERO new POST!
    expect(runner.outboundProgress?.checkpointPersistPending).toBe(true);

    // Retry #2: Checkpoint flush succeeds FIRST, clearing DB intent, THEN chunk 1 auth GET & POST succeed!
    expect(await deliverChannelEvent(runner, event, ctx, "room_R1")).toBe(true);
    expect(authCalls).toBeGreaterThan(authAfterChunk0);
    expect(postCalls).toBe(2);
    expect(dbSeq).toBe(1);
    const savedIdx = timeline.indexOf("checkpoint_saved_sent_1");
    const chunk1AuthIdx = timeline.findIndex((entry) =>
      entry.endsWith("_db_sent_1"),
    );
    const chunk1PostIdx = timeline.indexOf("post_chunk_1");
    expect(savedIdx).toBeGreaterThan(timeline.indexOf("post_chunk_0"));
    expect(chunk1AuthIdx).toBeGreaterThan(savedIdx);
    expect(chunk1PostIdx).toBeGreaterThan(chunk1AuthIdx);
    expect(timeline.filter((e) => e === "checkpoint_503")).toHaveLength(2);

    // Cold restart from DB snapshot captured during chunk 1's auth GET:
    // MUST skip chunk 0 (0 duplicate chunk 0!) and deliver ONLY chunk 1!
    expect(midChunk1AuthSnapshot).toBeDefined();
    let restartState = structuredClone(midChunk1AuthSnapshot!);
    let restartSeq = 0;
    const restartPosts: string[] = [];
    const restartRunner: OutboundRunnerState = {
      bindingId: "imc_r8_p1_3",
      adapter: makeAdapter(restartState, async (content) => {
        restartPosts.push(content);
        return Response.json({ id: `restart_${String(restartPosts.length)}` });
      }),
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
      outboundProgress: parseOutboundEventProgress(
        restartState.outbound_progress,
      ),
    };
    const restartOk = await deliverChannelEvent(
      restartRunner,
      event,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          verifyBindingActive: async () => "active",
          reportStatus: async (_id, report) => {
            if (report.outbound_room_seq !== undefined) {
              restartSeq = report.outbound_room_seq;
            }
            if (report.adapter_state_patch) {
              restartState = { ...restartState, ...report.adapter_state_patch };
            }
            return true;
          },
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        setTypingBestEffort: () => {},
      },
      "room_R1",
    );
    expect(restartOk).toBe(true);
    expect(restartSeq).toBe(1);
    expect(restartPosts).toHaveLength(1);
    expect(restartPosts[0]).toContain("b".repeat(100));
  });

  it("R8-P2-1: READY 503 retry never wipes starting + DISCORD_SEND_REJECTED (or any non-allowlisted error) via snapshot follow-up, while still clearing allowlisted transient/expired errors", async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-16T14:00:00.000Z");
    vi.setSystemTime(baseMs);

    // Part A: READY initial write hits 503; during backoff, outbound rejection
    // writes `starting + DISCORD_SEND_REJECTED` into DB. READY 503 retry MUST
    // immediately stop upon reading `DISCORD_SEND_REJECTED` (ZERO follow-up clear!).
    let dbStatus: "starting" | "connected" | "error" | "cooldown" = "starting";
    let dbErrorCode: string | undefined;
    let dbCooldownUntil: string | undefined;
    const connectedReports: InternalIMChannelStatusReport[] = [];
    let connectedCallCount = 0;

    const applyStrictSql = (
      report: InternalIMChannelStatusReport,
    ): AdapterStatusWriteOutcome => {
      if (report.runtime_status === "connected") {
        connectedReports.push(report);
        connectedCallCount += 1;
        if (connectedCallCount === 1) {
          return { ok: false, reason: "uncertain", status: 503 };
        }
      }
      if (report.conditional_runtime_clear) {
        const statusOk =
          report.expected_runtime_status !== undefined
            ? dbStatus === report.expected_runtime_status
            : dbStatus !== "cooldown" && dbStatus !== "error";
        const errOk =
          (dbErrorCode ?? "") === (report.expected_runtime_error_code ?? "");
        const cdOk = report.expected_cooldown_absent
          ? dbCooldownUntil === undefined &&
            (report.expected_runtime_status !== undefined ||
              dbStatus !== "cooldown")
          : report.expected_cooldown_until !== undefined
            ? dbCooldownUntil === report.expected_cooldown_until
            : true;
        if (statusOk && errOk && cdOk) {
          if (report.runtime_status) {
            dbStatus = report.runtime_status as typeof dbStatus;
          }
          if (report.clear_error_code) dbErrorCode = undefined;
          else if (report.runtime_error_code !== undefined) {
            dbErrorCode = report.runtime_error_code;
          }
          if (report.clear_cooldown) dbCooldownUntil = undefined;
          return {
            ok: true,
            runtimeCleared: true,
            runtimeState: {
              runtimeStatus: dbStatus,
              ...(dbErrorCode ? { errorCode: dbErrorCode } : {}),
              ...(dbCooldownUntil ? { cooldownUntil: dbCooldownUntil } : {}),
            },
          };
        }
        return {
          ok: true,
          runtimeCleared: false,
          runtimeState: {
            runtimeStatus: dbStatus,
            ...(dbErrorCode ? { errorCode: dbErrorCode } : {}),
            ...(dbCooldownUntil ? { cooldownUntil: dbCooldownUntil } : {}),
          },
        };
      }
      return { ok: true };
    };

    const sock = new ControlledSocket();
    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r8_p2_1",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      recoveryRetryBaseDelayMs: 500,
      recoveryRetryMaxDelayMs: 4_000,
      maxRecoveryTransientRetries: 4,
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ url: "wss://gateway.discord.gg" }),
      webSocketFactory: () => {
        queueMicrotask(() => sock.bootReady("sess_r8_p2_1"));
        return sock;
      },
    });
    const runner: OutboundRunnerState = {
      bindingId: "imc_r8_p2_1",
      adapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };

    const ac = new AbortController();
    const ctx: AdapterRunContext = {
      signal: ac.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: (update, sig) =>
        runConditionalAdapterStatusClear(runner, update, {
          teamHub: { reportStatus: async () => true },
          signal: sig,
          buildReport: buildAdapterStatusReport,
          reportDetailed: async (_id, report) => applyStrictSql(report),
        }),
    };

    const runPromise = adapter.start(ctx);
    await vi.advanceTimersByTimeAsync(10);
    expect(connectedReports).toHaveLength(1);

    // Outbound permanent rejection writes runtime_error_code="DISCORD_SEND_REJECTED"
    // while runtime_status remains "starting"!
    dbStatus = "starting";
    dbErrorCode = "DISCORD_SEND_REJECTED";
    dbCooldownUntil = undefined;

    await vi.advanceTimersByTimeAsync(5_000);

    // Only 2 connected probes total (initial 503 + 1 retry probe that saw
    // starting + DISCORD_SEND_REJECTED and IMMEDIATELY halted!).
    expect(connectedReports).toHaveLength(2);
    expect(dbStatus).toBe("starting");
    expect(dbErrorCode).toBe("DISCORD_SEND_REJECTED");

    ac.abort();
    await runPromise;
    expect(vi.getTimerCount()).toBe(0);

    // Part B: Strict allowlist matrix on runConditionalAdapterStatusClear.
    const makeStaticRunner = (): OutboundRunnerState => ({
      bindingId: "imc_r8_p2_1_matrix",
      adapter: {
        provider: "discord",
        capabilities: { maxTextChars: 2000, supportsTyping: false },
        start: async () => {},
        sendText: async () => ({ ok: true }),
        canSend: () => ({ ok: true }),
        getRateLimitGeneration: () => 0,
      },
      roomId: "room_R1",
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: undefined,
      outboundRateLimitGeneration: 0,
    });

    const nonClearableSnapshots: Array<{
      readonly runtimeStatus: "starting" | "error" | "auth_expired";
      readonly errorCode: string;
    }> = [
      { runtimeStatus: "starting", errorCode: "DISCORD_SEND_REJECTED" },
      { runtimeStatus: "error", errorCode: "DISCORD_SEND_REJECTED" },
      { runtimeStatus: "starting", errorCode: "TELEGRAM_SEND_REJECTED" },
      { runtimeStatus: "starting", errorCode: "DISCORD_DM_BLOCKED" },
      { runtimeStatus: "auth_expired", errorCode: "DISCORD_UNAUTHORIZED" },
      { runtimeStatus: "error", errorCode: "DISCORD_DISALLOWED_INTENTS" },
      { runtimeStatus: "error", errorCode: "DISCORD_INVALID_INTENTS" },
      { runtimeStatus: "error", errorCode: "DISCORD_AMBIGUOUS_DELIVERY" },
      { runtimeStatus: "starting", errorCode: "UNKNOWN_NON_TRANSIENT_ERR" },
    ];

    for (const snap of nonClearableSnapshots) {
      let calls = 0;
      const res = await runConditionalAdapterStatusClear(
        makeStaticRunner(),
        {
          runtimeStatus: "connected",
          errorCode: null,
          cooldownUntil: null,
          conditionalRuntimeClear: true,
          expectedRuntimeStatus: "starting",
          expectedRuntimeErrorCode: "",
          expectedCooldownAbsent: true,
        },
        {
          teamHub: { reportStatus: async () => true },
          buildReport: buildAdapterStatusReport,
          reportDetailed: async () => {
            calls += 1;
            return {
              ok: true,
              runtimeCleared: false,
              runtimeState: snap,
            };
          },
        },
      );
      expect(calls, `unexpected follow-up clear for ${snap.errorCode}`).toBe(1);
      expect(res).toMatchObject({
        ok: false,
        reason: "conflict",
        status: 409,
        runtimeCleared: false,
        runtimeState: snap,
      });
    }

    // Clearable allowlisted transient errors & expired 429 STILL clear cleanly.
    const expiredIso = new Date(baseMs - 10_000).toISOString();
    const clearableSnapshots: Array<{
      readonly runtimeStatus:
        | "starting"
        | "error"
        | "cooldown"
        | "disconnected";
      readonly errorCode?: string;
      readonly cooldownUntil?: string;
    }> = [
      { runtimeStatus: "error", errorCode: "DISCORD_NETWORK_ERROR" },
      { runtimeStatus: "starting", errorCode: "DISCORD_NETWORK_ERROR" },
      {
        runtimeStatus: "cooldown",
        errorCode: "DISCORD_RATE_LIMITED",
        cooldownUntil: expiredIso,
      },
      { runtimeStatus: "disconnected" },
    ];

    for (const snap of clearableSnapshots) {
      let calls = 0;
      const res = await runConditionalAdapterStatusClear(
        makeStaticRunner(),
        {
          runtimeStatus: "connected",
          errorCode: null,
          cooldownUntil: null,
          conditionalRuntimeClear: true,
          expectedRuntimeStatus: "starting",
          expectedRuntimeErrorCode: "",
          expectedCooldownAbsent: true,
        },
        {
          teamHub: { reportStatus: async () => true },
          buildReport: buildAdapterStatusReport,
          reportDetailed: async (_id, report) => {
            calls += 1;
            if (calls === 1) {
              return {
                ok: true,
                runtimeCleared: false,
                runtimeState: snap,
              };
            }
            expect(report.expected_runtime_status).toBe(snap.runtimeStatus);
            expect(report.expected_runtime_error_code).toBe(
              snap.errorCode ?? "",
            );
            return {
              ok: true,
              runtimeCleared: true,
              runtimeState: { runtimeStatus: "connected" },
            };
          },
        },
      );
      expect(calls).toBe(2);
      expect(res).toMatchObject({ ok: true, runtimeCleared: true });
    }
  });
});
