import type {
  PendingApprovalCardState,
  PendingCardState,
  PendingQuestionCardState,
} from "@linger/service-kit/channel-bridge";
import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import { channelCardDecisionTag } from "../../src/channels/card-ref.js";
import {
  attachPendingCardOriginMeta,
  parsePendingQuestionDeliveryProgress,
  type PendingQuestionDeliveryProgress,
} from "../../src/channels/pending-card-codec.js";
import { handlePendingCardReply } from "../../src/channels/pending-card-reply.js";
import { reconcileQuestionCommitDiscrepancy } from "../../src/channels/pending-question-reconcile.js";
import {
  resumePendingQuestionDelivery,
  type PendingCardReplyContext,
  type PendingCardReplyRunner,
} from "../../src/channels/pending-question-wal.js";
import { DiscordBotAdapter } from "../../src/channels/providers/discord/index.js";
import { TelegramBotAdapter } from "../../src/channels/providers/telegram/index.js";
import {
  hasResumableDispatchingQuestionWal,
  hydrateInitialRunnerRoomState,
} from "../../src/channels/supervisor-room-state.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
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

function makeTwoStepQuestionCard(
  decisionId: string,
  q2Prompt = "Pick region",
  origin?: { readonly roomId: string; readonly roomSeq: number },
): PendingQuestionCardState {
  const base: PendingQuestionCardState = {
    kind: "question",
    decisionId,
    messageId: `msg_${decisionId}`,
    version: 1,
    title: "Deploy Options",
    currentIndex: 0,
    answers: {},
    questions: [
      {
        id: "q1",
        prompt: "Pick environment",
        input: "radio",
        options: [
          { id: "staging", label: "Staging" },
          { id: "prod", label: "Production" },
        ],
      },
      {
        id: "q2",
        prompt: q2Prompt,
        input: "radio",
        options: [
          { id: "us", label: "US" },
          { id: "eu", label: "EU" },
        ],
      },
    ],
  };
  return origin
    ? (attachPendingCardOriginMeta(base, origin) as PendingQuestionCardState)
    : base;
}

function makeApprovalCard(
  decisionId: string,
  origin?: { readonly roomId: string; readonly roomSeq: number },
): PendingApprovalCardState {
  const base: PendingApprovalCardState = {
    kind: "approval",
    decisionId,
    messageId: `msg_${decisionId}`,
    version: 1,
    title: "Approve Production Release",
    decisionKind: "approval",
  };
  return origin
    ? (attachPendingCardOriginMeta(base, origin) as PendingApprovalCardState)
    : base;
}

function makeBinding(
  overrides: Partial<InternalIMChannelBinding>,
): InternalIMChannelBinding {
  return {
    id: "imc_r6",
    tenant_id: "ten_1",
    account_id: "acc_1",
    human_actor_id: "human_1",
    provider: "discord",
    enabled: true,
    credentials: {},
    config: {},
    adapter_state: {},
    another_me_actor_id: "bot_1",
    another_me_room_id: "room_r1",
    outbound_room_id: "room_r1",
    outbound_room_seq: 1,
    outbound_room_epoch: 1,
    runtime_status: "connected",
    ...overrides,
  };
}

describe("PR #1603 Codex Round 6 — P1 closure (R6-P1-1, R6-P1-2, R6-P1-3)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
  });

  it("R6-P1-1a: single-chunk Q2 persists clean zero-chunk checkpoint before auth GET so cold restart during GET auto-resumes instead of suspending", async () => {
    const card = makeTwoStepQuestionCard("dec_r6_p1_1a", "Pick region");
    const dbAdapterState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
    };
    let dbPendingCard: Record<string, unknown> | undefined = structuredClone(
      card,
    ) as unknown as Record<string, unknown>;

    const trace: string[] = [];
    let postedMessages = 0;
    let walAtAuthGet: Record<string, unknown> | undefined;
    let crashDuringFirstGet = true;

    const makeAdapter = () =>
      new DiscordBotAdapter({
        bindingId: "imc_r6_p1_1a",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: { dm_channel_id: DM_CHANNEL_ID },
        logger: silentLogger(),
        fetchImpl: async (input) => {
          const url = requestUrl(input);
          if (url.includes(`/channels/${DM_CHANNEL_ID}/messages`)) {
            postedMessages += 1;
            const currentWal = parsePendingQuestionDeliveryProgress(
              dbAdapterState.pending_question_delivery,
            );
            trace.push(
              `POST_DISCORD_${String(postedMessages)}_inflight=${String(currentWal?.inFlightChunk ?? "none")}`,
            );
            return Response.json({
              id: `91000000000000000${String(postedMessages)}`,
              channel_id: DM_CHANNEL_ID,
              timestamp: "2026-12-16T10:00:00.000Z",
            });
          }
          return Response.json({});
        },
      });

    let skipZeroSendCleanupToSimulateCrash = true;
    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [],
      checkDecisionOpen: async () => "open",
      verifyBindingActive: async () => {
        const currentWal = parsePendingQuestionDeliveryProgress(
          dbAdapterState.pending_question_delivery,
        );
        trace.push(
          `GET_ACTIVE_sent=${String(currentWal?.sentChunks ?? "none")}_inflight=${String(currentWal?.inFlightChunk ?? "none")}_resume=${String(currentWal?.resumePending ?? false)}`,
        );
        if (crashDuringFirstGet) {
          walAtAuthGet = structuredClone(
            dbAdapterState.pending_question_delivery as Record<string, unknown>,
          );
          crashDuringFirstGet = false;
          return "error";
        }
        return "active";
      },
      reportStatus: async (id, report) =>
        (await teamHub.reportStatusDetailed!(id, report)).ok,
      reportStatusDetailed: async (
        _id,
        report,
      ): Promise<StatusReportOutcome> => {
        // Simulate abrupt process crash right during auth GET (before cleanup runs).
        if (
          skipZeroSendCleanupToSimulateCrash &&
          report.adapter_state_patch?.pending_question_delivery === null &&
          postedMessages === 0
        ) {
          skipZeroSendCleanupToSimulateCrash = false;
          return { ok: false, reason: "uncertain", status: 0 };
        }
        const rawWal = report.adapter_state_patch?.pending_question_delivery;
        if (rawWal && typeof rawWal === "object") {
          const parsed = parsePendingQuestionDeliveryProgress(rawWal);
          if (parsed) {
            trace.push(
              `PUT_WAL_phase=${parsed.phase}_sent=${String(parsed.sentChunks)}_inflight=${String(parsed.inFlightChunk ?? "none")}_resume=${String(parsed.resumePending ?? false)}`,
            );
          }
        }
        if (report.adapter_state_patch) {
          for (const [k, v] of Object.entries(report.adapter_state_patch)) {
            if (v === null) delete dbAdapterState[k];
            else dbAdapterState[k] = structuredClone(v);
          }
        }
        if (report.pending_card) {
          dbPendingCard = structuredClone(report.pending_card);
        }
        return { ok: true };
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message", room_id: "room_r6_1a" },
      }),
      listOutbound: async () => undefined,
    };

    const runner1: PendingCardReplyRunner = {
      bindingId: "imc_r6_p1_1a",
      adapter: makeAdapter(),
      roomId: "room_r6_1a",
      persistedOutboundRoomId: "room_r6_1a",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: card,
      pendingQuestionDelivery: undefined,
      ownerExternalId: OWNER_ID,
    };
    const ctx: PendingCardReplyContext = {
      teamHub,
      logger: silentLogger(),
      enforceOwnerMatch: true,
      rememberHandledCard: () => {},
      sendNotice: async () => {},
      setTypingBestEffort: () => {},
      onBindingRevoked: () => {},
    };

    await expect(
      handlePendingCardReply(
        runner1,
        ctx,
        "ix:r6:p1_1a",
        OWNER_ID,
        "1",
        undefined,
        true,
      ),
    ).rejects.toThrow(/no longer authorized/i);

    expect(postedMessages).toBe(0);
    // CRITICAL: Single-chunk WAL at auth GET MUST be clean resumable zero-chunk checkpoint!
    expect(walAtAuthGet).toMatchObject({
      phase: "dispatching_question",
      sentChunks: 0,
      resumePending: true,
      cardSent: false,
    });
    expect(walAtAuthGet?.inFlightChunk).toBeUndefined();
    expect(
      (dbAdapterState.pending_question_delivery as Record<string, unknown>)
        .inFlightChunk,
    ).toBeUndefined();

    // Process 2 cold-restarts from DB snapshot captured during GET:
    // MUST NOT set uncertainRestart and MUST auto-resume single-chunk Q2 cleanly!
    const restartedBinding = makeBinding({
      id: "imc_r6_p1_1a",
      another_me_room_id: "room_r6_1a",
      outbound_room_id: "room_r6_1a",
      adapter_state: structuredClone(dbAdapterState),
      pending_card: structuredClone(dbPendingCard),
    });
    const hydrated = hydrateInitialRunnerRoomState(restartedBinding);
    expect(hydrated.pendingQuestionDelivery?.uncertainRestart).toBeUndefined();
    expect(hydrated.pendingQuestionDelivery?.inFlightChunk).toBeUndefined();
    expect(hydrated.pendingQuestionDelivery?.sentChunks).toBe(0);
    expect(hydrated.pendingQuestionDelivery?.resumePending).toBe(true);

    const runner2: PendingCardReplyRunner = {
      bindingId: "imc_r6_p1_1a",
      adapter: makeAdapter(),
      roomId: hydrated.roomId,
      persistedOutboundRoomId: "room_r6_1a",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: hydrated.outboundSeq,
      pendingCard: hydrated.pendingCard,
      pendingQuestionDelivery: hydrated.pendingQuestionDelivery,
      ownerExternalId: OWNER_ID,
    };
    expect(hasResumableDispatchingQuestionWal(runner2)).toBe(true);

    trace.length = 0;
    const resumed = await resumePendingQuestionDelivery(runner2, ctx);
    expect(resumed).toBe("committed");
    expect(postedMessages).toBe(1);
    expect((dbPendingCard as { currentIndex?: number })?.currentIndex).toBe(1);
    expect(dbAdapterState.pending_question_delivery).toBeUndefined();

    // Verify exact ordering: GET_ACTIVE(inflight=none) -> PUT_WAL(inflight=0) -> POST_DISCORD_1(inflight=0)
    const armIdx = trace.findIndex((e) =>
      e.startsWith("PUT_WAL_phase=dispatching_question_sent=0_inflight=0"),
    );
    const postIdx = trace.indexOf("POST_DISCORD_1_inflight=0");
    expect(armIdx).toBeGreaterThan(0);
    expect(postIdx).toBe(armIdx + 1);
    expect(
      trace.slice(0, armIdx).every((e) => e.includes("inflight=none")),
    ).toBe(true);

    // Contrast: crash AFTER inFlightChunk=0 armed MUST still hydrate as uncertainRestart=true!
    const midFlightBinding = makeBinding({
      id: "imc_r6_p1_1a",
      another_me_room_id: "room_r6_1a",
      outbound_room_id: "room_r6_1a",
      adapter_state: {
        pending_question_delivery: {
          ...walAtAuthGet,
          inFlightChunk: 0,
          resumePending: undefined,
        },
      },
      pending_card: structuredClone(card) as unknown as Record<string, unknown>,
    });
    const hydratedMidFlight = hydrateInitialRunnerRoomState(midFlightBinding);
    expect(hydratedMidFlight.pendingQuestionDelivery?.uncertainRestart).toBe(
      true,
    );
  });

  it("R6-P1-1b: short HTTP 429 inline retry disarms inFlightChunk before sleeping and re-arms before retry POST, surviving cold crash during 429 sleep", async () => {
    const card = makeTwoStepQuestionCard("dec_r6_p1_1b", "Pick region");
    const dbAdapterState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
    };
    let dbPendingCard: Record<string, unknown> | undefined = structuredClone(
      card,
    ) as unknown as Record<string, unknown>;

    const trace: string[] = [];
    let postAttempt = 0;
    let walSnapshotDuring429Sleep: Record<string, unknown> | undefined;

    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r6_p1_1b",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      maxInlineRateLimitWaitMs: 5_000,
      logger: silentLogger(),
      sleepImpl: async (ms) => {
        walSnapshotDuring429Sleep = structuredClone(
          dbAdapterState.pending_question_delivery as Record<string, unknown>,
        );
        const parsed = parsePendingQuestionDeliveryProgress(
          walSnapshotDuring429Sleep,
        );
        trace.push(
          `SLEEP_429_${String(ms)}ms_inflight=${String(parsed?.inFlightChunk ?? "none")}_resume=${String(parsed?.resumePending ?? false)}`,
        );
      },
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.includes(`/channels/${DM_CHANNEL_ID}/messages`)) {
          postAttempt += 1;
          const parsed = parsePendingQuestionDeliveryProgress(
            dbAdapterState.pending_question_delivery,
          );
          trace.push(
            `POST_ATTEMPT_${String(postAttempt)}_inflight=${String(parsed?.inFlightChunk ?? "none")}`,
          );
          if (postAttempt === 1) {
            return Response.json(
              { message: "rate limited", retry_after: 0.2 },
              { status: 429 },
            );
          }
          return Response.json({
            id: "920000000000000002",
            channel_id: DM_CHANNEL_ID,
            timestamp: "2026-12-16T10:05:00.000Z",
          });
        }
        return Response.json({});
      },
    });

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [],
      checkDecisionOpen: async () => "open",
      verifyBindingActive: async () => {
        const parsed = parsePendingQuestionDeliveryProgress(
          dbAdapterState.pending_question_delivery,
        );
        trace.push(
          `GET_ACTIVE_inflight=${String(parsed?.inFlightChunk ?? "none")}_resume=${String(parsed?.resumePending ?? false)}`,
        );
        return "active";
      },
      reportStatus: async (id, report) =>
        (await teamHub.reportStatusDetailed!(id, report)).ok,
      reportStatusDetailed: async (
        _id,
        report,
      ): Promise<StatusReportOutcome> => {
        const rawWal = report.adapter_state_patch?.pending_question_delivery;
        if (rawWal && typeof rawWal === "object") {
          const parsed = parsePendingQuestionDeliveryProgress(rawWal);
          if (parsed) {
            trace.push(
              `PUT_WAL_phase=${parsed.phase}_sent=${String(parsed.sentChunks)}_inflight=${String(parsed.inFlightChunk ?? "none")}_resume=${String(parsed.resumePending ?? false)}`,
            );
          }
        }
        if (report.adapter_state_patch) {
          for (const [k, v] of Object.entries(report.adapter_state_patch)) {
            if (v === null) delete dbAdapterState[k];
            else dbAdapterState[k] = structuredClone(v);
          }
        }
        if (report.pending_card) {
          dbPendingCard = structuredClone(report.pending_card);
        }
        return { ok: true };
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message", room_id: "room_r6_1b" },
      }),
      listOutbound: async () => undefined,
    };

    const runner: PendingCardReplyRunner = {
      bindingId: "imc_r6_p1_1b",
      adapter,
      roomId: "room_r6_1b",
      persistedOutboundRoomId: "room_r6_1b",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: card,
      pendingQuestionDelivery: undefined,
      ownerExternalId: OWNER_ID,
    };
    const ctx: PendingCardReplyContext = {
      teamHub,
      logger: silentLogger(),
      enforceOwnerMatch: true,
      rememberHandledCard: () => {},
      sendNotice: async () => {},
      setTypingBestEffort: () => {},
      onBindingRevoked: () => {},
    };

    const res = await handlePendingCardReply(
      runner,
      ctx,
      "ix:r6:p1_1b",
      OWNER_ID,
      "1",
      undefined,
      true,
    );
    expect(res).toEqual({
      handled: true,
      patchPersisted: true,
      outcomeKind: "next_question",
    });
    expect(postAttempt).toBe(2);
    expect((dbPendingCard as { currentIndex?: number })?.currentIndex).toBe(1);
    expect(dbAdapterState.pending_question_delivery).toBeUndefined();

    // CRITICAL: During the 429 sleep wait, DB WAL MUST have inFlightChunk cleared & resumePending=true!
    expect(walSnapshotDuring429Sleep).toMatchObject({
      phase: "dispatching_question",
      sentChunks: 0,
      resumePending: true,
      cardSent: false,
    });
    expect(walSnapshotDuring429Sleep?.inFlightChunk).toBeUndefined();

    // Cold restart from the exact DB snapshot captured during 429 sleep MUST NOT fail closed!
    const hydratedDuringSleep = hydrateInitialRunnerRoomState(
      makeBinding({
        id: "imc_r6_p1_1b",
        another_me_room_id: "room_r6_1b",
        outbound_room_id: "room_r6_1b",
        adapter_state: {
          dm_channel_id: DM_CHANNEL_ID,
          pending_question_delivery: walSnapshotDuring429Sleep,
        },
        pending_card: structuredClone(card) as unknown as Record<
          string,
          unknown
        >,
      }),
    );
    expect(
      hydratedDuringSleep.pendingQuestionDelivery?.uncertainRestart,
    ).toBeUndefined();
    expect(
      hydratedDuringSleep.pendingQuestionDelivery?.inFlightChunk,
    ).toBeUndefined();
    expect(hydratedDuringSleep.pendingQuestionDelivery?.resumePending).toBe(
      true,
    );

    // Exact full arm -> 429 -> disarm -> sleep -> GET_ACTIVE(clean) -> re-arm -> retry POST sequence:
    const sleepIdx = trace.findIndex((e) => e.startsWith("SLEEP_429_"));
    const post1Idx = trace.indexOf("POST_ATTEMPT_1_inflight=0");
    const post2Idx = trace.indexOf("POST_ATTEMPT_2_inflight=0");
    expect(post1Idx).toBeGreaterThan(0);
    expect(sleepIdx).toBeGreaterThan(post1Idx);
    expect(post2Idx).toBeGreaterThan(sleepIdx);
    expect(trace[sleepIdx]).toContain("inflight=none_resume=true");
    // Between sleep and retry POST 2, GET_ACTIVE saw clean checkpoint and then PUT_WAL re-armed inflight=0!
    const betweenSleepAndPost2 = trace.slice(sleepIdx + 1, post2Idx);
    expect(
      betweenSleepAndPost2.some((e) =>
        e.startsWith("GET_ACTIVE_inflight=none_resume=true"),
      ),
    ).toBe(true);
    expect(betweenSleepAndPost2.at(-1)).toBe(
      "PUT_WAL_phase=dispatching_question_sent=0_inflight=0_resume=false",
    );
  });

  it("R6-P1-2: reconcile adopting Card B syncs authoritative active_card_ref BEFORE activating B so neither Discord nor Telegram removes valid Card B buttons", async () => {
    const cardA = makeTwoStepQuestionCard("dec_r6_A", "Q2 prompt", {
      roomId: "room_r6_2",
      roomSeq: 1,
    });
    const cardB = makeApprovalCard("dec_r6_B", {
      roomId: "room_r6_2",
      roomSeq: 2,
    });
    const tagB = channelCardDecisionTag(cardB.decisionId);

    const walA: PendingQuestionDeliveryProgress = {
      phase: "sent_question",
      decisionId: cardA.decisionId,
      version: 1,
      stepIndex: 1,
      questionIndex: 1,
      sourceExternalId: "ext_r6_A",
      sentChunks: 0,
      cardSent: true,
      roomId: "room_r6_2",
      roomSeq: 1,
      nextState: {
        ...cardA,
        currentIndex: 1,
        answers: { q1: "staging" },
      },
    };

    // --- Part A: Discord ---
    const discordMsgBId = "990000000000000055";
    const discordRefB = {
      tag: tagB,
      decisionId: cardB.decisionId,
      kind: "approval",
      version: 1,
      messageId: discordMsgBId,
      selectedCheckboxes: [],
    };
    const discordPatches: Array<{ url: string; body: unknown }> = [];
    const discordFollowups: string[] = [];
    const discordCardActions: Array<{
      decisionId: string;
      answerText: string;
    }> = [];
    const discordSocket = new ControlledSocket();
    const discordAdapter = new DiscordBotAdapter({
      bindingId: "imc_r6_p1_2_dc",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: {
          tag: channelCardDecisionTag(cardA.decisionId),
          decisionId: cardA.decisionId,
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: "990000000000000011",
          selectedCheckboxes: [],
        },
      },
      initialPendingCard: cardA,
      logger: silentLogger(),
      webSocketFactory: () => {
        queueMicrotask(() => discordSocket.bootReady("sess_r6_p1_2"));
        return discordSocket;
      },
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/gateway/bot")) {
          return Response.json({ url: "wss://gateway.discord.gg" });
        }
        if (method === "PATCH" && url.includes("/messages/")) {
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          discordPatches.push({
            url,
            body: JSON.parse(rawBody),
          });
          return Response.json({ id: discordMsgBId });
        }
        if (method === "POST" && url.includes("/webhooks/")) {
          const rawBody = typeof init?.body === "string" ? init.body : "{}";
          const parsed = JSON.parse(rawBody) as {
            content?: string;
          };
          if (parsed.content) discordFollowups.push(parsed.content);
          return Response.json({ id: "followup_1" });
        }
        return new Response(null, { status: 204 });
      },
    });

    const discordRunner: PendingCardReplyRunner = {
      bindingId: "imc_r6_p1_2_dc",
      adapter: discordAdapter,
      roomId: "room_r6_2",
      persistedOutboundRoomId: "room_r6_2",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: cardA,
      pendingQuestionDelivery: walA,
      ownerExternalId: OWNER_ID,
    };

    const discordReconcileRes = await reconcileQuestionCommitDiscrepancy(
      discordRunner,
      {
        teamHub: {
          listEnabledBindings: async () => [
            makeBinding({
              id: "imc_r6_p1_2_dc",
              provider: "discord",
              another_me_room_id: "room_r6_2",
              outbound_room_id: "room_r6_2",
              outbound_room_seq: 2,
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
      "room_r6_2",
      { ok: false, reason: "conflict", status: 409 },
      undefined,
    );
    expect(discordReconcileRes).toBe("noop");
    expect(discordRunner.pendingCard?.decisionId).toBe(cardB.decisionId);
    expect(discordAdapter.getPendingCardStatePatch(cardB)).toEqual({
      active_card_ref: discordRefB,
    });

    const dcAc = new AbortController();
    const dcRun = discordAdapter.start({
      signal: dcAc.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: async () => ({ ok: true, runtimeCleared: true }),
      onCardAction: async (action) => {
        discordCardActions.push({
          decisionId: action.decisionId,
          answerText: action.answerText,
        });
        return "submitted";
      },
    });
    await vi.waitFor(() =>
      expect(discordSocket.sent.length).toBeGreaterThan(0),
    );
    discordSocket.emit({
      op: 0,
      s: 2,
      t: "INTERACTION_CREATE",
      d: {
        id: "ix_cardB_valid",
        token: "tok_cardB_valid",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        user: { id: OWNER_ID },
        message: { id: discordMsgBId, channel_id: DM_CHANNEL_ID },
        data: { custom_id: `ap:${tagB}:1:1`, component_type: 2 },
      },
    });
    await vi.waitFor(() => expect(discordCardActions).toHaveLength(1));
    expect(discordCardActions[0]).toEqual({
      decisionId: cardB.decisionId,
      answerText: "1",
    });
    // Valid Card B buttons MUST NOT be stripped as stale!
    expect(
      discordPatches.some(
        (p) =>
          p.url.includes(`/messages/${discordMsgBId}`) &&
          Array.isArray((p.body as { components?: unknown[] }).components) &&
          (p.body as { components?: unknown[] }).components?.length === 0 &&
          discordFollowups.some((f) => f.includes("no longer active")),
      ),
    ).toBe(false);
    expect(discordFollowups.some((f) => f.includes("no longer active"))).toBe(
      false,
    );
    dcAc.abort();
    await dcRun;

    // --- Part B: Telegram ---
    const tgMsgBId = 7702;
    const tgRefB = {
      tag: tagB,
      decisionId: cardB.decisionId,
      kind: "approval",
      version: 1,
      messageId: tgMsgBId,
      selectedCheckboxes: [],
    };
    const tgEditMarkups: Array<{
      message_id?: number;
      reply_markup?: unknown;
    }> = [];
    const tgAnswers: Array<{ text?: string }> = [];
    const tgCardActions: Array<{ decisionId: string; answerText: string }> = [];
    let tgPoll = 0;

    const tgAdapter = new TelegramBotAdapter({
      bindingId: "imc_r6_p1_2_tg",
      botToken: VALID_TELEGRAM_TOKEN,
      botId: "123456789",
      remoteUserId: "777",
      initialState: {
        chat_id: "777",
        active_card_ref: {
          tag: channelCardDecisionTag(cardA.decisionId),
          decisionId: cardA.decisionId,
          kind: "question",
          version: 1,
          stepIndex: 0,
          messageId: 7701,
          selectedCheckboxes: [],
        },
      },
      initialPendingCard: cardA,
      logger: silentLogger(),
      sleepImpl: async () => undefined,
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        const method = url.split("/").pop() ?? "";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        if (method === "getUpdates") {
          tgPoll += 1;
          if (tgPoll === 1) {
            return Response.json({
              ok: true,
              result: [
                {
                  update_id: 9901,
                  callback_query: {
                    id: "cbq_cardB_valid",
                    from: { id: 777, first_name: "Alice" },
                    message: {
                      message_id: tgMsgBId,
                      chat: { id: 777, type: "private" },
                    },
                    data: `ap:${tagB}:1:1`,
                  },
                },
              ],
            });
          }
          return await new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("Aborted", "AbortError"));
            });
          });
        }
        if (method === "editMessageReplyMarkup") {
          tgEditMarkups.push({
            message_id: body.message_id as number | undefined,
            reply_markup: body.reply_markup,
          });
          return Response.json({ ok: true, result: true });
        }
        if (method === "answerCallbackQuery") {
          tgAnswers.push({ text: body.text as string | undefined });
          return Response.json({ ok: true, result: true });
        }
        return Response.json({ ok: true, result: true });
      },
    });

    const tgRunner: PendingCardReplyRunner = {
      bindingId: "imc_r6_p1_2_tg",
      adapter: tgAdapter,
      roomId: "room_r6_2",
      persistedOutboundRoomId: "room_r6_2",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: cardA,
      pendingQuestionDelivery: walA,
      ownerExternalId: "777",
    };

    const tgReconcileRes = await reconcileQuestionCommitDiscrepancy(
      tgRunner,
      {
        teamHub: {
          listEnabledBindings: async () => [
            makeBinding({
              id: "imc_r6_p1_2_tg",
              provider: "telegram",
              another_me_room_id: "room_r6_2",
              outbound_room_id: "room_r6_2",
              outbound_room_seq: 2,
              outbound_room_epoch: 1,
              pending_card: cardB as unknown as Record<string, unknown>,
              adapter_state: {
                chat_id: "777",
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
      "room_r6_2",
      { ok: false, reason: "conflict", status: 409 },
      undefined,
    );
    expect(tgReconcileRes).toBe("noop");
    expect(tgRunner.pendingCard?.decisionId).toBe(cardB.decisionId);
    expect(tgAdapter.getPendingCardStatePatch(cardB)).toEqual({
      active_card_ref: tgRefB,
    });

    const tgAc = new AbortController();
    const tgRun = tgAdapter.start({
      signal: tgAc.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onCardAction: async (action) => {
        tgCardActions.push({
          decisionId: action.decisionId,
          answerText: action.answerText,
        });
        return "submitted";
      },
    });
    await vi.waitFor(() => expect(tgCardActions).toHaveLength(1));
    expect(tgCardActions[0]).toEqual({
      decisionId: cardB.decisionId,
      answerText: "1",
    });
    // Telegram MUST NOT treat valid Card B as stale or remove its inline buttons!
    expect(tgAnswers.some((a) => a.text?.includes("no longer active"))).toBe(
      false,
    );
    expect(
      tgEditMarkups.some(
        (m) =>
          m.message_id === tgMsgBId &&
          tgAnswers.some((a) => a.text?.includes("no longer active")),
      ),
    ).toBe(false);
    tgAc.abort();
    await tgRun;
  });

  it("R6-P1-3: reconcile atomically switches R1 -> R2 without leaving hybrid R2/epoch + R1/Q1 state, and stale R1 404 cleanup cannot borrow R2 CAS to revert room or clear Card B", async () => {
    const r1Q1 = makeTwoStepQuestionCard("dec_r1_q1", "R1 Q2", {
      roomId: "room_R1",
      roomSeq: 3,
    });
    const r2CardB = makeApprovalCard("dec_r2_B", {
      roomId: "room_R2",
      roomSeq: 1,
    });
    const r2TagB = channelCardDecisionTag(r2CardB.decisionId);
    const r2RefB = {
      tag: r2TagB,
      decisionId: r2CardB.decisionId,
      kind: "approval",
      version: 1,
      messageId: "990000000000000202",
      selectedCheckboxes: [],
    };
    const r1Wal: PendingQuestionDeliveryProgress = {
      phase: "sent_question",
      decisionId: r1Q1.decisionId,
      version: 1,
      stepIndex: 1,
      questionIndex: 1,
      sourceExternalId: "ix:r1:q1",
      sentChunks: 0,
      cardSent: true,
      roomId: "room_R1",
      roomSeq: 3,
      nextState: {
        ...r1Q1,
        currentIndex: 1,
        answers: { q1: "staging" },
      },
    };

    // Part A: Reconcile adopting R2/epoch=2 MUST atomically clear R1/Q1, R1 progress,
    // R1 transition, R1 WAL, and switch adapter + runner to R2/Card B + active_card_ref B!
    const adapterA = new DiscordBotAdapter({
      bindingId: "imc_r6_p1_3a",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      initialPendingCard: r1Q1,
      logger: silentLogger(),
    });
    const runnerA: PendingCardReplyRunner = {
      bindingId: "imc_r6_p1_3a",
      adapter: adapterA,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 3,
      pendingCard: r1Q1,
      outboundProgress: {
        roomId: "room_R1",
        roomSeq: 3,
        sentChunks: 0,
        cardSent: true,
        cardPersisted: true,
        sentHtmlAttachments: 0,
        sentDocuments: 0,
      },
      pendingCardTransition: {
        roomId: "room_R1",
        roomSeq: 3,
        decisionId: r1Q1.decisionId,
        version: 1,
        cardKind: "question",
        stepIndex: 0,
      },
      pendingQuestionDelivery: r1Wal,
      ownerExternalId: OWNER_ID,
    };

    const recOutcome = await reconcileQuestionCommitDiscrepancy(
      runnerA,
      {
        teamHub: {
          listEnabledBindings: async () => [
            makeBinding({
              id: "imc_r6_p1_3a",
              another_me_room_id: "room_R2",
              outbound_room_id: "room_R2",
              outbound_room_seq: 1,
              outbound_room_epoch: 2,
              pending_card: r2CardB as unknown as Record<string, unknown>,
              adapter_state: {
                dm_channel_id: DM_CHANNEL_ID,
                active_card_ref: r2RefB,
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
      r1Wal,
      "room_R1",
      { ok: false, reason: "conflict", status: 409 },
      undefined,
    );
    expect(recOutcome).toBe("noop");
    expect(runnerA.roomId).toBe("room_R2");
    expect(runnerA.persistedOutboundRoomId).toBe("room_R2");
    expect(runnerA.outboundRoomEpoch).toBe(2);
    expect(runnerA.outboundSeq).toBe(1);
    expect(runnerA.pendingCard?.decisionId).toBe(r2CardB.decisionId);
    expect(runnerA.pendingQuestionDelivery).toBeUndefined();
    expect(runnerA.outboundProgress).toBeUndefined();
    expect(runnerA.pendingCardTransition).toBeUndefined();
    expect(adapterA.getPendingCardStatePatch(r2CardB)).toEqual({
      active_card_ref: r2RefB,
    });

    // Part B: Stale R1/Q1 404 cleanup racing with an R1 -> R2 room switch during
    // checkDecisionOpen MUST NOT emit a cross-room status write or clear Card B!
    const statusReportsB: InternalIMChannelStatusReport[] = [];
    let dbRoom = "room_R2";
    let dbEpoch = 2;
    let dbCard: PendingCardState | undefined = r2CardB;

    const runnerB: PendingCardReplyRunner = {
      bindingId: "imc_r6_p1_3b",
      adapter: new DiscordBotAdapter({
        bindingId: "imc_r6_p1_3b",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: { dm_channel_id: DM_CHANNEL_ID },
        initialPendingCard: r1Q1,
        logger: silentLogger(),
      }),
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 3,
      pendingCard: r1Q1,
      pendingQuestionDelivery: undefined,
      ownerExternalId: OWNER_ID,
    };

    const resConcurrent = await handlePendingCardReply(
      runnerB,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          checkDecisionOpen: async () => {
            // While R1/Q1 decision check is in flight, runner switches to R2/epoch=2/Card B!
            runnerB.roomId = "room_R2";
            runnerB.persistedOutboundRoomId = "room_R2";
            runnerB.outboundRoomEpoch = 2;
            runnerB.pendingCard = r2CardB;
            return "closed";
          },
          reportStatus: async (_id, report) => {
            statusReportsB.push(report);
            return true;
          },
          ingestInbound: async () => ({
            ok: true,
            value: { accepted: true, kind: "message" },
          }),
          listOutbound: async () => undefined,
        },
        logger: silentLogger(),
        enforceOwnerMatch: true,
        rememberHandledCard: () => {},
        sendNotice: async () => {},
        setTypingBestEffort: () => {},
        onBindingRevoked: () => {},
      },
      "ix:r1:404_concurrent",
      OWNER_ID,
      "1",
      undefined,
      true,
    );
    expect(resConcurrent.handled).toBe(false);
    expect(statusReportsB).toHaveLength(0);
    expect(runnerB.pendingCard?.decisionId).toBe(r2CardB.decisionId);

    // Part C: Even if runner locally still believes it is in R1/epoch=1 (DB already
    // switched to R2/epoch=2/Card B remotely), R1/Q1 404 cleanup MUST carry pinned
    // origin CAS (`expected_outbound_room_id: "room_R1"`, `expected_outbound_room_epoch: 1`)
    // and NEVER synthesize a cross-room switch from R2 back to R1!
    const statusReportsC: InternalIMChannelStatusReport[] = [];
    const runnerC: PendingCardReplyRunner = {
      bindingId: "imc_r6_p1_3c",
      adapter: new DiscordBotAdapter({
        bindingId: "imc_r6_p1_3c",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: { dm_channel_id: DM_CHANNEL_ID },
        initialPendingCard: r1Q1,
        logger: silentLogger(),
      }),
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 3,
      pendingCard: r1Q1,
      pendingQuestionDelivery: undefined,
      ownerExternalId: OWNER_ID,
    };

    await handlePendingCardReply(
      runnerC,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          checkDecisionOpen: async () => "closed",
          reportStatus: async (_id, report) => {
            statusReportsC.push(report);
            // Strict SQL CAS simulation:
            if (
              (report.expected_outbound_room_id !== undefined &&
                report.expected_outbound_room_id !== dbRoom) ||
              (report.expected_outbound_room_epoch !== undefined &&
                report.expected_outbound_room_epoch !== dbEpoch)
            ) {
              return false;
            }
            if (report.outbound_room_id && report.outbound_room_id !== dbRoom) {
              if (report.clear_pending_card_decision_id) return false;
              dbRoom = report.outbound_room_id;
              dbEpoch += 1;
              dbCard = undefined;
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
        enforceOwnerMatch: true,
        rememberHandledCard: () => {},
        sendNotice: async () => {},
        setTypingBestEffort: () => {},
        onBindingRevoked: () => {},
      },
      "ix:r1:404_remote_r2",
      OWNER_ID,
      "1",
      undefined,
      true,
    );
    expect(statusReportsC).toHaveLength(1);
    expect(statusReportsC[0]).toMatchObject({
      outbound_room_id: "room_R1",
      expected_outbound_room_id: "room_R1",
      expected_outbound_room_epoch: 1,
      clear_pending_card: true,
      clear_pending_card_decision_id: r1Q1.decisionId,
    });
    expect(dbRoom).toBe("room_R2");
    expect(dbEpoch).toBe(2);
    expect(dbCard?.decisionId).toBe(r2CardB.decisionId);
  });
});
