import { mkdtempSync, rmSync } from "node:fs";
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
import { OutboundIntentRecoveryLedger } from "../../src/channels/outbound-intent-ledger.js";
import {
  listOutboundIntentLedgerEntryFiles,
  loadOutboundIntentLedgerFile,
} from "../../src/channels/outbound-intent-ledger-store.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";
import {
  BOT_ID,
  ControlledSocket,
  DM_CHANNEL_ID,
  OWNER_ID,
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

describe("PR #1684 Codex Round 12 — Final Closure Invariants (1 P0 + 3 P1 + 1 P2)", () => {
  const tempDirs: string[] = [];

  function makeTempLedgerPath(
    filename = "outbound-intent-ledger.json",
  ): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-r12-ledger-"));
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

  it("R12-P0-1: old Card A open + new Card B 2xx then closed (409) clears superseded Card A & active_card_ref, protects newer Card C, and prevents post-restart reply '1' from approving stale Card A", async () => {
    // Part A: A is open in DB, B supersedes A (2xx -> closed -> 409).
    // Own-intent settlement MUST clear old Card A + active_card_ref + transition
    // so cold-start restart + user reply "1" NEVER approves old Card A.
    const ledgerPathA = makeTempLedgerPath("r12-p0-1-a.json");
    const bindingIdA = "imc_r12_p0_1_a";
    const decOldA = "dec_r12_old_a";
    const decClosedB = "dec_r12_closed_b";
    const oldATag = channelCardDecisionTag(decOldA);
    const dbA = createStrictDb({
      roomSeq: 1,
      pendingCard: {
        kind: "approval",
        decisionId: decOldA,
        decisionKind: "runtime_permission",
        version: 1,
        title: "Old approval A",
        summary: "Must be cleared when B supersedes A",
        roomId: "room_R1",
        roomSeq: 1,
      },
      adapterState: {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: {
          tag: oldATag,
          decisionId: decOldA,
          kind: "approval",
          version: 1,
          messageId: "dc_msg_old_a",
        },
      },
    });
    const eventB = makeApprovalCardEvent(2, decClosedB);

    let ownTok1: string | undefined;
    let sawCardBBackfill409 = false;
    const submittedDecisions: Array<{ decisionId: string; decision: string }> =
      [];
    const ingestedChats: string[] = [];
    let proc2Sock: ControlledSocket | undefined;

    const makeTeamHubA = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdA, dbA)],
      verifyBindingActive: async () => "active",
      checkDecisionOpen: async (_id, decId) =>
        dbA.closedDecisionIds.has(decId) ? "closed" : "open",
      reportStatus: async (_id, report) =>
        applyStrictCardIntentCas(dbA, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !ownTok1) {
          ownTok1 = incomingProg.inFlightIntent.intentId;
        }
        const res = applyStrictCardIntentCas(dbA, report);
        if (
          !res.ok &&
          res.reason === "conflict" &&
          ownTok1 &&
          report.expected_outbound_intent_id === ownTok1
        ) {
          sawCardBBackfill409 = true;
        }
        return res;
      },
      decideCard: async (_id, decisionId, req) => {
        submittedDecisions.push({
          decisionId,
          decision: req.decision ?? "",
        });
        return "ok";
      },
      ingestInbound: async (_id, req) => {
        ingestedChats.push(req.text ?? "");
        return {
          ok: true,
          value: { accepted: true, kind: "message", room_id: dbA.roomId },
        };
      },
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbA.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 2,
        has_more: false,
        items: afterSeq < 2 ? [eventB] : [],
      }),
    });

    const sup1 = new ChannelSupervisor({
      teamHub: makeTeamHubA(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPathA,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async () => {
            // Card B is delivered 2xx, then B closes concurrently while A stays OPEN!
            dbA.closedDecisionIds.add(decClosedB);
            return Response.json({ id: "dc_msg_closed_b" });
          },
        }),
    });
    expect(await sup1.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(dbA.roomSeq).toBe(2);
      expect(sawCardBBackfill409).toBe(true);
    });
    expect(dbA.pendingCard).toBeUndefined();
    expect(dbA.adapterState.active_card_ref).toBeUndefined();
    expect(dbA.adapterState.pending_card_transition).toBeUndefined();
    expect(dbA.adapterState.outbound_progress).toBeUndefined();
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathA)).toHaveLength(0);
    await sup1.stop();

    // Cold-restart Process 2 from persisted DB and send plain-text reply "1":
    // MUST route as plain chat and MUST NEVER approve stale open Card A!
    const sup2 = new ChannelSupervisor({
      teamHub: makeTeamHubA(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPathA,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onSocket: (sock) => {
            proc2Sock = sock;
          },
          onPost: async () => Response.json({ id: "dc_unused" }),
        }),
    });
    expect(await sup2.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(proc2Sock?.sent.length).toBeGreaterThan(0);
    });
    proc2Sock!.emit({
      op: 0,
      s: 2,
      t: "MESSAGE_CREATE",
      d: {
        id: "dc_user_reply_1",
        channel_id: DM_CHANNEL_ID,
        channel_type: 1,
        content: "1",
        author: { id: OWNER_ID, username: "owner" },
      },
    });
    await vi.waitFor(() => {
      expect(ingestedChats).toEqual(["1"]);
    });
    expect(submittedDecisions).toEqual([]);
    await sup2.stop();

    // Part B: Newer third-party Card C installed concurrently MUST be protected
    // (both when observed during readback AND when replacing A right before SQL).
    const bindingIdC = "imc_r12_p0_1_c";
    const decNewerC = "dec_r12_newer_c";
    const newerCTag = channelCardDecisionTag(decNewerC);
    const dbC = createStrictDb({
      roomSeq: 1,
      pendingCard: {
        kind: "approval",
        decisionId: decOldA,
        decisionKind: "runtime_permission",
        version: 1,
        title: "Old approval A",
        summary: "Superseded",
        roomId: "room_R1",
        roomSeq: 1,
      },
      adapterState: {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: {
          tag: oldATag,
          decisionId: decOldA,
          kind: "approval",
          version: 1,
          messageId: "dc_msg_old_a_2",
        },
      },
    });
    let tokC: string | undefined;
    let injectedC = false;
    const teamHubC: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdC, dbC)],
      verifyBindingActive: async () => "active",
      checkDecisionOpen: async (_id, decId) =>
        dbC.closedDecisionIds.has(decId) ? "closed" : "open",
      reportStatus: async (_id, report) =>
        applyStrictCardIntentCas(dbC, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tokC) {
          tokC = incomingProg.inFlightIntent.intentId;
        }
        // Right before our own-intent settlement SQL executes (targeting decOldA),
        // simulate a concurrent third-party writer installing newer open Card C!
        if (
          !injectedC &&
          tokC &&
          report.expected_outbound_intent_id === tokC &&
          report.clear_pending_card === true &&
          report.clear_pending_card_decision_id === decOldA
        ) {
          injectedC = true;
          dbC.pendingCard = {
            kind: "approval",
            decisionId: decNewerC,
            decisionKind: "runtime_permission",
            version: 1,
            title: "Newer Card C",
            summary: "Must survive settlement of closed B",
            roomId: "room_R1",
            roomSeq: 3,
          };
          dbC.adapterState = {
            ...dbC.adapterState,
            active_card_ref: {
              tag: newerCTag,
              decisionId: decNewerC,
              kind: "approval",
              version: 1,
              messageId: "dc_msg_newer_c",
            },
          };
        }
        return applyStrictCardIntentCas(dbC, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbC.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 2,
        has_more: false,
        items: afterSeq < 2 ? [eventB] : [],
      }),
    };
    const supC = new ChannelSupervisor({
      teamHub: teamHubC,
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async () => {
            dbC.closedDecisionIds.add(decClosedB);
            return Response.json({ id: "dc_msg_closed_b_2" });
          },
        }),
    });
    expect(await supC.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(dbC.roomSeq).toBe(2);
      expect(injectedC).toBe(true);
    });
    expect(dbC.pendingCard?.decisionId).toBe(decNewerC);
    expect(dbC.adapterState.active_card_ref).toMatchObject({
      decisionId: decNewerC,
      messageId: "dc_msg_newer_c",
    });
    await supC.stop();

    // Part C: Cold-restart ledger replay (#settleOwnConflictedIntentFromReadback)
    // when readback hit 503 across stop() still clears superseded old Card A.
    const ledgerPathD = makeTempLedgerPath("r12-p0-1-d.json");
    const bindingIdD = "imc_r12_p0_1_d";
    const dbD = createStrictDb({
      roomSeq: 1,
      pendingCard: {
        kind: "approval",
        decisionId: decOldA,
        decisionKind: "runtime_permission",
        version: 1,
        title: "Old approval A",
        summary: "Must be cleared after cold-restart readback settlement",
        roomId: "room_R1",
        roomSeq: 1,
      },
      adapterState: {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: {
          tag: oldATag,
          decisionId: decOldA,
          kind: "approval",
          version: 1,
          messageId: "dc_msg_old_a_d",
        },
      },
    });
    let failReadbackD = false;
    const hitReadbackOutageD = deferred();
    let tokD: string | undefined;
    const makeTeamHubD = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => {
        if (failReadbackD) {
          hitReadbackOutageD.resolve();
          return undefined;
        }
        return [makeBindingFromDb(bindingIdD, dbD)];
      },
      verifyBindingActive: async () => "active",
      checkDecisionOpen: async (_id, decId) =>
        dbD.closedDecisionIds.has(decId) ? "closed" : "open",
      reportStatus: async (_id, report) =>
        applyStrictCardIntentCas(dbD, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tokD) {
          tokD = incomingProg.inFlightIntent.intentId;
        }
        const res = applyStrictCardIntentCas(dbD, report);
        if (!res.ok && res.reason === "conflict") {
          failReadbackD = true;
        }
        return res;
      },
      ingestInbound: acceptInbound,
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbD.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 2,
        has_more: false,
        items: afterSeq < 2 ? [eventB] : [],
      }),
    });
    const supD1 = new ChannelSupervisor({
      teamHub: makeTeamHubD(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPathD,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async () => {
            dbD.closedDecisionIds.add(decClosedB);
            return Response.json({ id: "dc_msg_closed_b_d" });
          },
        }),
    });
    expect(await supD1.reconcile()).toBe(1);
    await hitReadbackOutageD.promise;
    await supD1.stop();
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathD)).toHaveLength(1);

    failReadbackD = false;
    const supD2 = new ChannelSupervisor({
      teamHub: makeTeamHubD(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPathD,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async () => Response.json({ id: "dc_must_not_duplicate" }),
        }),
    });
    expect(await supD2.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(dbD.roomSeq).toBe(2);
    });
    expect(dbD.pendingCard).toBeUndefined();
    expect(dbD.adapterState.active_card_ref).toBeUndefined();
    expect(dbD.adapterState.pending_card_transition).toBeUndefined();
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathD)).toHaveLength(0);
    await supD2.stop();
  });

  it("R12-P1-1: delayed async R1 readback resolving AFTER supervisor persists new R2/epoch2 tok2 foreign_watch MUST NOT clear memory or disk ledger entry", async () => {
    const ledgerPath = makeTempLedgerPath("r12-p1-1-cas.json");
    const bindingId = "imc_r12_p1_1";
    const ledger = new OutboundIntentRecoveryLedger({
      persistPath: ledgerPath,
      retryBaseMs: 5,
      logger: silentLogger(),
    });
    ledger.markForeignIntentWatch({
      bindingId,
      foreignIntentId: "tok_r1_old",
      roomId: "room_R1",
      roomSeq: 1,
      roomEpoch: 1,
    });

    const runner: OutboundRunnerState = {
      bindingId,
      adapter: makeDiscordAdapterForBinding(
        makeBindingFromDb(bindingId, createStrictDb()),
        {},
      ),
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
      foreignIntentWatch: {
        intentId: "tok_r1_old",
        roomId: "room_R1",
        roomSeq: 1,
        roomEpoch: 1,
      },
    };

    const r1ReadStarted = deferred();
    const releaseR1Read = deferred();
    const staleR2NoIntentDb = createStrictDb({
      roomId: "room_R2",
      roomEpoch: 2,
      roomSeq: 0,
      adapterState: { dm_channel_id: DM_CHANNEL_ID },
    });

    const settlePromise = ledger.settlePendingForRunner(runner, {
      teamHub: {
        listEnabledBindings: async () => {
          r1ReadStarted.resolve();
          await releaseR1Read.promise;
          // Delayed R1 readback returns R2 without tok2 (or pre-tok2 snapshot).
          return [makeBindingFromDb(bindingId, staleR2NoIntentDb)];
        },
        reportStatus: async () => true,
      },
      logger: silentLogger(),
    });

    await r1ReadStarted.promise;

    // Concurrently, supervisor.ts reconcile switches runner & ledger to
    // (R2, epoch 2, tok2) and persists foreign_watch to disk!
    runner.roomId = "room_R2";
    runner.persistedOutboundRoomId = "room_R2";
    runner.outboundRoomEpoch = 2;
    runner.foreignIntentWatch = {
      intentId: "tok_r2_live",
      roomId: "room_R2",
      roomSeq: 1,
      roomEpoch: 2,
    };
    ledger.markForeignIntentWatch({
      bindingId,
      foreignIntentId: "tok_r2_live",
      roomId: "room_R2",
      roomSeq: 1,
      roomEpoch: 2,
    });

    // Release delayed R1 readback -> MUST NOT wipe R2/epoch2/tok2 in memory OR disk!
    releaseR1Read.resolve();
    const settled = await settlePromise;
    expect(settled).toBe(false);

    const watch = ledger.getForeignIntentWatch(bindingId);
    expect(watch).toMatchObject({
      state: "foreign_intent_watch",
      roomId: "room_R2",
      roomEpoch: 2,
      foreignIntentId: "tok_r2_live",
    });
    expect(runner.foreignIntentWatch).toMatchObject({
      intentId: "tok_r2_live",
      roomId: "room_R2",
      roomEpoch: 2,
    });
    expect(listOutboundIntentLedgerEntryFiles(ledgerPath)).toHaveLength(1);
    const onDisk = loadOutboundIntentLedgerFile(ledgerPath);
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0]).toMatchObject({
      kind: "foreign_watch",
      bindingId,
      roomId: "room_R2",
      roomEpoch: 2,
      observedIntentId: "tok_r2_live",
    });

    // Cross-instance disk CAS: another ledger instance holding stale R1 entry
    // MUST NOT erase R2/epoch2/tok2 on disk when calling clearEntryIfMatches.
    const staleLedger = new OutboundIntentRecoveryLedger({
      persistPath: ledgerPath,
      logger: silentLogger(),
    });
    // Force a separate R1 entry in memory on a fresh path-shared instance:
    const r1Entry = {
      kind: "zero_post_revoke" as const,
      state: "foreign_intent_watch" as const,
      bindingId,
      intentId: "__foreign_intent_watch__",
      foreignIntentId: "tok_r1_old",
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
      updatedAt: Date.now(),
    };
    expect(staleLedger.clearEntryIfMatches(bindingId, r1Entry)).toBe(false);
    expect(staleLedger.getForeignIntentWatch(bindingId)).toMatchObject({
      roomId: "room_R2",
      roomEpoch: 2,
      foreignIntentId: "tok_r2_live",
    });
  });

  it("R12-P1-2: after foreign writer settles valid Card B, readback atomically aligns pendingCard, active_card_ref, pendingCardTransition, and adapter cache so subsequent same-watermark drain NEVER wipes Card B", async () => {
    const ledgerPath = makeTempLedgerPath("r12-p1-2-align.json");
    const bindingId = "imc_r12_p1_2";
    const decOldA = "dec_r12_p1_2_old_a";
    const decValidB = "dec_r12_p1_2_valid_b";
    const oldATag = channelCardDecisionTag(decOldA);
    const validBTag = channelCardDecisionTag(decValidB);

    const db = createStrictDb({
      roomSeq: 1,
      pendingCard: {
        kind: "approval",
        decisionId: decOldA,
        decisionKind: "runtime_permission",
        version: 1,
        title: "Old Card A",
        summary: "Superseded by external Card B",
        roomId: "room_R1",
        roomSeq: 1,
      },
      adapterState: {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: {
          tag: oldATag,
          decisionId: decOldA,
          kind: "approval",
          version: 1,
          messageId: "dc_msg_r12_p1_2_a",
        },
      },
    });
    const eventB = makeApprovalCardEvent(2, decValidB);

    const statusReports: InternalIMChannelStatusReport[] = [];
    const foreignWatchEntered = deferred();
    const submittedAnswers: Array<{ decisionId: string; decision: string }> =
      [];
    let sockRef: ControlledSocket | undefined;
    let hijackedByForeign = false;
    let listOutboundAtSeq2Calls = 0;

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
      verifyBindingActive: async () => "active",
      checkDecisionOpen: async () => "open",
      reportStatus: async (_id, report) => {
        statusReports.push(structuredClone(report));
        return applyStrictCardIntentCas(db, report).ok;
      },
      reportStatusDetailed: async (_id, report) => {
        statusReports.push(structuredClone(report));
        const res = applyStrictCardIntentCas(db, report);
        const prog = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        // Right after local runner arms transition B + tok1, external writer takes
        // over DB with tok2 (causing local runner's post_commit/disarm to hit 409).
        if (res.ok && prog?.inFlightIntent && !hijackedByForeign) {
          hijackedByForeign = true;
          db.adapterState = {
            ...db.adapterState,
            outbound_progress: {
              ...prog,
              inFlightIntent: {
                ...prog.inFlightIntent,
                intentId: "tok_external_writer_b",
              },
            },
          };
        }
        return res;
      },
      decideCard: async (_id, decisionId, req) => {
        submittedAnswers.push({ decisionId, decision: req.decision ?? "" });
        return "ok";
      },
      ingestInbound: acceptInbound,
      listOutbound: async (_id, afterSeq) => {
        if (afterSeq >= 2) {
          listOutboundAtSeq2Calls += 1;
        }
        return {
          room_id: db.roomId,
          another_me_actor_id: "bot_1",
          human_actor_id: "human_1",
          latest_room_seq: 2,
          has_more: false,
          items: afterSeq < 2 ? [eventB] : [],
        };
      },
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      intentFlushRetryBaseMs: 10,
      intentLedgerPath: ledgerPath,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onSocket: (sock) => {
            sockRef = sock;
          },
          onPost: async () => {
            // Short 429 triggers disarmPhysicalSend -> hits 409 because external
            // writer replaced tok1 with tok_external_writer_b -> enters foreign_watch!
            return new Response(JSON.stringify({ retry_after: 0.01 }), {
              status: 429,
              headers: { "content-type": "application/json" },
            });
          },
        }),
    });

    expect(await supervisor.reconcile()).toBe(1);
    await vi.waitFor(() => {
      const entries = loadOutboundIntentLedgerFile(ledgerPath);
      expect(entries.length).toBeGreaterThan(0);
      if (
        entries.some(
          (e) =>
            e.kind === "foreign_watch" &&
            e.observedIntentId === "tok_external_writer_b",
        )
      ) {
        foreignWatchEntered.resolve();
      }
      expect(entries.some((e) => e.kind === "foreign_watch")).toBe(true);
    });
    await foreignWatchEntered.promise;

    // External writer now finishes delivering and settling valid Card B at seq 2!
    const reportsBeforeSettle = statusReports.length;
    db.roomSeq = 2;
    db.pendingCard = {
      kind: "approval",
      decisionId: decValidB,
      decisionKind: "runtime_permission",
      version: 1,
      title: "Deploy release?",
      summary: "External writer settled valid Card B",
      roomId: "room_R1",
      roomSeq: 2,
    };
    db.adapterState = {
      dm_channel_id: DM_CHANNEL_ID,
      active_card_ref: {
        tag: validBTag,
        decisionId: decValidB,
        kind: "approval",
        version: 1,
        messageId: "dc_msg_external_valid_b",
      },
    };

    // Wake local runner -> readback observes foreign writer settled Card B,
    // aligns runner + adapter state, and runs same-watermark drain (afterSeq=2).
    supervisor.wakeRoom(db.roomId);
    await vi.waitFor(() => {
      expect(listOutboundIntentLedgerEntryFiles(ledgerPath)).toHaveLength(0);
      expect(listOutboundAtSeq2Calls).toBeGreaterThanOrEqual(1);
    });

    // ZERO clear_pending_card or active_card_ref=null writes may have been sent!
    const postSettleReports = statusReports.slice(reportsBeforeSettle);
    expect(
      postSettleReports.some(
        (r) =>
          r.clear_pending_card === true ||
          r.adapter_state_patch?.active_card_ref === null,
      ),
    ).toBe(false);
    expect(db.pendingCard?.decisionId).toBe(decValidB);
    expect(db.adapterState.active_card_ref).toMatchObject({
      decisionId: decValidB,
      messageId: "dc_msg_external_valid_b",
    });

    // Verify Discord adapter cache was ALSO synced to Card B + msg_external_valid_b!
    expect(sockRef).toBeDefined();
    sockRef!.emit({
      op: 0,
      s: 2,
      t: "INTERACTION_CREATE",
      d: {
        id: "ix_r12_p1_2_b",
        application_id: BOT_ID,
        token: "ix_tok_r12_p1_2_b",
        type: 3,
        channel_id: DM_CHANNEL_ID,
        channel: { id: DM_CHANNEL_ID, type: 1 },
        user: { id: OWNER_ID, username: "owner" },
        message: { id: "dc_msg_external_valid_b", channel_id: DM_CHANNEL_ID },
        data: {
          custom_id: `ap:${validBTag}:1:1`,
          component_type: 2,
        },
      },
    });
    await vi.waitFor(() => {
      expect(submittedAnswers).toEqual([
        { decisionId: decValidB, decision: "approve" },
      ]);
    });
    await supervisor.stop();
  });

  it("R12-P1-3: after short 429 disarms own intent before sleeping, wake-up hitting long cooldown writes ZERO outbound_progress so foreign tok2 is never overwritten", async () => {
    const bindingId = "imc_r12_p1_3";
    const db = createStrictDb();
    const textEvent: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r12_p1_3",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Hello after short 429",
    };

    const statusReports: InternalIMChannelStatusReport[] = [];
    let postCount = 0;
    let disarmedTok1 = false;
    const sleepEntered = deferred();
    const releaseSleep = deferred();

    const adapter = makeDiscordAdapterForBinding(
      makeBindingFromDb(bindingId, db),
      {
        onPost: async () => {
          postCount += 1;
          return new Response(JSON.stringify({ retry_after: 0.05 }), {
            status: 429,
            headers: { "content-type": "application/json" },
          });
        },
      },
      {
        sleepImpl: async () => {
          sleepEntered.resolve();
          await releaseSleep.promise;
        },
      },
    );

    const runner: OutboundRunnerState = {
      bindingId,
      adapter,
      roomId: db.roomId,
      persistedOutboundRoomId: db.roomId,
      outboundRoomEpoch: db.roomEpoch,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };

    const ctx: OutboundDeliveryContext = {
      teamHub: {
        listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
        verifyBindingActive: async () => "active",
        reportStatus: async (_id, report) => {
          statusReports.push(structuredClone(report));
          return applyStrictCardIntentCas(db, report).ok;
        },
        reportStatusDetailed: async (_id, report) => {
          statusReports.push(structuredClone(report));
          const res = applyStrictCardIntentCas(db, report);
          if (res.ok && report.expected_outbound_intent_id) {
            disarmedTok1 = true;
          }
          return res;
        },
        ingestInbound: acceptInbound,
        listOutbound: async () => ({
          room_id: db.roomId,
          another_me_actor_id: "bot_1",
          human_actor_id: "human_1",
          latest_room_seq: 1,
          has_more: false,
          items: [textEvent],
        }),
      },
      logger: silentLogger(),
      setTypingBestEffort: () => undefined,
    };

    const deliveryPromise = deliverChannelEvent(
      runner,
      textEvent,
      ctx,
      db.roomId,
    );
    await sleepEntered.promise;
    expect(disarmedTok1).toBe(true);
    expect(postCount).toBe(1);

    // During short-429 sleep, another writer installs tok2 into DB outbound_progress
    // AND a long rate-limit cooldown is synced onto this adapter!
    db.adapterState = {
      ...db.adapterState,
      outbound_progress: {
        roomId: db.roomId,
        roomSeq: 1,
        sentChunks: 0,
        cardSent: false,
        cardPersisted: false,
        sentHtmlAttachments: 0,
        sentDocuments: 0,
        inFlightIntent: {
          intentId: "tok_external_during_sleep",
          stage: "chunk",
          index: 0,
          roomId: db.roomId,
          roomSeq: 1,
          roomEpoch: db.roomEpoch,
        },
      },
    };
    adapter.syncRateLimitUntil(Date.now() + 60_000);

    const reportsBeforeWake = statusReports.length;
    releaseSleep.resolve();
    const delivered = await deliveryPromise;
    expect(delivered).toBe(false);
    // Physical POST count MUST remain 1 (wake-up aborted before fetch).
    expect(postCount).toBe(1);

    // Every status report emitted after wake-up MUST have ZERO outbound_progress writes!
    const postWakeReports = statusReports.slice(reportsBeforeWake);
    expect(postWakeReports.length).toBeGreaterThanOrEqual(1);
    for (const report of postWakeReports) {
      expect(report.adapter_state_patch?.outbound_progress).toBeUndefined();
      expect(report.runtime_status).toBe("cooldown");
      expect(report.runtime_error_code).toBe("DISCORD_RATE_LIMITED");
    }

    // Foreign writer's live tok2 in DB MUST remain 100% intact!
    const finalProg = parseOutboundEventProgress(
      db.adapterState.outbound_progress,
    );
    expect(finalProg?.inFlightIntent?.intentId).toBe(
      "tok_external_during_sleep",
    );

    // Part B (contrast): when long cooldown lands AFTER beforePhysicalSend armed
    // our own intent (before physical fetch), we DO hold ownIntentId and MUST
    // CAS-revoke it using expected_outbound_intent_id = ownIntentId!
    const dbB = createStrictDb();
    let armedOwnTokB: string | undefined;
    let revokedOwnTokBWithCas = false;
    let postCountB = 0;
    const adapterB = makeDiscordAdapterForBinding(
      makeBindingFromDb("imc_r12_p1_3_b", dbB),
      {
        onPost: async () => {
          postCountB += 1;
          return Response.json({ id: "dc_should_not_post" });
        },
      },
    );
    const runnerB: OutboundRunnerState = {
      bindingId: "imc_r12_p1_3_b",
      adapter: adapterB,
      roomId: dbB.roomId,
      persistedOutboundRoomId: dbB.roomId,
      outboundRoomEpoch: dbB.roomEpoch,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };
    const ctxB: OutboundDeliveryContext = {
      teamHub: {
        listEnabledBindings: async () => [
          makeBindingFromDb("imc_r12_p1_3_b", dbB),
        ],
        verifyBindingActive: async () => "active",
        reportStatus: async (_id, report) =>
          applyStrictCardIntentCas(dbB, report).ok,
        reportStatusDetailed: async (_id, report) => {
          const res = applyStrictCardIntentCas(dbB, report);
          const prog = parseOutboundEventProgress(
            report.adapter_state_patch?.outbound_progress,
          );
          if (res.ok && prog?.inFlightIntent && !armedOwnTokB) {
            armedOwnTokB = prog.inFlightIntent.intentId;
            // Cooldown arrives right after beforePhysicalSend armed our own tok!
            adapterB.syncRateLimitUntil(Date.now() + 60_000);
          } else if (
            res.ok &&
            armedOwnTokB &&
            report.expected_outbound_intent_id === armedOwnTokB &&
            report.runtime_status === "cooldown"
          ) {
            revokedOwnTokBWithCas = true;
          }
          return res;
        },
        ingestInbound: acceptInbound,
        listOutbound: async () => ({
          room_id: dbB.roomId,
          another_me_actor_id: "bot_1",
          human_actor_id: "human_1",
          latest_room_seq: 1,
          has_more: false,
          items: [textEvent],
        }),
      },
      logger: silentLogger(),
      setTypingBestEffort: () => undefined,
    };
    expect(
      await deliverChannelEvent(runnerB, textEvent, ctxB, dbB.roomId),
    ).toBe(false);
    expect(postCountB).toBe(0);
    expect(revokedOwnTokBWithCas).toBe(true);
    expect(
      parseOutboundEventProgress(dbB.adapterState.outbound_progress)
        ?.inFlightIntent,
    ).toBeUndefined();
  });

  it("R12-P2-1: card-closed 409 own-intent settlement hitting 503 and later succeeding via ledger replay resumes remaining trailing HTML & document attachments from persisted counts before advancing watermark", async () => {
    const ledgerPath = makeTempLedgerPath("r12-p2-1-trailing.json");
    const bindingId = "imc_r12_p2_1";
    const decisionId = "dec_r12_p2_1_closed";
    const db = createStrictDb();
    const cardWithTrailingMedia: InternalIMChannelOutboundEvent = {
      ...makeApprovalCardEvent(
        1,
        decisionId,
        "Report ready:\n```html\n<!doctype html><html><body><h1>Chart</h1></body></html>\n```",
      ),
      documents: [
        {
          document_id: "doc_r12_p2_1",
          filename: "summary.pdf",
          media_type: "application/pdf",
        },
      ],
    };

    let ownCardTok: string | undefined;
    let cardPosts = 0;
    let textPosts = 0;
    const uploadedFilenames: string[] = [];
    let failOwnSettlement503 = true;
    let pauseOnDocumentUpload = true;
    const hitSettlement503 = deferred();
    const hitDocument429 = deferred();

    const makeTeamHub = (): ChannelsTeamHubClient => ({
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
        if (incomingProg?.inFlightIntent?.stage === "card" && !ownCardTok) {
          ownCardTok = incomingProg.inFlightIntent.intentId;
        }
        // Fail the dedicated own-intent settlement write (no pending_card) with 503!
        if (
          failOwnSettlement503 &&
          ownCardTok &&
          report.expected_outbound_intent_id === ownCardTok &&
          report.pending_card === undefined &&
          report.clear_pending_card === true
        ) {
          hitSettlement503.resolve();
          return { ok: false, reason: "uncertain", status: 503 };
        }
        return applyStrictCardIntentCas(db, report);
      },
      downloadDocument: async (_id, docId) => ({
        filename: docId === "doc_r12_p2_1" ? "summary.pdf" : "other.pdf",
        mediaType: "application/pdf",
        bytes: new Uint8Array([37, 80, 68, 70]),
      }),
      ingestInbound: acceptInbound,
      listOutbound: async (_id, afterSeq) => ({
        room_id: db.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [cardWithTrailingMedia] : [],
      }),
    });

    const makeAdapter = (binding: ReturnType<typeof makeBindingFromDb>) =>
      makeDiscordAdapterForBinding(binding, {
        onPost: async (_content, body, init) => {
          if (init?.body instanceof FormData) {
            const file = init.body.get("files[0]") as File | null;
            const fname = file?.name ?? "unknown";
            if (fname === "summary.pdf" && pauseOnDocumentUpload) {
              pauseOnDocumentUpload = false;
              hitDocument429.resolve();
              return new Response(JSON.stringify({ retry_after: 120 }), {
                status: 429,
                headers: { "content-type": "application/json" },
              });
            }
            uploadedFilenames.push(fname);
            return Response.json({
              id: `dc_media_${String(uploadedFilenames.length)}`,
            });
          }
          if (Array.isArray(body.components)) {
            cardPosts += 1;
            // Decision closes concurrently right after Card B 2xx!
            db.closedDecisionIds.add(decisionId);
            return Response.json({ id: "dc_r12_p2_1_card" });
          }
          textPosts += 1;
          return Response.json({ id: `dc_r12_p2_1_text_${String(textPosts)}` });
        },
      });

    // Process 1: sends text + Card B 2xx -> card_persist gets 409 -> own-intent
    // settlement hits 503 across stop() -> promoted to disk ledger!
    const sup1 = new ChannelSupervisor({
      teamHub: makeTeamHub(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPath,
      createAdapter: (binding) => makeAdapter(binding),
    });
    expect(await sup1.reconcile()).toBe(1);
    await hitSettlement503.promise;
    await sup1.stop();

    expect(cardPosts).toBe(1);
    expect(uploadedFilenames).toEqual([]);
    expect(db.roomSeq).toBe(0);
    expect(listOutboundIntentLedgerEntryFiles(ledgerPath)).toHaveLength(1);

    // Process 2 cold-starts: ledger replays own-intent settlement -> succeeds!
    // Must NOT advance watermark past unsent trailing attachments: resumes HTML
    // attachment #0, persists sentHtmlAttachments=1, then pauses on Document #0!
    failOwnSettlement503 = false;
    const sup2 = new ChannelSupervisor({
      teamHub: makeTeamHub(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPath,
      createAdapter: (binding) => makeAdapter(binding),
    });
    expect(await sup2.reconcile()).toBe(1);
    await hitDocument429.promise;
    await vi.waitFor(() => {
      const prog = parseOutboundEventProgress(
        db.adapterState.outbound_progress,
      );
      expect(prog?.cardSent).toBe(true);
      expect(prog?.cardPersisted).toBe(true);
      expect(prog?.sentHtmlAttachments).toBe(1);
      expect(prog?.sentDocuments).toBe(0);
    });
    expect(db.roomSeq).toBe(0);
    expect(cardPosts).toBe(1);
    expect(uploadedFilenames).toHaveLength(1);
    expect(uploadedFilenames[0]).toMatch(/\.html$/);
    await sup2.stop();

    // Clear cooldown in DB and cold-start Process 3: MUST resume strictly at
    // sentHtmlAttachments=1, sentDocuments=0 (delivering ONLY summary.pdf, NEVER
    // re-sending Card B or HTML #0), and ONLY THEN advance watermark to 1!
    db.runtimeStatus = "connected";
    db.runtimeErrorCode = undefined;
    db.cooldownUntil = undefined;
    const sup3 = new ChannelSupervisor({
      teamHub: makeTeamHub(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPath,
      createAdapter: (binding) => makeAdapter(binding),
    });
    expect(await sup3.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(db.roomSeq).toBe(1);
    });
    expect(cardPosts).toBe(1);
    expect(textPosts).toBe(1);
    expect(uploadedFilenames).toHaveLength(2);
    expect(uploadedFilenames[0]).toMatch(/\.html$/);
    expect(uploadedFilenames[1]).toBe("summary.pdf");
    expect(db.pendingCard).toBeUndefined();
    expect(db.adapterState.active_card_ref).toBeUndefined();
    expect(db.adapterState.outbound_progress).toBeUndefined();
    expect(listOutboundIntentLedgerEntryFiles(ledgerPath)).toHaveLength(0);
    await sup3.stop();
  });
});
