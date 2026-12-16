import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import type {
  AdapterRunContext,
  AdapterStatusWriteOutcome,
} from "../../src/channels/adapter.js";
import {
  deliverChannelEvent,
  parseOutboundEventProgress,
  type OutboundDeliveryContext,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery.js";
import { runConditionalAdapterStatusClear } from "../../src/channels/outbound-delivery-wal.js";
import { DiscordBotAdapter } from "../../src/channels/providers/discord/index.js";
import { buildAdapterStatusReport } from "../../src/channels/supervisor-room-state.js";
import type {
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";
import {
  BOT_ID,
  ControlledSocket,
  DM_CHANNEL_ID,
  OWNER_ID,
  VALID_DISCORD_TOKEN,
  requestUrl,
  silentLogger,
} from "./discord-round6-helpers.js";

describe("PR #1603 Codex Round 7 — Delivery Barrier & READY Status CAS (R7-P1-3, R7-P2-1)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
  });

  it("R7-P1-3: ordinary outbound messages (1-chunk and 2-chunk) and first-question cards never arm inFlightIntent before auth GET, disarm before short 429 sleep, and recover cleanly across cold restart", async () => {
    // Part A: Ordinary 2-chunk outbound message — verify:
    // 1. No inFlightIntent in DB during auth GET /active on chunk 0.
    // 2. Short 429 on chunk 0 disarms inFlightIntent BEFORE sleeping, and cold
    //    restart from mid-429-sleep DB snapshot delivers both chunks cleanly!
    // 3. After chunk 0 succeeds 200 OK, clean checkpoint { sentChunks: 1 } (no
    //    inFlightIntent) is persisted BEFORE chunk 1's auth GET!
    // 4. Short 429 on chunk 1 disarms back to { sentChunks: 1 } before sleeping,
    //    and cold restart skips chunk 0 (no duplicate!) and delivers chunk 1!
    let dbStateMsg: Record<string, unknown> = { dm_channel_id: DM_CHANNEL_ID };
    let dbSeqMsg = 0;
    const timelineMsg: string[] = [];
    let midSleepSnapshotChunk0: Record<string, unknown> | undefined;
    let midSleepSnapshotChunk1: Record<string, unknown> | undefined;
    let activeChecks = 0;
    let postAttempts = 0;

    const makeMsgAdapter = (
      initialState: Record<string, unknown>,
      onPost: (content: string) => Promise<Response>,
      onSleep?: () => Promise<void>,
    ) =>
      new DiscordBotAdapter({
        bindingId: "imc_r7_p1_3_msg",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState,
        maxInlineRateLimitWaitMs: 5_000,
        logger: silentLogger(),
        sleepImpl: async () => {
          if (onSleep) await onSleep();
        },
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

    const twoChunkText = `${"a".repeat(1900)}\n\n${"b".repeat(1900)}`;
    const msgEvent: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r7_two_chunk",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: twoChunkText,
    };

    const msgAdapter = makeMsgAdapter(
      dbStateMsg,
      async () => {
        postAttempts += 1;
        // Must have inFlightIntent armed right before every physical POST!
        const liveProg = parseOutboundEventProgress(
          dbStateMsg.outbound_progress,
        );
        expect(liveProg?.inFlightIntent).toBeDefined();
        timelineMsg.push(`post_${String(postAttempts)}`);
        if (postAttempts === 1 || postAttempts === 3) {
          return new Response(JSON.stringify({ retry_after: 0.05 }), {
            status: 429,
            headers: { "retry-after": "0.05" },
          });
        }
        return Response.json({ id: `dc_msg_${String(postAttempts)}` });
      },
      async () => {
        // Strictly during 429 inline sleep: DB MUST have NO inFlightIntent!
        const sleepProg = parseOutboundEventProgress(
          dbStateMsg.outbound_progress,
        );
        expect(sleepProg?.inFlightIntent).toBeUndefined();
        timelineMsg.push(
          `sleep_clean_sent_${String(sleepProg?.sentChunks ?? -1)}`,
        );
        if (sleepProg?.sentChunks === 0) {
          midSleepSnapshotChunk0 = structuredClone(dbStateMsg);
        } else if (sleepProg?.sentChunks === 1) {
          midSleepSnapshotChunk1 = structuredClone(dbStateMsg);
        }
      },
    );

    const msgRunner: OutboundRunnerState = {
      bindingId: "imc_r7_p1_3_msg",
      adapter: msgAdapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };

    const msgCtx: OutboundDeliveryContext = {
      teamHub: {
        listEnabledBindings: async () => [],
        verifyBindingActive: async () => {
          activeChecks += 1;
          // At EVERY auth GET /active (initial AND post-429 retry AND chunk 1),
          // DB MUST NOT have any inFlightIntent armed!
          const progAtAuth = parseOutboundEventProgress(
            dbStateMsg.outbound_progress,
          );
          expect(progAtAuth?.inFlightIntent).toBeUndefined();
          timelineMsg.push(
            `auth_${String(activeChecks)}_sent_${String(progAtAuth?.sentChunks ?? -1)}`,
          );
          return "active";
        },
        reportStatus: async (_id, report) => {
          if (report.outbound_room_seq !== undefined) {
            dbSeqMsg = report.outbound_room_seq;
          }
          if (report.adapter_state_patch) {
            dbStateMsg = { ...dbStateMsg, ...report.adapter_state_patch };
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

    expect(
      await deliverChannelEvent(msgRunner, msgEvent, msgCtx, "room_R1"),
    ).toBe(true);
    expect(dbSeqMsg).toBe(1);
    expect(postAttempts).toBe(4);
    expect(midSleepSnapshotChunk0).toBeDefined();
    expect(midSleepSnapshotChunk1).toBeDefined();
    expect(timelineMsg).toContain("sleep_clean_sent_0");
    expect(timelineMsg).toContain("sleep_clean_sent_1");

    // Verify cold restart from mid-429-sleep snapshot on chunk 0 recovers cleanly!
    const restartPosts0: string[] = [];
    let restartState0 = structuredClone(midSleepSnapshotChunk0!);
    let restartSeq0 = 0;
    const restartRunner0: OutboundRunnerState = {
      bindingId: "imc_r7_p1_3_msg",
      adapter: makeMsgAdapter(restartState0, async (content) => {
        restartPosts0.push(content);
        return Response.json({ id: `r0_${String(restartPosts0.length)}` });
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
        restartState0.outbound_progress,
      ),
    };
    const restartOk0 = await deliverChannelEvent(
      restartRunner0,
      msgEvent,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          verifyBindingActive: async () => "active",
          reportStatus: async (_id, report) => {
            if (report.outbound_room_seq !== undefined) {
              restartSeq0 = report.outbound_room_seq;
            }
            if (report.adapter_state_patch) {
              restartState0 = {
                ...restartState0,
                ...report.adapter_state_patch,
              };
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
    expect(restartOk0).toBe(true);
    expect(restartSeq0).toBe(1);
    expect(restartPosts0).toHaveLength(2);

    // Verify cold restart from mid-429-sleep snapshot on chunk 1 skips chunk 0
    // (ZERO duplicate chunk 0!) and delivers ONLY chunk 1!
    const restartPosts1: string[] = [];
    let restartState1 = structuredClone(midSleepSnapshotChunk1!);
    let restartSeq1 = 0;
    const restartRunner1: OutboundRunnerState = {
      bindingId: "imc_r7_p1_3_msg",
      adapter: makeMsgAdapter(restartState1, async (content) => {
        restartPosts1.push(content);
        return Response.json({ id: `r1_${String(restartPosts1.length)}` });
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
        restartState1.outbound_progress,
      ),
    };
    const restartOk1 = await deliverChannelEvent(
      restartRunner1,
      msgEvent,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          verifyBindingActive: async () => "active",
          reportStatus: async (_id, report) => {
            if (report.outbound_room_seq !== undefined) {
              restartSeq1 = report.outbound_room_seq;
            }
            if (report.adapter_state_patch) {
              restartState1 = {
                ...restartState1,
                ...report.adapter_state_patch,
              };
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
    expect(restartOk1).toBe(true);
    expect(restartSeq1).toBe(1);
    expect(restartPosts1).toHaveLength(1);
    expect(restartPosts1[0]).toContain("bbb");

    // Part B: First-question card (`sendCard`) — verify:
    // 1. No inFlightIntent during auth GET /active before card POST.
    // 2. Short 429 on card POST disarms inFlightIntent BEFORE sleeping.
    // 3. Cold restart from mid-429-sleep snapshot cleanly delivers first card
    //    and commits pending_card + active_card_ref without halting!
    let dbStateCard: Record<string, unknown> = { dm_channel_id: DM_CHANNEL_ID };
    let dbPendingCard: Record<string, unknown> | undefined;
    let dbSeqCard = 0;
    let cardMidSleepSnapshot: Record<string, unknown> | undefined;
    let cardPosts = 0;

    const firstQuestionEvent: InternalIMChannelOutboundEvent = {
      room_seq: 2,
      event_type: "message_created",
      message_id: "msg_r7_first_qcard",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      card: {
        decision_id: "dec_r7_first_qcard",
        kind: "question",
        status: "pending",
        version: 1,
        title: "Choose deployment target",
        decision_owner: { id: "human_1" },
        question: {
          questions: [
            {
              id: "q1",
              prompt: "Select environment",
              input: "radio",
              options: [
                { id: "opt_staging", label: "Staging" },
                { id: "opt_prod", label: "Production" },
              ],
            },
          ],
        },
      },
    };

    const cardAdapter = new DiscordBotAdapter({
      bindingId: "imc_r7_p1_3_card",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: dbStateCard,
      maxInlineRateLimitWaitMs: 5_000,
      logger: silentLogger(),
      sleepImpl: async () => {
        const sleepProg = parseOutboundEventProgress(
          dbStateCard.outbound_progress,
        );
        expect(sleepProg?.inFlightIntent).toBeUndefined();
        expect(sleepProg?.cardSent).toBe(false);
        cardMidSleepSnapshot = structuredClone(dbStateCard);
      },
      fetchImpl: async (input, init) => {
        const url = requestUrl(input);
        if (
          init?.method === "POST" &&
          url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
        ) {
          cardPosts += 1;
          const liveProg = parseOutboundEventProgress(
            dbStateCard.outbound_progress,
          );
          expect(liveProg?.inFlightIntent).toMatchObject({
            stage: "card",
            index: 0,
          });
          if (cardPosts === 1) {
            return new Response(JSON.stringify({ retry_after: 0.05 }), {
              status: 429,
              headers: { "retry-after": "0.05" },
            });
          }
          return Response.json({ id: "700000000000000999" });
        }
        return Response.json({ id: "unexpected" });
      },
    });

    const cardRunner: OutboundRunnerState = {
      bindingId: "imc_r7_p1_3_card",
      adapter: cardAdapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: undefined,
    };

    const cardDelivered = await deliverChannelEvent(
      cardRunner,
      firstQuestionEvent,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          verifyBindingActive: async () => {
            expect(
              parseOutboundEventProgress(dbStateCard.outbound_progress)
                ?.inFlightIntent,
            ).toBeUndefined();
            return "active";
          },
          reportStatus: async (_id, report) => {
            if (report.outbound_room_seq !== undefined) {
              dbSeqCard = report.outbound_room_seq;
            }
            if (report.pending_card) {
              dbPendingCard = report.pending_card;
            }
            if (report.adapter_state_patch) {
              dbStateCard = { ...dbStateCard, ...report.adapter_state_patch };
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
    expect(cardDelivered).toBe(true);
    expect(cardPosts).toBe(2);
    expect(dbSeqCard).toBe(2);
    expect(dbPendingCard?.decisionId).toBe("dec_r7_first_qcard");
    expect(cardMidSleepSnapshot).toBeDefined();

    // Cold restart from first-card mid-429-sleep snapshot MUST deliver cleanly!
    let restartCardState = structuredClone(cardMidSleepSnapshot!);
    let restartCardPending: Record<string, unknown> | undefined;
    let restartCardSeq = 1;
    let restartCardPosts = 0;
    const restartCardRunner: OutboundRunnerState = {
      bindingId: "imc_r7_p1_3_card",
      adapter: new DiscordBotAdapter({
        bindingId: "imc_r7_p1_3_card",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: restartCardState,
        logger: silentLogger(),
        fetchImpl: async () => {
          restartCardPosts += 1;
          return Response.json({ id: "700000000000001001" });
        },
      }),
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: undefined,
      outboundProgress: parseOutboundEventProgress(
        restartCardState.outbound_progress,
      ),
    };
    const restartCardOk = await deliverChannelEvent(
      restartCardRunner,
      firstQuestionEvent,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          verifyBindingActive: async () => "active",
          reportStatus: async (_id, report) => {
            if (report.outbound_room_seq !== undefined) {
              restartCardSeq = report.outbound_room_seq;
            }
            if (report.pending_card) {
              restartCardPending = report.pending_card;
            }
            if (report.adapter_state_patch) {
              restartCardState = {
                ...restartCardState,
                ...report.adapter_state_patch,
              };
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
    expect(restartCardOk).toBe(true);
    expect(restartCardPosts).toBe(1);
    expect(restartCardSeq).toBe(2);
    expect(restartCardPending?.decisionId).toBe("dec_r7_first_qcard");

    // Part C: Pre-auth GET 503/crash on first-question card writes ZERO
    // inFlightIntent to DB, and a cold restart delivers the card cleanly!
    let preAuthDb: Record<string, unknown> = { dm_channel_id: DM_CHANNEL_ID };
    let preAuthPosts = 0;
    const preAuthRunner: OutboundRunnerState = {
      bindingId: "imc_r7_p1_3_preauth",
      adapter: new DiscordBotAdapter({
        bindingId: "imc_r7_p1_3_preauth",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: preAuthDb,
        logger: silentLogger(),
        fetchImpl: async () => {
          preAuthPosts += 1;
          return Response.json({ id: "700000000000002002" });
        },
      }),
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: undefined,
    };
    const preAuthResult = await deliverChannelEvent(
      preAuthRunner,
      firstQuestionEvent,
      {
        teamHub: {
          listEnabledBindings: async () => [],
          verifyBindingActive: async () => "error",
          reportStatus: async (_id, report) => {
            if (report.adapter_state_patch) {
              preAuthDb = { ...preAuthDb, ...report.adapter_state_patch };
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
    expect(preAuthResult).toBe(false);
    expect(preAuthPosts).toBe(0);
    expect(preAuthDb.outbound_progress).toBeUndefined();
  });

  it("R7-P2-1: no-cooldown READY recovery initial write and 503 retry enforce exact expected status/error CAS and never overwrite newly written DISCORD_DM_BLOCKED", async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-16T12:00:00.000Z");
    vi.setSystemTime(baseMs);

    let dbStatus: "starting" | "connected" | "error" | "cooldown" = "starting";
    let dbErrorCode: string | undefined;
    let dbCooldownUntil: string | undefined;
    const connectedReports: InternalIMChannelStatusReport[] = [];
    let connectedCallCount = 0;

    // Exact SQL mirror of UpdateIMChannelRuntimeState runtime_clear_matched.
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
      bindingId: "imc_r7_p2_1",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      recoveryRetryBaseDelayMs: 500,
      recoveryRetryMaxDelayMs: 4_000,
      maxRecoveryTransientRetries: 4,
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ url: "wss://gateway.discord.gg" }),
      webSocketFactory: () => {
        queueMicrotask(() => sock.bootReady("sess_r7_p2_1"));
        return sock;
      },
    });

    const runner: OutboundRunnerState = {
      bindingId: "imc_r7_p2_1",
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

    // First READY write ran with strict expected starting/"" predicate and hit 503.
    expect(connectedReports).toHaveLength(1);
    expect(connectedReports[0]).toMatchObject({
      runtime_status: "connected",
      clear_error_code: true,
      clear_cooldown: true,
      conditional_runtime_clear: true,
      expected_runtime_status: "starting",
      expected_runtime_error_code: "",
      expected_cooldown_absent: true,
    });

    // Before the 503 retry fires, an outbound DM send hits 403/50007 and writes
    // DISCORD_DM_BLOCKED into TeamHub DB!
    dbStatus = "error";
    dbErrorCode = "DISCORD_DM_BLOCKED";
    dbCooldownUntil = undefined;

    // Advance timers so the 503 retry executes (and beyond, to prove no spin).
    await vi.advanceTimersByTimeAsync(5_000);

    // Retry carried exact expected_runtime_status="starting" & expected_runtime_error_code="",
    // was atomically rejected by SQL (runtimeCleared=false), and settled without wiping
    // DISCORD_DM_BLOCKED or issuing a follow-up clear!
    expect(connectedReports).toHaveLength(2);
    expect(connectedReports[1]).toMatchObject({
      conditional_runtime_clear: true,
      expected_runtime_status: "starting",
      expected_runtime_error_code: "",
      expected_cooldown_absent: true,
    });
    expect(dbStatus).toBe("error");
    expect(dbErrorCode).toBe("DISCORD_DM_BLOCKED");

    ac.abort();
    await runPromise;
    expect(vi.getTimerCount()).toBe(0);

    // Part B: DB starts with clearable DISCORD_NETWORK_ERROR -> follow-up exact
    // snapshot clear hits 503 -> during retry backoff DB transitions to
    // DISCORD_DM_BLOCKED -> 503 retry MUST reject and keep DISCORD_DM_BLOCKED!
    let db2Status: "starting" | "connected" | "error" | "cooldown" = "error";
    let db2ErrorCode: string | undefined = "DISCORD_NETWORK_ERROR";
    let db2ConnectedWrites = 0;
    const sock2 = new ControlledSocket();
    const adapter2 = new DiscordBotAdapter({
      bindingId: "imc_r7_p2_1b",
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      recoveryRetryBaseDelayMs: 500,
      recoveryRetryMaxDelayMs: 4_000,
      maxRecoveryTransientRetries: 4,
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ url: "wss://gateway.discord.gg" }),
      webSocketFactory: () => {
        queueMicrotask(() => sock2.bootReady("sess_r7_p2_1b"));
        return sock2;
      },
    });
    const runner2: OutboundRunnerState = {
      bindingId: "imc_r7_p2_1b",
      adapter: adapter2,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };
    const ac2 = new AbortController();
    const run2 = adapter2.start({
      signal: ac2.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: (update, sig) =>
        runConditionalAdapterStatusClear(runner2, update, {
          teamHub: { reportStatus: async () => true },
          signal: sig,
          buildReport: buildAdapterStatusReport,
          reportDetailed: async (
            _id,
            report,
          ): Promise<AdapterStatusWriteOutcome> => {
            if (report.runtime_status === "connected") {
              db2ConnectedWrites += 1;
              // Write #2 is the follow-up exact DISCORD_NETWORK_ERROR clear -> inject 503!
              if (db2ConnectedWrites === 2) {
                return { ok: false, reason: "uncertain", status: 503 };
              }
            }
            const statusOk =
              report.expected_runtime_status !== undefined
                ? db2Status === report.expected_runtime_status
                : db2Status !== "cooldown" && db2Status !== "error";
            const errOk =
              (db2ErrorCode ?? "") ===
              (report.expected_runtime_error_code ?? "");
            if (statusOk && errOk) {
              db2Status = "connected";
              db2ErrorCode = undefined;
              return {
                ok: true,
                runtimeCleared: true,
                runtimeState: { runtimeStatus: "connected" },
              };
            }
            return {
              ok: true,
              runtimeCleared: false,
              runtimeState: {
                runtimeStatus: db2Status,
                ...(db2ErrorCode ? { errorCode: db2ErrorCode } : {}),
              },
            };
          },
        }),
    });
    await vi.advanceTimersByTimeAsync(10);
    // Write 1 probed starting/"" (missed, got DISCORD_NETWORK_ERROR); write 2 hit 503.
    expect(db2ConnectedWrites).toBe(2);
    expect(db2ErrorCode).toBe("DISCORD_NETWORK_ERROR");

    // During 503 backoff, outbound DM fails with DISCORD_DM_BLOCKED!
    db2Status = "error";
    db2ErrorCode = "DISCORD_DM_BLOCKED";

    await vi.advanceTimersByTimeAsync(5_000);
    // Write 3 re-probed starting/"", received DISCORD_DM_BLOCKED, and stopped!
    expect(db2ConnectedWrites).toBe(3);
    expect(db2Status).toBe("error");
    expect(db2ErrorCode).toBe("DISCORD_DM_BLOCKED");

    ac2.abort();
    await run2;
    expect(vi.getTimerCount()).toBe(0);
  });
});
