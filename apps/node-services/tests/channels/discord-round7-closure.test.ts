import type {
  PendingApprovalCardState,
  PendingCardState,
  PendingQuestionCardState,
} from "@linger/service-kit/channel-bridge";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type { ChannelAdapter } from "../../src/channels/adapter.js";
import { channelCardDecisionTag } from "../../src/channels/card-ref.js";
import type { OutboundRunnerState } from "../../src/channels/outbound-delivery.js";
import {
  attachPendingCardOriginMeta,
  type PendingQuestionDeliveryProgress,
} from "../../src/channels/pending-card-codec.js";
import { reconcileQuestionCommitDiscrepancy } from "../../src/channels/pending-question-reconcile.js";
import type { PendingCardReplyRunner } from "../../src/channels/pending-question-wal.js";
import { DiscordBotAdapter } from "../../src/channels/providers/discord/index.js";
import { TelegramBotAdapter } from "../../src/channels/providers/telegram/index.js";
import {
  runSupervisorDrainLoop,
  type SupervisorDrainRunner,
} from "../../src/channels/supervisor-drain.js";
import {
  applyReconciledBindingRoomUpdate,
  isPendingCardSuperseded,
  isPendingCardSupersededByOutboundProgress,
} from "../../src/channels/supervisor-room-state.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  InternalIMChannelBinding,
  InternalIMChannelOutboundPage,
  InternalIMChannelStatusReport,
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
    id: "imc_r7_1",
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
          prompt: "Pick target environment",
          input: "radio",
          options: [
            { id: "opt_staging", label: "Staging" },
            { id: "opt_prod", label: "Production" },
          ],
        },
        {
          id: "q2",
          prompt: "Confirm rollout window",
          input: "radio",
          options: [
            { id: "opt_now", label: "Now" },
            { id: "opt_tonight", label: "Tonight" },
          ],
        },
      ],
      answers: {},
    },
    { roomId, roomSeq },
  ) as PendingQuestionCardState;
}

function makeApprovalCard(
  decisionId: string,
  roomId: string,
  roomSeq: number,
): PendingApprovalCardState {
  return attachPendingCardOriginMeta(
    {
      kind: "approval",
      decisionId,
      decisionKind: "approval",
      version: 1,
      title: `Approve ${decisionId}`,
    },
    { roomId, roomSeq },
  ) as PendingApprovalCardState;
}

describe("PR #1603 Codex Round 7 — Final 4 invariants (3 P1 + 1 P2)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
  });

  it("R7-P1-1: same-room Card B sync clears covered Card A cardSent progress and armed key so B syncs and valid Discord/Telegram buttons are never deleted", async () => {
    const cardA = makeQuestionCard("dec_r7_same_A", "room_R1", 3, 0);
    const cardB = makeApprovalCard("dec_r7_same_B", "room_R1", 5);
    const tagA = channelCardDecisionTag(cardA.decisionId);
    const tagB = channelCardDecisionTag(cardB.decisionId);
    const discordRefA = {
      tag: tagA,
      decisionId: cardA.decisionId,
      kind: "question",
      version: 1,
      stepIndex: 0,
      messageId: "700000000000000101",
    };
    const discordRefB = {
      tag: tagB,
      decisionId: cardB.decisionId,
      kind: "approval",
      version: 1,
      messageId: "700000000000000202",
      selectedCheckboxes: [],
    };
    const walA: PendingQuestionDeliveryProgress = {
      phase: "sent_question",
      decisionId: cardA.decisionId,
      version: 1,
      stepIndex: 1,
      questionIndex: 1,
      sourceExternalId: "ix:r7:cardA:q1",
      sentChunks: 0,
      cardSent: true,
      roomId: "room_R1",
      roomSeq: 3,
      nextState: {
        ...cardA,
        currentIndex: 1,
        answers: { q1: "staging" },
      },
    };

    // Part A: Discord shared path — stale Card A cardSent outboundProgress &
    // armedCardProgressKey MUST be cleared before checking Card B supersession.
    const discordPatches: Array<{ url: string; body: unknown }> = [];
    const discordAdapter = new DiscordBotAdapter({
      bindingId: "imc_r7_p1_1_dc",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: discordRefA,
      },
      initialPendingCard: cardA,
      logger: silentLogger(),
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        if (init?.method === "PATCH") {
          discordPatches.push({
            url,
            body:
              typeof init.body === "string" ? JSON.parse(init.body) : undefined,
          });
        }
        return new Response(null, { status: 204 });
      },
    });
    const discordRunner: PendingCardReplyRunner = {
      bindingId: "imc_r7_p1_1_dc",
      adapter: discordAdapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 3,
      pendingCard: cardA,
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
      pendingQuestionDelivery: walA,
      ownerExternalId: OWNER_ID,
    };

    // Direct helper check: covered Card A progress at seq 3 MUST NOT supersede Card B at seq 5.
    expect(
      isPendingCardSupersededByOutboundProgress(discordRunner, cardB),
    ).toBe(false);

    const dcOutcome = await reconcileQuestionCommitDiscrepancy(
      discordRunner,
      {
        teamHub: {
          listEnabledBindings: async () => [
            makeBinding({
              id: "imc_r7_p1_1_dc",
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
          ],
          reportStatus: async () => true,
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        rememberHandledCard: () => {},
      },
      walA,
      "room_R1",
      { ok: false, reason: "conflict", status: 409 },
      undefined,
    );
    expect(dcOutcome).toBe("noop");
    expect(discordRunner.outboundSeq).toBe(5);
    expect(discordRunner.outboundProgress).toBeUndefined();
    expect(discordRunner.armedCardProgressKey).toBeUndefined();
    expect(discordRunner.pendingQuestionDelivery).toBeUndefined();
    expect(discordRunner.pendingCard?.decisionId).toBe(cardB.decisionId);
    expect(isPendingCardSuperseded(discordRunner, cardB)).toBe(false);
    expect(discordAdapter.getPendingCardStatePatch(cardB)).toEqual({
      active_card_ref: discordRefB,
    });
    expect(discordPatches).toHaveLength(0);

    // End-to-end Discord interaction check on synced Card B: clicking Card B's
    // Approve button routes to onCardAction and NEVER strips Card B's buttons!
    const clickSock = new ControlledSocket();
    const clickedDecisions: string[] = [];
    const clickAdapter = new DiscordBotAdapter({
      bindingId: "imc_r7_p1_1_dc_click",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: discordRefA,
      },
      initialPendingCard: cardA,
      logger: silentLogger(),
      webSocketFactory: () => {
        queueMicrotask(() => clickSock.bootReady("sess_r7_p1_1_click"));
        return clickSock;
      },
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        if (url.endsWith("/gateway/bot")) {
          return Response.json({ url: "wss://gateway.discord.gg" });
        }
        if (init?.method === "PATCH") {
          discordPatches.push({
            url,
            body:
              typeof init.body === "string" ? JSON.parse(init.body) : undefined,
          });
        }
        return new Response(null, { status: 204 });
      },
    });
    const clickRunner: PendingCardReplyRunner = {
      ...discordRunner,
      bindingId: "imc_r7_p1_1_dc_click",
      adapter: clickAdapter,
      pendingCard: cardA,
      outboundSeq: 3,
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
      pendingQuestionDelivery: walA,
    };
    const clickAc = new AbortController();
    const clickRun = clickAdapter.start({
      signal: clickAc.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      verifyBindingActive: async () => true,
      onCardAction: async (action) => {
        clickedDecisions.push(action.decisionId);
        return "error";
      },
    });
    await vi.waitFor(() => expect(clickSock.onmessage).not.toBeNull());
    await reconcileQuestionCommitDiscrepancy(
      clickRunner,
      {
        teamHub: {
          listEnabledBindings: async () => [
            makeBinding({
              id: "imc_r7_p1_1_dc_click",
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
          ],
          reportStatus: async () => true,
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        rememberHandledCard: () => {},
      },
      walA,
      "room_R1",
      { ok: false, reason: "conflict", status: 409 },
      undefined,
    );
    clickSock.emit({
      op: 0,
      s: 2,
      t: "INTERACTION_CREATE",
      d: {
        id: "ix_r7_cardB_click",
        token: "tok_r7_cardB",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: discordRefB.messageId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `ap:${tagB}:1:1`, component_type: 2 },
      },
    });
    await vi.waitFor(() => {
      expect(clickedDecisions).toEqual([cardB.decisionId]);
    });
    // ZERO stale button-clearing PATCHes were issued against Card B!
    expect(
      discordPatches.filter(
        (p) =>
          p.url.includes(discordRefB.messageId) &&
          Array.isArray(
            (p.body as { components?: unknown[] } | undefined)?.components,
          ) &&
          (p.body as { components: unknown[] }).components.length === 0,
      ),
    ).toHaveLength(0);
    clickAc.abort();
    await clickRun;

    // Part B: Telegram shared path — identical stale Card A cardSent progress &
    // armed key MUST be cleared so Card B syncs with its messageId and clicking
    // Card B's inline button is accepted instead of stripped as stale!
    const tgRefA = {
      tag: tagA,
      decisionId: cardA.decisionId,
      kind: "question",
      version: 1,
      stepIndex: 0,
      messageId: 9101,
    };
    const tgRefB = {
      tag: tagB,
      decisionId: cardB.decisionId,
      kind: "approval",
      version: 1,
      messageId: 9202,
      selectedCheckboxes: [],
    };
    const tgAdapter = new TelegramBotAdapter({
      bindingId: "imc_r7_p1_1_tg",
      botToken: VALID_TELEGRAM_TOKEN,
      remoteUserId: "888",
      initialState: { chat_id: "888", active_card_ref: tgRefA },
      initialPendingCard: cardA,
      logger: silentLogger(),
    });
    const tgRunner: PendingCardReplyRunner = {
      bindingId: "imc_r7_p1_1_tg",
      adapter: tgAdapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 3,
      pendingCard: cardA,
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
      pendingQuestionDelivery: walA,
      ownerExternalId: "888",
    };

    const tgOutcome = await reconcileQuestionCommitDiscrepancy(
      tgRunner,
      {
        teamHub: {
          listEnabledBindings: async () => [
            makeBinding({
              id: "imc_r7_p1_1_tg",
              provider: "telegram",
              credentials: { bot_token: VALID_TELEGRAM_TOKEN },
              config: { remote_user_id: "888" },
              another_me_room_id: "room_R1",
              outbound_room_id: "room_R1",
              outbound_room_seq: 5,
              outbound_room_epoch: 1,
              pending_card: cardB as unknown as Record<string, unknown>,
              adapter_state: {
                chat_id: "888",
                active_card_ref: tgRefB,
              },
            }),
          ],
          reportStatus: async () => true,
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        rememberHandledCard: () => {},
      },
      walA,
      "room_R1",
      { ok: false, reason: "conflict", status: 409 },
      undefined,
    );
    expect(tgOutcome).toBe("noop");
    expect(tgRunner.outboundProgress).toBeUndefined();
    expect(tgRunner.armedCardProgressKey).toBeUndefined();
    expect(tgRunner.pendingCard?.decisionId).toBe(cardB.decisionId);
    expect(isPendingCardSuperseded(tgRunner, cardB)).toBe(false);
    expect(tgAdapter.getPendingCardStatePatch(cardB)).toEqual({
      active_card_ref: tgRefB,
    });

    // Part C: Same-room watermark advance via applyReconciledBindingRoomUpdate
    // also cleans up covered Card A progress and armed key.
    const runnerAdvance: OutboundRunnerState = {
      bindingId: "imc_r7_p1_1_adv",
      adapter: discordAdapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 3,
      pendingCard: cardA,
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
    const updateRes = applyReconciledBindingRoomUpdate(
      runnerAdvance,
      makeBinding({
        id: "imc_r7_p1_1_adv",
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
    expect(updateRes.roomSwitched).toBe(false);
    expect(runnerAdvance.outboundSeq).toBe(5);
    expect(runnerAdvance.outboundProgress).toBeUndefined();
    expect(runnerAdvance.armedCardProgressKey).toBeUndefined();

    // Part D: A strictly newer local Card C (seq 7 > DB seq 5) MUST still
    // supersede DB's older Card B (seq 5) and never be wiped by stale reconcile!
    const cardC = makeApprovalCard("dec_r7_same_C", "room_R1", 7);
    const refC = {
      tag: channelCardDecisionTag(cardC.decisionId),
      decisionId: cardC.decisionId,
      kind: "approval",
      version: 1,
      messageId: "700000000000000303",
    };
    const runnerNewerLocal: PendingCardReplyRunner = {
      bindingId: "imc_r7_p1_1_newer",
      adapter: discordAdapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 5,
      pendingCard: cardC,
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
      pendingQuestionDelivery: walA,
      ownerExternalId: OWNER_ID,
    };
    expect(
      isPendingCardSupersededByOutboundProgress(runnerNewerLocal, cardB),
    ).toBe(true);
    await reconcileQuestionCommitDiscrepancy(
      runnerNewerLocal,
      {
        teamHub: {
          listEnabledBindings: async () => [
            makeBinding({
              id: "imc_r7_p1_1_newer",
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
          ],
          reportStatus: async () => true,
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        rememberHandledCard: () => {},
      },
      walA,
      "room_R1",
      { ok: false, reason: "conflict", status: 409 },
      undefined,
    );
    expect(runnerNewerLocal.pendingCard?.decisionId).toBe(cardC.decisionId);
    expect(runnerNewerLocal.outboundProgress?.roomSeq).toBe(7);
    expect(runnerNewerLocal.armedCardProgressKey).toBe(
      `room_R1:7:${cardC.decisionId}:1`,
    );
  });

  it("R7-P1-2: late seq=0 R1 listOutbound page arriving after room switch to R2/epoch=2 is discarded immediately without switching back or clearing Card B", async () => {
    const r2CardB = makeApprovalCard("dec_r7_r2_B", "room_R2", 1);
    const statusReports: InternalIMChannelStatusReport[] = [];
    const listOutboundCalls: Array<{
      afterSeq: number;
      roomIdAtCall: string | undefined;
    }> = [];
    const syncedCards: Array<PendingCardState | undefined> = [];

    let releaseFirstFetch!: (page: InternalIMChannelOutboundPage) => void;
    let firstFetchEnteredResolve!: () => void;
    const firstFetchEntered = new Promise<void>((resolve) => {
      firstFetchEnteredResolve = resolve;
    });

    const stubAdapter: ChannelAdapter = {
      provider: "discord",
      capabilities: {
        maxTextChars: 2000,
        supportsTyping: false,
        commitWatermarkAfterDelivery: true,
      },
      start: async () => undefined,
      sendText: async () => ({ ok: true }),
      syncPendingCard: (card) => {
        syncedCards.push(card);
      },
    };

    const controller = new AbortController();
    const runner: SupervisorDrainRunner = {
      bindingId: "imc_r7_p1_2",
      adapter: stubAdapter,
      controller,
      signal: controller.signal,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      strictEpochRequired: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
      initialOutboundSynced: false,
      drainQueued: false,
    };

    let fetchCount = 0;
    const drainPromise = runSupervisorDrainLoop(runner, {
      teamHub: {
        listEnabledBindings: async () => [],
        reportStatus: async (_id, report) => {
          statusReports.push(report);
          return true;
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async (_id, afterSeq) => {
          fetchCount += 1;
          listOutboundCalls.push({
            afterSeq,
            roomIdAtCall: runner.roomId,
          });
          if (fetchCount === 1) {
            firstFetchEnteredResolve();
            return new Promise<InternalIMChannelOutboundPage>((resolve) => {
              releaseFirstFetch = resolve;
            });
          }
          // Subsequent drain runs against R2 cleanly with no new events.
          return {
            room_id: "room_R2",
            another_me_actor_id: "bot_1",
            human_actor_id: "human_1",
            latest_room_seq: 1,
            has_more: false,
            items: [],
          };
        },
      },
      logger: silentLogger(),
      isStopped: () => false,
      isRevoked: () => false,
      confirmedBindingEpochs: new Map(),
      maxConfirmedEpochs: 64,
      syncRunnerConfirmedEpoch: () => {},
      reconcileBestEffort: () => {},
      setTypingBestEffort: () => {},
      scheduleRetry: () => {},
      onBindingRevoked: () => {},
      enqueueQuestionWalRecovery: () => {},
    });

    await firstFetchEntered;
    expect(listOutboundCalls[0]).toEqual({
      afterSeq: 0,
      roomIdAtCall: "room_R1",
    });

    // While seq=0 listOutbound for R1 is in flight, reconcile switches runner
    // to R2 (epoch=2) with active Card B!
    const switchRes = applyReconciledBindingRoomUpdate(
      runner,
      makeBinding({
        id: "imc_r7_p1_2",
        another_me_room_id: "room_R2",
        outbound_room_id: "room_R2",
        outbound_room_seq: 1,
        outbound_room_epoch: 2,
        pending_card: r2CardB as unknown as Record<string, unknown>,
      }),
    );
    expect(switchRes.roomSwitched).toBe(true);
    expect(runner.roomId).toBe("room_R2");
    expect(runner.outboundRoomEpoch).toBe(2);
    expect(runner.pendingCard?.decisionId).toBe(r2CardB.decisionId);
    syncedCards.length = 0;

    // Now the late seq=0 R1 page arrives!
    releaseFirstFetch({
      room_id: "room_R1",
      another_me_actor_id: "bot_1",
      human_actor_id: "human_1",
      latest_room_seq: 0,
      has_more: false,
      items: [],
    });

    await drainPromise;

    // ZERO cross-room switches back to R1, ZERO clear_pending_card, Card B intact!
    expect(statusReports).toHaveLength(0);
    expect(syncedCards).toHaveLength(0);
    expect(runner.roomId).toBe("room_R2");
    expect(runner.persistedOutboundRoomId).toBe("room_R2");
    expect(runner.outboundRoomEpoch).toBe(2);
    expect(runner.outboundSeq).toBe(1);
    expect(runner.pendingCard?.decisionId).toBe(r2CardB.decisionId);
    // Drain re-fetched cleanly against R2 (afterSeq=1).
    expect(listOutboundCalls).toEqual([
      { afterSeq: 0, roomIdAtCall: "room_R1" },
      { afterSeq: 1, roomIdAtCall: "room_R2" },
    ]);

    // Also verify end-to-end through ChannelSupervisor with non-empty late R1 items!
    let dbRoom = "room_R1";
    let dbSeq = 0;
    let dbEpoch = 1;
    let dbPendingCard: Record<string, unknown> | undefined;
    const supReports: InternalIMChannelStatusReport[] = [];
    const sentTexts: string[] = [];

    let releaseLateR1!: (page: InternalIMChannelOutboundPage) => void;
    let lateR1EnteredResolve!: () => void;
    const lateR1Entered = new Promise<void>((resolve) => {
      lateR1EnteredResolve = resolve;
    });
    let supListCalls = 0;

    const sup = new ChannelSupervisor({
      teamHub: {
        listEnabledBindings: async () => [
          makeBinding({
            id: "imc_r7_p1_2_sup",
            another_me_room_id: dbRoom,
            outbound_room_id: dbRoom,
            outbound_room_seq: dbSeq,
            outbound_room_epoch: dbEpoch,
            ...(dbPendingCard ? { pending_card: dbPendingCard } : {}),
          }),
        ],
        reportStatus: async (_id, report) => {
          supReports.push(report);
          if (report.outbound_room_id) dbRoom = report.outbound_room_id;
          if (report.clear_pending_card) dbPendingCard = undefined;
          return true;
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => {
          supListCalls += 1;
          if (supListCalls === 1) {
            lateR1EnteredResolve();
            return new Promise<InternalIMChannelOutboundPage>((resolve) => {
              releaseLateR1 = resolve;
            });
          }
          return {
            room_id: "room_R2",
            another_me_actor_id: "bot_1",
            human_actor_id: "human_1",
            latest_room_seq: 1,
            has_more: false,
            items: [],
          };
        },
      },
      logger: silentLogger(),
      createAdapter: () => ({
        provider: "discord",
        capabilities: {
          maxTextChars: 2000,
          supportsTyping: false,
          commitWatermarkAfterDelivery: true,
        },
        start: async () => undefined,
        sendText: async (msg) => {
          sentTexts.push(msg.text);
          return { ok: true };
        },
      }),
    });

    await sup.reconcile();
    await lateR1Entered;

    // DB moves to R2/epoch=2 with Card B and reconcile adopts it.
    dbRoom = "room_R2";
    dbSeq = 1;
    dbEpoch = 2;
    dbPendingCard = r2CardB as unknown as Record<string, unknown>;
    await sup.reconcile();

    // Late R1 seq=0 page with an old R1 message arrives!
    releaseLateR1({
      room_id: "room_R1",
      another_me_actor_id: "bot_1",
      human_actor_id: "human_1",
      latest_room_seq: 1,
      has_more: false,
      items: [
        {
          room_seq: 1,
          event_type: "message_created",
          message_id: "m_stale_r1",
          author_actor_id: "bot_1",
          author_kind: "agent",
          message_kind: "conversation",
          raw_message:
            "Stale R1 message that must never be sent or switch room",
        },
      ],
    });

    await vi.waitFor(() => {
      expect(supListCalls).toBeGreaterThanOrEqual(2);
    });
    expect(sentTexts).toHaveLength(0);
    expect(supReports).toHaveLength(0);
    expect(dbRoom).toBe("room_R2");
    expect(dbPendingCard?.decisionId).toBe(r2CardB.decisionId);
    await sup.stop();

    // Part C: ABA room epoch transition (R1/epoch 1 -> R2/epoch 2 -> R1/epoch 3)
    // during seq=0 listOutbound MUST also discard the stale epoch-1 R1 page.
    let abaRelease!: (page: InternalIMChannelOutboundPage) => void;
    let abaEnteredResolve!: () => void;
    const abaEntered = new Promise<void>((resolve) => {
      abaEnteredResolve = resolve;
    });
    let abaFetches = 0;
    const abaSent: string[] = [];
    const abaAc = new AbortController();
    const abaRunner: SupervisorDrainRunner = {
      bindingId: "imc_r7_p1_2_aba",
      adapter: {
        provider: "discord",
        capabilities: {
          maxTextChars: 2000,
          supportsTyping: false,
          commitWatermarkAfterDelivery: true,
        },
        start: async () => undefined,
        sendText: async (m) => {
          abaSent.push(m.text);
          return { ok: true };
        },
      },
      controller: abaAc,
      signal: abaAc.signal,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      strictEpochRequired: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
      initialOutboundSynced: false,
      drainQueued: false,
    };
    const abaDrain = runSupervisorDrainLoop(abaRunner, {
      teamHub: {
        listEnabledBindings: async () => [],
        reportStatus: async () => true,
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message" },
        }),
        listOutbound: async () => {
          abaFetches += 1;
          if (abaFetches === 1) {
            abaEnteredResolve();
            return new Promise<InternalIMChannelOutboundPage>((resolve) => {
              abaRelease = resolve;
            });
          }
          return {
            room_id: "room_R1",
            another_me_actor_id: "bot_1",
            human_actor_id: "human_1",
            latest_room_seq: 0,
            has_more: false,
            items: [],
          };
        },
      },
      logger: silentLogger(),
      isStopped: () => false,
      isRevoked: () => false,
      confirmedBindingEpochs: new Map(),
      maxConfirmedEpochs: 64,
      syncRunnerConfirmedEpoch: () => {},
      reconcileBestEffort: () => {},
      setTypingBestEffort: () => {},
      scheduleRetry: () => {},
      onBindingRevoked: () => {},
      enqueueQuestionWalRecovery: () => {},
    });
    await abaEntered;
    abaRunner.outboundRoomEpoch = 3;
    abaRelease({
      room_id: "room_R1",
      another_me_actor_id: "bot_1",
      human_actor_id: "human_1",
      latest_room_seq: 1,
      has_more: false,
      items: [
        {
          room_seq: 1,
          event_type: "message_created",
          message_id: "m_aba_stale",
          author_actor_id: "bot_1",
          author_kind: "agent",
          message_kind: "conversation",
          raw_message: "Stale epoch-1 R1 message",
        },
      ],
    });
    await abaDrain;
    expect(abaFetches).toBe(2);
    expect(abaSent).toHaveLength(0);
    expect(abaRunner.outboundRoomEpoch).toBe(3);
  });
});
