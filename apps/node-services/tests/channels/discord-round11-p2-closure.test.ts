import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import { channelCardDecisionTag } from "../../src/channels/card-ref.js";
import {
  deliverChannelEvent,
  parseOutboundEventProgress,
  type OutboundDeliveryContext,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery.js";
import { syncRecoveredActiveCardRefToAdapter } from "../../src/channels/outbound-delivery-helpers.js";
import { OutboundIntentRecoveryLedger } from "../../src/channels/outbound-intent-ledger.js";
import {
  listOutboundIntentLedgerEntryFiles,
  resolveOutboundIntentLedgerDir,
} from "../../src/channels/outbound-intent-ledger-store.js";
import { DiscordBotAdapter } from "../../src/channels/providers/discord/index.js";
import { TelegramBotAdapter } from "../../src/channels/providers/telegram/index.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelOutboundEvent,
} from "../../src/channels/teamhub-client.js";
import {
  BOT_ID,
  ControlledSocket,
  DM_CHANNEL_ID,
  OWNER_ID,
  VALID_DISCORD_TOKEN,
  silentLogger,
} from "./discord-round6-helpers.js";
import {
  acceptInbound,
  applyStrictCardIntentCas,
  createStrictDb,
  deferred,
  makeApprovalCardEvent,
  makeBindingFromDb,
  makeDiscordAdapterForBinding,
} from "./discord-round11-helpers.js";

describe("PR #1603 Codex Round 11 — P2 Tag Recovery & Sync Barriers (R11-P2-1..3)", () => {
  const tempDirs: string[] = [];

  function makeTempLedgerPath(
    filename = "outbound-intent-ledger.json",
  ): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-r11-p2-ledger-"));
    tempDirs.push(dir);
    return path.join(dir, filename);
  }

  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("R11-P2-1: card 2xx backfill persistent 503 across cold restart preserves/recomputes deterministic tag, syncs recovered active_card_ref back to Discord & Telegram adapters, and keeps valid buttons clickable without stripping", async () => {
    const ledgerPath = makeTempLedgerPath("r11-p2-1-card-tag.json");
    const bindingId = "imc_r11_p2_1";
    const decisionId = "dec_r11_p2_1_live";
    const expectedTag = channelCardDecisionTag(decisionId);
    const discordCardMsgId = "dc_card_msg_r11_p2_1";
    const db = createStrictDb();
    const cardEvent = makeApprovalCardEvent(1, decisionId);

    const firstBackfill503 = deferred();
    let cardTok1: string | undefined;
    let statusOutage = true;
    let cardPosts = 0;
    const ephemeralFollowups: Array<Record<string, unknown>> = [];
    const submittedAnswers: Array<{ decisionId: string; answerText: string }> =
      [];
    let proc2Sock: ControlledSocket | undefined;

    const makeTeamHub = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
      verifyBindingActive: async () => "active",
      checkDecisionOpen: async () => "open",
      reportStatus: async (_id, report) =>
        applyStrictCardIntentCas(db, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !cardTok1) {
          cardTok1 = incomingProg.inFlightIntent.intentId;
          return applyStrictCardIntentCas(db, report);
        }
        if (
          cardTok1 &&
          report.expected_outbound_intent_id === cardTok1 &&
          statusOutage
        ) {
          firstBackfill503.resolve();
          return { ok: false, reason: "uncertain", status: 503 };
        }
        return applyStrictCardIntentCas(db, report);
      },
      ingestInbound: acceptInbound,
      decideCard: async (_id, decId, req) => {
        submittedAnswers.push({
          decisionId: decId,
          answerText: req.decision ?? "",
        });
        return "ok";
      },
      listOutbound: async (_id, afterSeq) => ({
        room_id: db.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [cardEvent] : [],
      }),
    });

    // Process 1: sends card 2xx -> post_commit hits persistent 503 across stop()!
    const sup1 = new ChannelSupervisor({
      teamHub: makeTeamHub(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPath,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async () => {
            cardPosts += 1;
            return Response.json({ id: discordCardMsgId });
          },
        }),
    });
    expect(await sup1.reconcile()).toBe(1);
    await firstBackfill503.promise;
    await sup1.stop();

    expect(cardPosts).toBe(1);
    const entryFiles = listOutboundIntentLedgerEntryFiles(ledgerPath);
    expect(entryFiles).toHaveLength(1);
    const entryFilePath = path.join(
      resolveOutboundIntentLedgerDir(ledgerPath),
      entryFiles[0]!,
    );
    const rawDisk = readFileSync(entryFilePath, "utf8");
    expect(rawDisk).not.toContain(VALID_DISCORD_TOKEN);
    const parsedDisk = JSON.parse(rawDisk) as {
      version: number;
      entry: {
        confirmedProgress: {
          cardStatePatch?: { active_card_ref?: Record<string, unknown> };
        };
      };
    };
    expect(
      parsedDisk.entry.confirmedProgress.cardStatePatch?.active_card_ref,
    ).toMatchObject({
      tag: expectedTag,
      decisionId,
      kind: "approval",
      version: 1,
      messageId: discordCardMsgId,
    });

    // Also simulate a legacy handoff entry on disk that had `tag` stripped —
    // cold-start load MUST deterministically recompute `tag` from `decisionId`!
    const withoutTag = structuredClone(parsedDisk);
    delete withoutTag.entry.confirmedProgress.cardStatePatch!.active_card_ref!
      .tag;
    writeFileSync(entryFilePath, `${JSON.stringify(withoutTag, null, 2)}\n`, {
      mode: 0o600,
    });

    // Process 2 cold-starts while TeamHub STILL returns 503 during initial
    // pre-flush (so DiscordBotAdapter boots with NO active_card_ref in initialState!).
    const sup2 = new ChannelSupervisor({
      teamHub: makeTeamHub(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPath,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onSocket: (sock) => {
            proc2Sock = sock;
          },
          onPost: async () => {
            cardPosts += 1;
            return Response.json({ id: "dc_must_not_duplicate" });
          },
          onFollowup: async (body) => {
            ephemeralFollowups.push(body);
            return Response.json({ id: "dc_followup_r11" });
          },
        }),
    });
    expect(await sup2.reconcile()).toBe(1);

    // TeamHub recovers -> Process 2 replays checkpoint, backfills pending_card +
    // active_card_ref (with recomputed tag + messageId), and syncs adapter!
    statusOutage = false;
    sup2.wakeRoom(db.roomId);
    await vi.waitFor(() => {
      expect(db.roomSeq).toBe(1);
      expect(db.pendingCard?.decisionId).toBe(decisionId);
    });
    expect(cardPosts).toBe(1);
    expect(listOutboundIntentLedgerEntryFiles(ledgerPath)).toHaveLength(0);
    expect(db.adapterState.active_card_ref).toMatchObject({
      tag: expectedTag,
      decisionId,
      messageId: discordCardMsgId,
    });

    // User clicks Approve button on original Discord card message -> MUST match
    // and submit decision answer cleanly without stripping buttons!
    expect(proc2Sock).toBeDefined();
    proc2Sock!.emit({
      op: 0,
      s: 2,
      t: "INTERACTION_CREATE",
      d: {
        id: "ix_r11_p2_1",
        application_id: BOT_ID,
        token: "ix_tok_r11_p2_1",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        channel: { id: DM_CHANNEL_ID, type: 1 },
        user: { id: OWNER_ID, username: "owner" },
        message: { id: discordCardMsgId, channel_id: DM_CHANNEL_ID },
        data: {
          custom_id: `ap:${expectedTag}:1:1`,
          component_type: 2,
        },
      },
    });
    await vi.waitFor(() => {
      expect(submittedAnswers).toEqual([{ decisionId, answerText: "approve" }]);
    });
    // Must NOT emit the stale-card ephemeral notice ("This prompt is no longer active.").
    expect(ephemeralFollowups).toEqual([]);
    await sup2.stop();

    // Part B: Verify Telegram adapter also recovers deterministic tag + numeric
    // messageId via syncRecoveredActiveCardRefToAdapter after cold-start backfill.
    const tgAdapter = new TelegramBotAdapter({
      bindingId: "imc_tg_r11_p2_1",
      botToken: "123456:ABCDEF_valid_telegram_token_1234567890",
      remoteUserId: "999",
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ ok: true, result: [] }),
    });
    const tgCard = {
      kind: "approval" as const,
      decisionId,
      decisionKind: "runtime_permission",
      version: 1,
      title: "Deploy release?",
      summary: "Confirm rollout",
    };
    const tgRunner: OutboundRunnerState = {
      bindingId: "imc_tg_r11_p2_1",
      adapter: tgAdapter,
      roomId: "room_R1",
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: tgCard,
    };
    // Initially adapter has no messageId for tgCard.
    tgAdapter.syncPendingCard(tgCard);
    expect(tgAdapter.getPendingCardStatePatch(tgCard)).toBeUndefined();
    // Sync recovered active_card_ref (even missing `tag`) -> deterministic tag + messageId restored!
    syncRecoveredActiveCardRefToAdapter(tgRunner, tgCard, {
      decisionId,
      kind: "approval",
      version: 1,
      messageId: 4242,
    });
    expect(tgAdapter.getPendingCardStatePatch(tgCard)).toMatchObject({
      active_card_ref: {
        tag: expectedTag,
        decisionId,
        kind: "approval",
        version: 1,
        messageId: 4242,
      },
    });
  });

  it("R11-P2-2: zero-await synchronous final barrier blocks starting any new runner when stop() or setPaused(true) runs in the microtask/sync window right before runner instantiation", async () => {
    const bindingIdA = "imc_r11_p2_2_stop";
    const dbA = createStrictDb();
    let startedAdaptersA = 0;

    // Part A: stop() invoked synchronously from the final post-snapshot point
    // (including inside createAdapter / microtask right after listEnabledBindings).
    const snapshotGateA = deferred();
    const teamHubA: ChannelsTeamHubClient = {
      listEnabledBindings: async () => {
        await snapshotGateA.promise;
        return [makeBindingFromDb(bindingIdA, dbA)];
      },
      verifyBindingActive: async () => "active",
      reportStatus: async () => true,
      ingestInbound: acceptInbound,
      listOutbound: async () => ({
        room_id: dbA.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 0,
        has_more: false,
        items: [],
      }),
    };

    const supA = new ChannelSupervisor({
      teamHub: teamHubA,
      logger: silentLogger(),
      createAdapter: (binding) => {
        // Trigger stop() right before #startRunner runs — sync final barrier
        // MUST reject starting the runner!
        void supA.stop();
        const adapter = makeDiscordAdapterForBinding(binding, {});
        const origStart = adapter.start.bind(adapter);
        adapter.start = (ctx) => {
          startedAdaptersA += 1;
          return origStart(ctx);
        };
        return adapter;
      },
    });
    const recA = supA.reconcile();
    snapshotGateA.resolve();
    expect(await recA).toBe(0);
    expect(supA.activeCount()).toBe(0);
    expect(startedAdaptersA).toBe(0);
    await supA.stop();

    // Part B: setPaused(true) fires in the microtask immediately after
    // listEnabledBindings resolves (before any runner starts) AND synchronously
    // inside createAdapter -> ZERO runners started!
    const bindingIdB = "imc_r11_p2_2_pause";
    const dbB = createStrictDb();
    let startedAdaptersB = 0;
    const snapshotGateB = deferred();
    const teamHubB: ChannelsTeamHubClient = {
      listEnabledBindings: async () => {
        await snapshotGateB.promise;
        return [makeBindingFromDb(bindingIdB, dbB)];
      },
      verifyBindingActive: async () => "active",
      reportStatus: async () => true,
      ingestInbound: acceptInbound,
      listOutbound: async () => ({
        room_id: dbB.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 0,
        has_more: false,
        items: [],
      }),
    };

    const supB = new ChannelSupervisor({
      teamHub: teamHubB,
      logger: silentLogger(),
      createAdapter: (binding) => {
        const adapter = makeDiscordAdapterForBinding(binding, {});
        const origStart = adapter.start.bind(adapter);
        adapter.start = (ctx) => {
          startedAdaptersB += 1;
          return origStart(ctx);
        };
        return adapter;
      },
    });
    const recB = supB.reconcile();
    snapshotGateB.resolve();
    // Queue setPaused(true) in the exact microtask turn right as listEnabledBindings resolves!
    queueMicrotask(() => {
      supB.setPaused(true);
    });
    expect(await recB).toBe(0);
    expect(supB.activeCount()).toBe(0);
    expect(startedAdaptersB).toBe(0);

    // Also verify setPaused(true) firing synchronously during createAdapter!
    const supB2 = new ChannelSupervisor({
      teamHub: {
        ...teamHubB,
        listEnabledBindings: async () => [makeBindingFromDb(bindingIdB, dbB)],
      },
      logger: silentLogger(),
      createAdapter: (binding) => {
        supB2.setPaused(true);
        const adapter = makeDiscordAdapterForBinding(binding, {});
        const origStart = adapter.start.bind(adapter);
        adapter.start = (ctx) => {
          startedAdaptersB += 1;
          return origStart(ctx);
        };
        return adapter;
      },
    });
    expect(await supB2.reconcile()).toBe(0);
    expect(supB2.activeCount()).toBe(0);
    expect(startedAdaptersB).toBe(0);
    await supB.stop();
    await supB2.stop();
  });

  it("R11-P2-3: long cooldown synced during auth GET, WAL arming (with 503 ledger fallback), short-429 sleep, or media upload is intercepted synchronously immediately before fetch() with ZERO POSTs and clean intent CAS revoke", async () => {
    const baseEvent: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r11_p2_3",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Must never POST while synced cooldown is active",
    };

    // Part A: Cooldown synced while waiting on `verifyBindingActive` (GET /active).
    {
      const db = createStrictDb();
      let postCalls = 0;
      let walArmCalls = 0;
      const nowMs = Date.now();
      const syncedUntilMs = nowMs + 60_000;
      const adapter = new DiscordBotAdapter({
        bindingId: "imc_r11_p2_3a",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: { dm_channel_id: DM_CHANNEL_ID },
        logger: silentLogger(),
        nowMs: () => nowMs,
        fetchImpl: async () => {
          postCalls += 1;
          return Response.json({ id: "dc_should_not_post" });
        },
      });
      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [
          makeBindingFromDb("imc_r11_p2_3a", db),
        ],
        verifyBindingActive: async () => {
          // Sync long cooldown while auth GET is in flight!
          adapter.syncRateLimitUntil(syncedUntilMs);
          return "active";
        },
        reportStatus: async (_id, report) =>
          applyStrictCardIntentCas(db, report).ok,
        reportStatusDetailed: async (_id, report) => {
          if (
            parseOutboundEventProgress(
              report.adapter_state_patch?.outbound_progress,
            )?.inFlightIntent
          ) {
            walArmCalls += 1;
          }
          return applyStrictCardIntentCas(db, report);
        },
        ingestInbound: acceptInbound,
        listOutbound: async () => ({
          room_id: db.roomId,
          another_me_actor_id: "bot_1",
          human_actor_id: "human_1",
          latest_room_seq: 1,
          has_more: false,
          items: [baseEvent],
        }),
      };
      const runner: OutboundRunnerState = {
        bindingId: "imc_r11_p2_3a",
        adapter,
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
        teamHub,
        logger: silentLogger(),
        setTypingBestEffort: () => undefined,
      };
      expect(await deliverChannelEvent(runner, baseEvent, ctx, "room_R1")).toBe(
        false,
      );
      expect(postCalls).toBe(0);
      expect(walArmCalls).toBe(0);
      expect(db.runtimeStatus).toBe("cooldown");
      expect(db.runtimeErrorCode).toBe("DISCORD_RATE_LIMITED");
    }

    // Part B: Cooldown synced while waiting on `beforePhysicalSend` (WAL arming!)
    // AND revoke hits 503 -> ZERO POSTs + original tok1 recorded into atomic
    // OutboundIntentRecoveryLedger handoff file + cleanly CAS-revoked on recovery!
    {
      const ledgerPath = makeTempLedgerPath("r11-p2-3b-wal-cooldown.json");
      const ledger = new OutboundIntentRecoveryLedger({
        persistPath: ledgerPath,
        logger: silentLogger(),
      });
      const db = createStrictDb();
      let postCalls = 0;
      let armedTok1: string | undefined;
      let revokeOutage = true;
      let revokeCasCalls = 0;
      const nowMs = Date.now();
      const syncedUntilMs = nowMs + 60_000;
      const adapter = new DiscordBotAdapter({
        bindingId: "imc_r11_p2_3b",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: { dm_channel_id: DM_CHANNEL_ID },
        logger: silentLogger(),
        nowMs: () => nowMs,
        fetchImpl: async () => {
          postCalls += 1;
          return Response.json({ id: "dc_should_not_post_b" });
        },
      });
      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [
          makeBindingFromDb("imc_r11_p2_3b", db),
        ],
        verifyBindingActive: async () => "active",
        reportStatus: async (_id, report) =>
          applyStrictCardIntentCas(db, report).ok,
        reportStatusDetailed: async (_id, report) => {
          const incomingProg = parseOutboundEventProgress(
            report.adapter_state_patch?.outbound_progress,
          );
          if (incomingProg?.inFlightIntent && !armedTok1) {
            armedTok1 = incomingProg.inFlightIntent.intentId;
            const res = applyStrictCardIntentCas(db, report);
            // Cooldown sync lands right while WAL arming returns!
            adapter.syncRateLimitUntil(syncedUntilMs);
            return res;
          }
          if (armedTok1 && report.expected_outbound_intent_id === armedTok1) {
            revokeCasCalls += 1;
            if (revokeOutage) {
              return { ok: false, reason: "uncertain", status: 503 };
            }
          }
          return applyStrictCardIntentCas(db, report);
        },
        ingestInbound: acceptInbound,
        listOutbound: async () => ({
          room_id: db.roomId,
          another_me_actor_id: "bot_1",
          human_actor_id: "human_1",
          latest_room_seq: 1,
          has_more: false,
          items: [baseEvent],
        }),
      };
      const runner: OutboundRunnerState = {
        bindingId: "imc_r11_p2_3b",
        adapter,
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
        teamHub,
        logger: silentLogger(),
        setTypingBestEffort: () => undefined,
        intentLedger: ledger,
      };

      expect(await deliverChannelEvent(runner, baseEvent, ctx, "room_R1")).toBe(
        false,
      );
      expect(postCalls).toBe(0);
      expect(armedTok1).toBeTruthy();
      expect(revokeCasCalls).toBe(1);
      // Because revoke hit 503, original tok1 was durably saved to ledger dir!
      expect(listOutboundIntentLedgerEntryFiles(ledgerPath)).toHaveLength(1);
      expect(
        parseOutboundEventProgress(db.adapterState.outbound_progress)
          ?.ambiguousDelivery,
      ).toBeUndefined();

      // TeamHub recovers -> ledger settles zero_post_revoke with original tok1 CAS!
      revokeOutage = false;
      await ledger.flushAll({ teamHub, logger: silentLogger() });
      expect(listOutboundIntentLedgerEntryFiles(ledgerPath)).toHaveLength(0);
      expect(
        parseOutboundEventProgress(db.adapterState.outbound_progress)
          ?.inFlightIntent,
      ).toBeUndefined();
      expect(db.runtimeStatus).toBe("cooldown");
      expect(db.runtimeErrorCode).toBe("DISCORD_RATE_LIMITED");
    }

    // Part C: Cooldown synced during short-429 inline retry sleep -> ZERO
    // second Discord POST and ZERO second WAL re-arm!
    {
      const db = createStrictDb();
      let postCalls = 0;
      let authCalls = 0;
      let walArmCalls = 0;
      const nowMs = Date.now();
      const syncedUntilMs = nowMs + 60_000;
      const adapter = new DiscordBotAdapter({
        bindingId: "imc_r11_p2_3c",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: { dm_channel_id: DM_CHANNEL_ID },
        logger: silentLogger(),
        nowMs: () => nowMs,
        sleepImpl: async () => {
          // Long cooldown synced while sleeping for short 1s 429 retry!
          adapter.syncRateLimitUntil(syncedUntilMs);
        },
        fetchImpl: async () => {
          postCalls += 1;
          return new Response(
            JSON.stringify({ message: "short rate limit", retry_after: 1 }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        },
      });
      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [
          makeBindingFromDb("imc_r11_p2_3c", db),
        ],
        verifyBindingActive: async () => {
          authCalls += 1;
          return "active";
        },
        reportStatus: async (_id, report) =>
          applyStrictCardIntentCas(db, report).ok,
        reportStatusDetailed: async (_id, report) => {
          if (
            parseOutboundEventProgress(
              report.adapter_state_patch?.outbound_progress,
            )?.inFlightIntent
          ) {
            walArmCalls += 1;
          }
          return applyStrictCardIntentCas(db, report);
        },
        ingestInbound: acceptInbound,
        listOutbound: async () => ({
          room_id: db.roomId,
          another_me_actor_id: "bot_1",
          human_actor_id: "human_1",
          latest_room_seq: 1,
          has_more: false,
          items: [baseEvent],
        }),
      };
      const runner: OutboundRunnerState = {
        bindingId: "imc_r11_p2_3c",
        adapter,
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
        teamHub,
        logger: silentLogger(),
        setTypingBestEffort: () => undefined,
      };
      expect(await deliverChannelEvent(runner, baseEvent, ctx, "room_R1")).toBe(
        false,
      );
      expect(postCalls).toBe(1);
      expect(authCalls).toBe(2); // outer executeOutboundSendWithRetry + attempt 0 rest call; NO attempt 1 auth!
      expect(walArmCalls).toBe(1);
      expect(
        parseOutboundEventProgress(db.adapterState.outbound_progress)
          ?.inFlightIntent,
      ).toBeUndefined();
      expect(db.runtimeStatus).toBe("cooldown");
      expect(db.runtimeErrorCode).toBe("DISCORD_RATE_LIMITED");
    }

    // Part D: Cooldown synced during multipart media upload `beforePhysicalSend`
    // -> ZERO media POSTs and clean CAS revoke of the armed media intent!
    {
      const db = createStrictDb();
      let mediaPostCalls = 0;
      let armedMediaTok: string | undefined;
      const nowMs = Date.now();
      const syncedUntilMs = nowMs + 60_000;
      const htmlEvent: InternalIMChannelOutboundEvent = {
        room_seq: 1,
        event_type: "message_created",
        message_id: "msg_r11_p2_3d",
        author_actor_id: "bot_1",
        author_kind: "agent",
        message_kind: "conversation",
        raw_message:
          "```html\n<!doctype html><html><body><p>Hello</p></body></html>\n```",
      };
      const adapter = new DiscordBotAdapter({
        bindingId: "imc_r11_p2_3d",
        botToken: VALID_DISCORD_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: { dm_channel_id: DM_CHANNEL_ID },
        logger: silentLogger(),
        nowMs: () => nowMs,
        fetchImpl: async (_input, init) => {
          if (init?.body instanceof FormData) {
            mediaPostCalls += 1;
            return Response.json({ id: "dc_should_not_post_media" });
          }
          return Response.json({ id: "dc_text_ok" });
        },
      });
      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [
          makeBindingFromDb("imc_r11_p2_3d", db),
        ],
        verifyBindingActive: async () => "active",
        reportStatus: async (_id, report) =>
          applyStrictCardIntentCas(db, report).ok,
        reportStatusDetailed: async (_id, report) => {
          const incomingProg = parseOutboundEventProgress(
            report.adapter_state_patch?.outbound_progress,
          );
          if (incomingProg?.inFlightIntent?.stage === "html_attachment") {
            armedMediaTok = incomingProg.inFlightIntent.intentId;
            const res = applyStrictCardIntentCas(db, report);
            adapter.syncRateLimitUntil(syncedUntilMs);
            return res;
          }
          return applyStrictCardIntentCas(db, report);
        },
        ingestInbound: acceptInbound,
        listOutbound: async () => ({
          room_id: db.roomId,
          another_me_actor_id: "bot_1",
          human_actor_id: "human_1",
          latest_room_seq: 1,
          has_more: false,
          items: [htmlEvent],
        }),
      };
      const runner: OutboundRunnerState = {
        bindingId: "imc_r11_p2_3d",
        adapter,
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
        teamHub,
        logger: silentLogger(),
        setTypingBestEffort: () => undefined,
      };
      expect(await deliverChannelEvent(runner, htmlEvent, ctx, "room_R1")).toBe(
        false,
      );
      expect(armedMediaTok).toBeTruthy();
      expect(mediaPostCalls).toBe(0);
      expect(
        parseOutboundEventProgress(db.adapterState.outbound_progress)
          ?.inFlightIntent,
      ).toBeUndefined();
      expect(db.runtimeStatus).toBe("cooldown");
      expect(db.runtimeErrorCode).toBe("DISCORD_RATE_LIMITED");
    }
  });
});
