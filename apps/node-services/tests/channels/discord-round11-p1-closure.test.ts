import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import { parseOutboundEventProgress } from "../../src/channels/outbound-delivery.js";
import { OutboundIntentRecoveryLedger } from "../../src/channels/outbound-intent-ledger.js";
import {
  listOutboundIntentLedgerEntryFiles,
  loadOutboundIntentLedgerFile,
  resolveOutboundIntentLedgerDir,
} from "../../src/channels/outbound-intent-ledger-store.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";
import {
  DM_CHANNEL_ID,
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
  replaceDbIntentId,
} from "./discord-round11-helpers.js";

describe("PR #1603 Codex Round 11 — P1 Ownership Invariants (R11-P1-1..3)", () => {
  const tempDirs: string[] = [];

  function makeTempLedgerPath(
    filename = "outbound-intent-ledger.json",
  ): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-r11-p1-ledger-"));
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

  it("R11-P1-1: persists foreign_watch (and needs_readback) to credential-free 0600 handoff file so cold restart while tok2 is live stays strictly read-only and NEVER writes ambiguousDelivery with tok2 CAS", async () => {
    const ledgerPath = makeTempLedgerPath("r11-p1-1-foreign-watch.json");
    const bindingId = "imc_r11_p1_1";
    const db = createStrictDb();
    const foreignTok2 = "intent_foreign_owner_tok2_cold";
    const event: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r11_p1_1",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Must never corrupt tok2 across cold restart",
    };

    const armCommitted = deferred();
    const releaseArm = deferred();
    let tok1: string | undefined;
    let outage = true;
    let saw409 = false;
    let foreignLive = false;
    const writesWhileForeignLive: InternalIMChannelStatusReport[] = [];
    let posts = 0;

    const makeTeamHub = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => {
        if (foreignLive) writesWhileForeignLive.push(report);
        return applyStrictCardIntentCas(db, report).ok;
      },
      reportStatusDetailed: async (_id, report) => {
        if (
          foreignLive &&
          (report.expected_outbound_intent_id === foreignTok2 ||
            (saw409 &&
              (report.adapter_state_patch?.outbound_progress !== undefined ||
                report.runtime_error_code !== undefined)))
        ) {
          writesWhileForeignLive.push(report);
        }
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tok1) {
          const res = applyStrictCardIntentCas(db, report);
          tok1 = incomingProg.inFlightIntent.intentId;
          armCommitted.resolve();
          await releaseArm.promise;
          return res;
        }
        if (tok1 && report.expected_outbound_intent_id === tok1) {
          if (outage) {
            return { ok: false, reason: "uncertain", status: 503 };
          }
          const res = applyStrictCardIntentCas(db, report);
          if (!res.ok && res.reason === "conflict") {
            saw409 = true;
          }
          return res;
        }
        return applyStrictCardIntentCas(db, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: async (_id, afterSeq) => ({
        room_id: db.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [event] : [],
      }),
    });

    // Process 1: arm tok1 -> pause/revoke hits 503 -> another writer installs tok2 ->
    // Process 1 hits 409, enters foreign_watch, and persists foreign_watch to disk!
    const sup1 = new ChannelSupervisor({
      teamHub: makeTeamHub(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPath,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async () => {
            posts += 1;
            return Response.json({ id: `dc_r11_p1_1_${String(posts)}` });
          },
        }),
    });
    expect(await sup1.reconcile()).toBe(1);
    await armCommitted.promise;
    sup1.setPaused(true);
    releaseArm.resolve();
    await new Promise((r) => setTimeout(r, 60));

    replaceDbIntentId(db, foreignTok2);
    outage = false;
    foreignLive = true;
    sup1.setPaused(false);
    await vi.waitFor(() => {
      expect(saw409).toBe(true);
    });
    await new Promise((r) => setTimeout(r, 50));

    // Verify credential-free 0600 per-entry handoff file contains foreign_watch for tok2!
    const entryFiles = listOutboundIntentLedgerEntryFiles(ledgerPath);
    expect(entryFiles).toHaveLength(1);
    const entryFilePath = path.join(
      resolveOutboundIntentLedgerDir(ledgerPath),
      entryFiles[0]!,
    );
    if (process.platform !== "win32") {
      expect(statSync(entryFilePath).mode & 0o777).toBe(0o600);
    }
    const rawOnDisk = readFileSync(entryFilePath, "utf8");
    expect(rawOnDisk).not.toContain(VALID_DISCORD_TOKEN);
    expect(loadOutboundIntentLedgerFile(ledgerPath)).toEqual([
      expect.objectContaining({
        kind: "foreign_watch",
        bindingId,
        roomId: "room_R1",
        roomEpoch: 1,
        observedIntentId: foreignTok2,
      }),
    ]);

    // Cold-stop Process 1 while tok2 is STILL live in DB!
    await sup1.stop();
    expect(listOutboundIntentLedgerEntryFiles(ledgerPath)).toHaveLength(1);
    expect(writesWhileForeignLive).toEqual([]);

    // Brand-new Process 2 cold-starts while tok2 is STILL live in DB!
    const sup2 = new ChannelSupervisor({
      teamHub: makeTeamHub(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 10,
      intentLedgerPath: ledgerPath,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async () => {
            posts += 1;
            return Response.json({ id: `dc_r11_p1_1_${String(posts)}` });
          },
        }),
    });
    expect(await sup2.reconcile()).toBe(1);
    sup2.wakeRoom("room_R1");
    await new Promise((r) => setTimeout(r, 60));
    sup2.wakeRoom("room_R1");
    await new Promise((r) => setTimeout(r, 60));

    // CRITICAL INVARIANT: Process 2 MUST NOT promote tok2 to ambiguousDelivery
    // or write ANY CAS against tok2 across cold restart and repeated wakes!
    expect(writesWhileForeignLive).toEqual([]);
    expect(posts).toBe(0);
    expect(db.runtimeErrorCode).toBeUndefined();
    const dbProgWhileWatching = parseOutboundEventProgress(
      db.adapterState.outbound_progress,
    );
    expect(dbProgWhileWatching?.inFlightIntent?.intentId).toBe(foreignTok2);
    expect(dbProgWhileWatching?.ambiguousDelivery).toBeUndefined();
    expect(listOutboundIntentLedgerEntryFiles(ledgerPath)).toHaveLength(1);

    // Foreign owner settles tok2 -> Process 2 clears foreign_watch (deletes
    // handoff file) and delivers cleanly!
    foreignLive = false;
    db.adapterState = { dm_channel_id: DM_CHANNEL_ID };
    sup2.wakeRoom("room_R1");
    await vi.waitFor(() => {
      expect(db.roomSeq).toBe(1);
      expect(posts).toBe(1);
    });
    expect(listOutboundIntentLedgerEntryFiles(ledgerPath)).toHaveLength(0);
    expect(db.runtimeErrorCode).toBeUndefined();
    await sup2.stop();
  });

  it("R11-P1-2: old-epoch pre-flush 409 and room switch isolate new-epoch tok2 into persisted foreign_watch without ever clearing new-room watch or writing ambiguousDelivery", async () => {
    const r2Event: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r11_p1_2_r2",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Room R2 message after foreign tok2 clears",
    };

    // Part A: Cold start with stale R1/epoch-1 pending_write (tok1) on disk
    // while DB already switched to (room_R2, epoch 2) with foreign tok2!
    const ledgerPathA = makeTempLedgerPath("r11-p1-2a-old-epoch.json");
    const bindingIdA = "imc_r11_p1_2a";
    const staleTok1A = "intent_old_epoch1_tok1";
    const newEpochTok2A = "intent_new_epoch2_foreign_tok2";

    // Seed disk handoff with stale R1/epoch-1 pending_write.
    const seedLedger = new OutboundIntentRecoveryLedger({
      persistPath: ledgerPathA,
      logger: silentLogger(),
    });
    seedLedger.recordPending({
      kind: "zero_post_revoke",
      bindingId: bindingIdA,
      intentId: staleTok1A,
      roomId: "room_R1",
      roomSeq: 1,
      roomEpoch: 1,
      confirmedProgress: {
        roomId: "room_R1",
        roomSeq: 1,
        sentChunks: 0,
        cardSent: false,
        cardPersisted: false,
        sentHtmlAttachments: 0,
        sentDocuments: 0,
      },
    });
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathA)).toHaveLength(1);

    const dbA = createStrictDb({
      roomId: "room_R2",
      roomSeq: 0,
      roomEpoch: 2,
      adapterState: {
        dm_channel_id: DM_CHANNEL_ID,
        outbound_progress: {
          roomId: "room_R2",
          roomSeq: 1,
          sentChunks: 0,
          cardSent: false,
          cardPersisted: false,
          sentHtmlAttachments: 0,
          sentDocuments: 0,
          inFlightIntent: {
            intentId: newEpochTok2A,
            stage: "chunk",
            index: 0,
            roomId: "room_R2",
            roomSeq: 1,
            roomEpoch: 2,
          },
        },
      },
    });

    let sawOldEpoch409A = false;
    let foreignLiveA = true;
    const writesAgainstTok2A: InternalIMChannelStatusReport[] = [];
    let postsA = 0;

    const teamHubA: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdA, dbA)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => {
        if (
          foreignLiveA &&
          report.expected_outbound_intent_id === newEpochTok2A
        ) {
          writesAgainstTok2A.push(report);
        }
        return applyStrictCardIntentCas(dbA, report).ok;
      },
      reportStatusDetailed: async (_id, report) => {
        if (
          foreignLiveA &&
          report.expected_outbound_intent_id === newEpochTok2A
        ) {
          writesAgainstTok2A.push(report);
        }
        const res = applyStrictCardIntentCas(dbA, report);
        if (
          !res.ok &&
          res.reason === "conflict" &&
          report.expected_outbound_intent_id === staleTok1A
        ) {
          sawOldEpoch409A = true;
        }
        return res;
      },
      ingestInbound: acceptInbound,
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbA.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [r2Event] : [],
      }),
    };

    const supA = new ChannelSupervisor({
      teamHub: teamHubA,
      logger: silentLogger(),
      intentFlushRetryBaseMs: 10,
      intentLedgerPath: ledgerPathA,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async () => {
            postsA += 1;
            return Response.json({ id: `dc_r11_p1_2a_${String(postsA)}` });
          },
        }),
    });
    expect(await supA.reconcile()).toBe(1);
    supA.wakeRoom("room_R2");
    await new Promise((r) => setTimeout(r, 80));

    // Pre-flush of stale R1/epoch-1 hit 409 -> new-epoch tok2 MUST be isolated
    // in persisted foreign_watch (NEVER dropped/skipped or marked ambiguous!).
    expect(sawOldEpoch409A).toBe(true);
    expect(writesAgainstTok2A).toEqual([]);
    expect(postsA).toBe(0);
    expect(dbA.runtimeErrorCode).toBeUndefined();
    expect(
      parseOutboundEventProgress(dbA.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(newEpochTok2A);
    expect(
      parseOutboundEventProgress(dbA.adapterState.outbound_progress)
        ?.ambiguousDelivery,
    ).toBeUndefined();
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathA)).toHaveLength(1);
    expect(loadOutboundIntentLedgerFile(ledgerPathA)).toEqual([
      expect.objectContaining({
        kind: "foreign_watch",
        bindingId: bindingIdA,
        roomId: "room_R2",
        roomEpoch: 2,
        observedIntentId: newEpochTok2A,
      }),
    ]);

    // Once foreign owner clears tok2, Process delivers R2 cleanly!
    foreignLiveA = false;
    dbA.adapterState = { dm_channel_id: DM_CHANNEL_ID };
    supA.wakeRoom("room_R2");
    await vi.waitFor(() => {
      expect(dbA.roomSeq).toBe(1);
      expect(postsA).toBe(1);
    });
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathA)).toHaveLength(0);
    await supA.stop();

    // Part B: Live runner on (room_R1, epoch 1) reconciles room switch to
    // (room_R2, epoch 2) while foreign tok2 is live on R2 -> room switch MUST
    // isolate & preserve (room_R2, epoch 2, tok2) watch and NEVER mark ambiguous!
    const ledgerPathB = makeTempLedgerPath("r11-p1-2b-room-switch.json");
    const bindingIdB = "imc_r11_p1_2b";
    const newRoomTok2B = "intent_r2_live_foreign_tok2";
    const dbB = createStrictDb({ roomId: "room_R1", roomSeq: 0, roomEpoch: 1 });
    let foreignLiveB = false;
    const writesAgainstTok2B: InternalIMChannelStatusReport[] = [];
    let postsB = 0;

    const teamHubB: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdB, dbB)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => {
        if (
          foreignLiveB &&
          report.expected_outbound_intent_id === newRoomTok2B
        ) {
          writesAgainstTok2B.push(report);
        }
        return applyStrictCardIntentCas(dbB, report).ok;
      },
      reportStatusDetailed: async (_id, report) => {
        if (
          foreignLiveB &&
          report.expected_outbound_intent_id === newRoomTok2B
        ) {
          writesAgainstTok2B.push(report);
        }
        return applyStrictCardIntentCas(dbB, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbB.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: dbB.roomId === "room_R2" ? 1 : 0,
        has_more: false,
        items: dbB.roomId === "room_R2" && afterSeq < 1 ? [r2Event] : [],
      }),
    };

    const supB = new ChannelSupervisor({
      teamHub: teamHubB,
      logger: silentLogger(),
      intentFlushRetryBaseMs: 10,
      intentLedgerPath: ledgerPathB,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async () => {
            postsB += 1;
            return Response.json({ id: `dc_r11_p1_2b_${String(postsB)}` });
          },
        }),
    });
    expect(await supB.reconcile()).toBe(1);

    // Foreign writer switches DB to room_R2 / epoch 2 and arms newRoomTok2B!
    dbB.roomId = "room_R2";
    dbB.roomEpoch = 2;
    dbB.roomSeq = 0;
    dbB.adapterState = {
      dm_channel_id: DM_CHANNEL_ID,
      outbound_progress: {
        roomId: "room_R2",
        roomSeq: 1,
        sentChunks: 0,
        cardSent: false,
        cardPersisted: false,
        sentHtmlAttachments: 0,
        sentDocuments: 0,
        inFlightIntent: {
          intentId: newRoomTok2B,
          stage: "chunk",
          index: 0,
          roomId: "room_R2",
          roomSeq: 1,
          roomEpoch: 2,
        },
      },
    };
    foreignLiveB = true;

    // Trigger reconcile room switch + repeated wakes while tok2 is live!
    expect(await supB.reconcile()).toBe(1);
    supB.wakeRoom("room_R2");
    await new Promise((r) => setTimeout(r, 80));

    expect(writesAgainstTok2B).toEqual([]);
    expect(postsB).toBe(0);
    expect(dbB.runtimeErrorCode).toBeUndefined();
    expect(
      parseOutboundEventProgress(dbB.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(newRoomTok2B);
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathB)).toHaveLength(1);
    expect(loadOutboundIntentLedgerFile(ledgerPathB)).toEqual([
      expect.objectContaining({
        kind: "foreign_watch",
        bindingId: bindingIdB,
        roomId: "room_R2",
        roomEpoch: 2,
        observedIntentId: newRoomTok2B,
      }),
    ]);

    // Once foreign owner clears newRoomTok2B, runner resumes and delivers R2!
    foreignLiveB = false;
    dbB.adapterState = { dm_channel_id: DM_CHANNEL_ID };
    supB.wakeRoom("room_R2");
    await vi.waitFor(() => {
      expect(dbB.roomSeq).toBe(1);
      expect(postsB).toBe(1);
    });
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathB)).toHaveLength(0);
    await supB.stop();
  });

  it("R11-P1-3: card 2xx backfill 409 caused by concurrent decision close recognizes own tok1 (never misclassifying as foreign writer), settles tok1 via dedicated CAS without resurrecting card/active_card_ref, and advances to next event", async () => {
    const ledgerPath = makeTempLedgerPath("r11-p1-3-own-card-409.json");
    const bindingId = "imc_r11_p1_3";
    const decisionId = "dec_r11_p1_3_closed";
    const db = createStrictDb();
    const cardEvent = makeApprovalCardEvent(1, decisionId);
    const followUpEvent: InternalIMChannelOutboundEvent = {
      room_seq: 2,
      event_type: "message_created",
      message_id: "msg_r11_p1_3_followup",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Follow-up message MUST NOT be permanently blocked",
    };

    let ownTok1: string | undefined;
    let sawCardBackfill409 = false;
    let settledOwnTok1Count = 0;
    const sentMessages: string[] = [];

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
      verifyBindingActive: async () => "active",
      checkDecisionOpen: async (_id, decId) =>
        db.closedDecisionIds.has(decId) ? "closed" : "open",
      reportStatus: async (_id, report) =>
        applyStrictCardIntentCas(db, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !ownTok1) {
          ownTok1 = incomingProg.inFlightIntent.intentId;
        }
        const res = applyStrictCardIntentCas(db, report);
        if (
          !res.ok &&
          res.reason === "conflict" &&
          ownTok1 &&
          report.expected_outbound_intent_id === ownTok1
        ) {
          sawCardBackfill409 = true;
        }
        if (
          res.ok &&
          ownTok1 &&
          report.expected_outbound_intent_id === ownTok1 &&
          report.pending_card === undefined
        ) {
          settledOwnTok1Count += 1;
        }
        return res;
      },
      ingestInbound: acceptInbound,
      listOutbound: async (_id, afterSeq) => ({
        room_id: db.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 2,
        has_more: false,
        items: [cardEvent, followUpEvent].filter((e) => e.room_seq > afterSeq),
      }),
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPath,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async (content) => {
            sentMessages.push(content);
            if (sentMessages.length === 1) {
              // Decision closes concurrently right as Discord returns 2xx for the card!
              db.closedDecisionIds.add(decisionId);
              return Response.json({ id: "dc_r11_p1_3_card_1" });
            }
            return Response.json({ id: "dc_r11_p1_3_followup_2" });
          },
        }),
    });

    expect(await supervisor.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(db.roomSeq).toBe(2);
      expect(sentMessages).toHaveLength(2);
    });

    expect(sawCardBackfill409).toBe(true);
    expect(settledOwnTok1Count).toBe(1);
    expect(db.pendingCard).toBeUndefined();
    expect(db.adapterState.active_card_ref).toBeUndefined();
    expect(db.adapterState.outbound_progress).toBeUndefined();
    expect(listOutboundIntentLedgerEntryFiles(ledgerPath)).toHaveLength(0);
    expect(sentMessages[1]).toContain("Follow-up message");
    await supervisor.stop();

    // Part B: card_persist (card + trailing HTML attachment) hitting 409 due to
    // concurrent decision close settles own tok1 with cardPersisted=true and
    // proceeds cleanly to deliver the trailing HTML attachment!
    const bindingIdB = "imc_r11_p1_3b";
    const decisionIdB = "dec_r11_p1_3b_closed";
    const dbB = createStrictDb();
    const htmlCardEvent = makeApprovalCardEvent(
      1,
      decisionIdB,
      "See preview:\n```html\n<!doctype html><html><body><h1>Report</h1></body></html>\n```",
    );
    let ownTokB: string | undefined;
    let sawCardPersist409B = false;
    let mediaUploadsB = 0;

    const teamHubB: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdB, dbB)],
      verifyBindingActive: async () => "active",
      checkDecisionOpen: async (_id, decId) =>
        dbB.closedDecisionIds.has(decId) ? "closed" : "open",
      reportStatus: async (_id, report) =>
        applyStrictCardIntentCas(dbB, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent?.stage === "card" && !ownTokB) {
          ownTokB = incomingProg.inFlightIntent.intentId;
        }
        const res = applyStrictCardIntentCas(dbB, report);
        if (
          !res.ok &&
          res.reason === "conflict" &&
          ownTokB &&
          report.expected_outbound_intent_id === ownTokB
        ) {
          sawCardPersist409B = true;
        }
        return res;
      },
      ingestInbound: acceptInbound,
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbB.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [htmlCardEvent] : [],
      }),
    };

    const supB = new ChannelSupervisor({
      teamHub: teamHubB,
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async (_content, body, init) => {
            if (init?.body instanceof FormData) {
              mediaUploadsB += 1;
              return Response.json({ id: "dc_r11_p1_3b_html_media" });
            }
            if (Array.isArray(body.components)) {
              dbB.closedDecisionIds.add(decisionIdB);
              return Response.json({ id: "dc_r11_p1_3b_card" });
            }
            return Response.json({ id: "dc_r11_p1_3b_text" });
          },
        }),
    });

    expect(await supB.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(dbB.roomSeq).toBe(1);
      expect(mediaUploadsB).toBe(1);
    });
    expect(sawCardPersist409B).toBe(true);
    expect(dbB.pendingCard).toBeUndefined();
    expect(dbB.adapterState.active_card_ref).toBeUndefined();
    await supB.stop();
  });
});
