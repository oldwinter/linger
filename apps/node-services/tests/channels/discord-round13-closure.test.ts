import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import { afterEach, describe, expect, it, vi } from "vitest";

import { channelCardDecisionTag } from "../../src/channels/card-ref.js";
import {
  deliverChannelEvent,
  parseOutboundEventProgress,
  type OutboundDeliveryContext,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery.js";
import {
  applyAuthoritativeBindingReadback,
  classifyDbCardForOwnConflictSettlement,
  OutboundIntentRecoveryLedger,
} from "../../src/channels/outbound-intent-ledger.js";
import {
  listOutboundIntentLedgerEntryFiles,
  loadOutboundIntentLedgerFile,
  resolveOutboundIntentLedgerDir,
} from "../../src/channels/outbound-intent-ledger-store.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import { applyReconciledBindingRoomUpdate } from "../../src/channels/supervisor-room-state.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
} from "../../src/channels/teamhub-client.js";
import {
  BOT_ID,
  type ControlledSocket,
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

const tempDirs: string[] = [];

function makeTempLedgerPath(): {
  readonly dir: string;
  readonly filePath: string;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-r13-ledger-"));
  tempDirs.push(dir);
  return { dir, filePath: path.join(dir, "outbound-intent-handoff.json") };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("PR #1684 Discord Codex Round 13 P1 closure invariants", () => {
  it("R13-P1-1: delayed R1 tok1 own-conflict settlement landing after room switch to R2/tok2 aborts state write-back and NEVER pollutes R2 watermark", async () => {
    const { filePath } = makeTempLedgerPath();
    const bindingId = "imc_r13_p1_1";
    const r1EventSeq = 50;
    const decB = "dec_r13_p1_1_card_b";
    const db = createStrictDb({
      roomId: "room_R1",
      roomSeq: 49,
      roomEpoch: 1,
    });
    const ledger = new OutboundIntentRecoveryLedger({
      persistPath: filePath,
      retryBaseMs: 5,
      logger: silentLogger(),
    });

    const settleStarted = deferred<void>();
    const releaseSettle = deferred<void>();
    let armIntentId: string | undefined;

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
      checkDecisionOpen: async (_id, decId) =>
        db.closedDecisionIds.has(decId) ? "closed" : "open",
      reportStatus: async () => true,
      reportStatusDetailed: async (_id, report) => {
        const prog = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (prog?.inFlightIntent?.intentId) {
          armIntentId = prog.inFlightIntent.intentId;
          return applyStrictCardIntentCas(db, report);
        }
        // Backfill write for B hits 409 because B closed concurrently.
        if (report.pending_card && !report.clear_pending_card) {
          return applyStrictCardIntentCas(db, report);
        }
        // Dedicated own-intent settlement for R1/tok1 commits on TeamHub, but
        // its HTTP response is delayed until AFTER reconcile switches runner to R2/tok2!
        if (
          report.expected_outbound_intent_id === armIntentId &&
          report.clear_pending_card
        ) {
          const res = applyStrictCardIntentCas(db, report);
          settleStarted.resolve();
          await releaseSettle.promise;
          return res;
        }
        return applyStrictCardIntentCas(db, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: async () => undefined,
    };

    const adapter = makeDiscordAdapterForBinding(
      makeBindingFromDb(bindingId, db),
      {
        onPost: async () => {
          // B closes concurrently while Discord 2xx returns.
          db.closedDecisionIds.add(decB);
          return Response.json({
            id: "dc_r13_p1_1_card_b",
            timestamp: new Date().toISOString(),
          });
        },
      },
    );

    const runner: OutboundRunnerState = {
      bindingId,
      adapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 49,
      pendingCard: undefined,
      initialOutboundSynced: true,
    };

    const deliveryPromise = deliverChannelEvent(
      runner,
      makeApprovalCardEvent(r1EventSeq, decB),
      {
        teamHub,
        logger: silentLogger(),
        setTypingBestEffort: () => {},
        intentLedger: ledger,
      },
      "room_R1",
    );

    await settleStarted.promise;

    // While R1's settlement 200 OK is still in flight, DB switches to R2/epoch=2
    // with foreign writer tok2 active at seq 1, and reconcile applies R2 to runner + ledger!
    db.roomId = "room_R2";
    db.roomEpoch = 2;
    db.roomSeq = 0;
    db.adapterState = {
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
          intentId: "tok2_r2_foreign",
          stage: "chunk",
          index: 0,
          roomId: "room_R2",
          roomSeq: 1,
          roomEpoch: 2,
        },
      },
    };
    const r2Binding = makeBindingFromDb(bindingId, db);
    const update = applyReconciledBindingRoomUpdate(runner, r2Binding);
    expect(update.roomSwitched).toBe(true);
    expect(update.detectedForeignIntent?.intentId).toBe("tok2_r2_foreign");
    const markedR2 = ledger.markForeignIntentWatch({
      bindingId,
      foreignIntentId: "tok2_r2_foreign",
      roomId: "room_R2",
      roomSeq: 1,
      roomEpoch: 2,
    });
    expect(markedR2).toBe(true);

    // Release delayed R1 tok1 settlement response!
    releaseSettle.resolve();
    const delivered = await deliveryPromise;
    expect(delivered).toBe(false);

    // R2 runner watermark MUST remain 0 (NEVER polluted by R1's seq 50!).
    expect(runner.roomId).toBe("room_R2");
    expect(runner.outboundRoomEpoch).toBe(2);
    expect(runner.outboundSeq).toBe(0);
    expect(runner.foreignIntentWatch?.intentId).toBe("tok2_r2_foreign");
    expect(runner.foreignIntentWatch?.roomId).toBe("room_R2");

    // R2 foreign_watch MUST remain intact in both memory and disk handoff file!
    expect(ledger.getForeignIntentWatch(bindingId)).toMatchObject({
      roomId: "room_R2",
      roomEpoch: 2,
      foreignIntentId: "tok2_r2_foreign",
    });
    expect(loadOutboundIntentLedgerFile(filePath)).toEqual([
      expect.objectContaining({
        kind: "foreign_watch",
        bindingId,
        roomId: "room_R2",
        roomEpoch: 2,
        observedIntentId: "tok2_r2_foreign",
      }),
    ]);

    // Subsequent R2 readback at seq 0 (after tok2 settles) MUST NOT be rejected as stale!
    db.adapterState = { dm_channel_id: DM_CHANNEL_ID };
    db.roomSeq = 1;
    const readbackAfterTok2 = applyAuthoritativeBindingReadback(
      runner,
      makeBindingFromDb(bindingId, db),
    );
    expect(readbackAfterTok2.staleSnapshot).toBeUndefined();
    expect(readbackAfterTok2.safeToContinue).toBe(true);
    expect(runner.outboundSeq).toBe(1);
  });

  it("R13-P1-2: shared local handoff file uses cross-process RMW lock so delayed Instance A R1 readback and shutdown NEVER clobber Instance B's R2 foreign_watch or other bindings (and evicts stale locks)", async () => {
    const { dir, filePath } = makeTempLedgerPath();
    const bindingId = "imc_r13_p1_2";
    const otherBindingId = "imc_r13_p1_2_other";

    // Instance A starts on R1/epoch=1 with a conflicted needs_readback entry.
    const ledgerA = new OutboundIntentRecoveryLedger({
      persistPath: filePath,
      retryBaseMs: 5,
      logger: silentLogger(),
    });
    const entryA = ledgerA.markConflictNeedsReadback({
      bindingId,
      intentId: "tok1_r1_inst_a",
      roomId: "room_R1",
      roomSeq: 10,
      roomEpoch: 1,
    });
    expect(entryA).toBeDefined();

    // Instance B shares the exact same handoff file.
    const ledgerB = new OutboundIntentRecoveryLedger({
      persistPath: filePath,
      retryBaseMs: 5,
      logger: silentLogger(),
    });

    const getStarted = deferred<void>();
    const releaseStaleGet = deferred<void>();
    const staleR1Db = createStrictDb({
      roomId: "room_R1",
      roomSeq: 9,
      roomEpoch: 1,
      adapterState: {
        dm_channel_id: DM_CHANNEL_ID,
        outbound_progress: {
          roomId: "room_R1",
          roomSeq: 10,
          sentChunks: 0,
          cardSent: false,
          cardPersisted: false,
          sentHtmlAttachments: 0,
          sentDocuments: 0,
          inFlightIntent: {
            intentId: "tok_r1_stale_foreign",
            stage: "chunk",
            index: 0,
            roomId: "room_R1",
            roomSeq: 10,
            roomEpoch: 1,
          },
        },
      },
    });

    const runnerA: OutboundRunnerState = {
      bindingId,
      adapter: makeDiscordAdapterForBinding(
        makeBindingFromDb(bindingId, staleR1Db),
        {},
      ),
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 9,
      pendingCard: undefined,
    };

    const settleAPromise = ledgerA.settlePendingForRunner(runnerA, {
      teamHub: {
        listEnabledBindings: async () => {
          getStarted.resolve();
          await releaseStaleGet.promise;
          return [makeBindingFromDb(bindingId, staleR1Db)];
        },
        reportStatus: async () => true,
      },
      logger: silentLogger(),
    });

    await getStarted.promise;

    // While Instance A's R1 GET is delayed, Instance B writes R2/epoch=2/tok2
    // foreign_watch for bindingId AND an unrelated entry for otherBindingId!
    expect(
      ledgerB.markForeignIntentWatch({
        bindingId,
        foreignIntentId: "tok2_r2_inst_b",
        roomId: "room_R2",
        roomSeq: 1,
        roomEpoch: 2,
      }),
    ).toBe(true);
    ledgerB.recordPending({
      kind: "zero_post_revoke",
      bindingId: otherBindingId,
      intentId: "tok_other_binding",
      roomId: "room_other",
      roomSeq: 3,
      roomEpoch: 1,
      confirmedProgress: {
        roomId: "room_other",
        roomSeq: 3,
        sentChunks: 0,
        cardSent: false,
        cardPersisted: false,
        sentHtmlAttachments: 0,
        sentDocuments: 0,
      },
    });

    // Release Instance A's stale R1 GET!
    releaseStaleGet.resolve();
    expect(await settleAPromise).toBe(false);

    // Instance A MUST have refused to overwrite disk and hydrated Instance B's R2 foreign_watch.
    expect(ledgerA.getForeignIntentWatch(bindingId)).toMatchObject({
      roomId: "room_R2",
      roomEpoch: 2,
      foreignIntentId: "tok2_r2_inst_b",
    });

    // Direct stale markForeignIntentWatch + shutdown persistSnapshot from a stale
    // Instance C (that never saw R2) MUST ALSO preserve R2 foreign_watch AND otherBindingId!
    const staleC = new OutboundIntentRecoveryLedger({
      retryBaseMs: 5,
      logger: silentLogger(),
    });
    const staleEntryC = staleC.markConflictNeedsReadback({
      bindingId,
      intentId: "tok1_r1_inst_a",
      roomId: "room_R1",
      roomSeq: 10,
      roomEpoch: 1,
    });
    expect(staleEntryC).toBeDefined();
    expect(
      ledgerA.markForeignIntentWatch({
        bindingId,
        foreignIntentId: "tok_r1_stale_foreign",
        roomId: "room_R1",
        roomSeq: 10,
        roomEpoch: 1,
        expectedEntry: entryA,
      }),
    ).toBe(false);
    ledgerA.persistSnapshot();

    const persistedAfterA = loadOutboundIntentLedgerFile(filePath);
    expect(persistedAfterA).toHaveLength(2);
    expect(persistedAfterA).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "foreign_watch",
          bindingId,
          roomId: "room_R2",
          roomEpoch: 2,
          observedIntentId: "tok2_r2_inst_b",
        }),
        expect.objectContaining({
          kind: "zero_post_revoke",
          bindingId: otherBindingId,
          intentId: "tok_other_binding",
          roomId: "room_other",
          roomEpoch: 1,
        }),
      ]),
    );

    // Zero shared lock dependency (R14-P1-5): even if a legacy stale `.lock`
    // file sits next to `filePath`, per-entry isolated atomic files in
    // `<filePath>.d/` complete immediately with `0600` mode and NEVER touch or
    // steal locks.
    const lockPath = `${filePath}.lock`;
    writeFileSync(
      lockPath,
      JSON.stringify({
        pid: 999_999,
        token: "dead-lock-token",
        createdAt: Date.now() - 60_000,
      }),
      { mode: 0o600 },
    );
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockPath, oldTime, oldTime);

    expect(ledgerB.clearBinding(otherBindingId)).toBe(true);
    const persistedAfterRecovery = loadOutboundIntentLedgerFile(filePath);
    expect(persistedAfterRecovery).toEqual([
      expect.objectContaining({
        kind: "foreign_watch",
        bindingId,
        roomId: "room_R2",
        roomEpoch: 2,
        observedIntentId: "tok2_r2_inst_b",
      }),
    ]);
    const entryFilesAfterRecovery =
      listOutboundIntentLedgerEntryFiles(filePath);
    expect(entryFilesAfterRecovery).toHaveLength(1);
    if (process.platform !== "win32") {
      expect(
        statSync(
          path.join(
            resolveOutboundIntentLedgerDir(filePath),
            entryFilesAfterRecovery[0]!,
          ),
        ).mode & 0o777,
      ).toBe(0o600);
    }
    const ledgerDirEntries = readdirSync(
      resolveOutboundIntentLedgerDir(filePath),
    );
    expect(ledgerDirEntries).toHaveLength(1);
    expect(ledgerDirEntries[0]).toMatch(/^watch__.*\.json$/);
    expect(
      ledgerDirEntries.some(
        (name) => name.endsWith(".tmp") || name.endsWith(".lock"),
      ),
    ).toBe(false);
    expect(readdirSync(dir).includes("outbound-intent-handoff.json.d")).toBe(
      true,
    );
  });

  it("R13-P1-3: uncaptured old card A with only newer Card C ref (and B trailing-media post_commit 503 replay) NEVER clears newer third-party Card C", async () => {
    // Part A: classifyDbCardForOwnConflictSettlement strict proven-(A|B) clear target invariant.
    const decB = "dec_r13_p1_3_b";
    const decC = "dec_r13_p1_3_c";
    const decA = "dec_r13_p1_3_a";
    const refC = {
      tag: channelCardDecisionTag(decC),
      decisionId: decC,
      kind: "approval",
      version: 1,
      messageId: "dc_msg_c",
    };
    const dueTransitionB = {
      roomId: "room_R1",
      roomSeq: 10,
      decisionId: decB,
      version: 1,
      cardKind: "approval" as const,
    };

    // Uncaptured A + NULL dbCard + newer Card C ref + due transition for B:
    // MUST NEVER select Card C as clearDecisionId or set clearActiveCardRef=true!
    const refOnlyDecision = classifyDbCardForOwnConflictSettlement({
      dbCard: undefined,
      dbRef: refC,
      dbTransition: dueTransitionB,
      dbWatermark: 9,
      ownRoomId: "room_R1",
      ownRoomSeq: 10,
      targetDecisionId: decB,
      supersededDecisionId: undefined,
    });
    expect(refOnlyDecision).toEqual({
      clearDecisionId: decB,
      clearActiveCardRef: false,
      preserveDbCard: true,
    });

    // Uncaptured A + legacy/origin-less third-party Card C in dbCard + due transition for B:
    // MUST ALSO preserve Card C!
    const cardCWithoutOrigin: PendingCardState = {
      kind: "approval",
      decisionId: decC,
      decisionKind: "runtime_permission",
      version: 1,
      title: "Card C",
    };
    const originlessCardCDecision = classifyDbCardForOwnConflictSettlement({
      dbCard: cardCWithoutOrigin,
      dbRef: refC,
      dbTransition: dueTransitionB,
      dbWatermark: 9,
      ownRoomId: "room_R1",
      ownRoomSeq: 10,
      targetDecisionId: decB,
      supersededDecisionId: undefined,
    });
    expect(originlessCardCDecision).toEqual({
      clearDecisionId: decB,
      clearActiveCardRef: false,
      preserveDbCard: true,
    });

    // Captured old Card A ref IS still cleared cleanly by A's exact decision ID!
    const capturedADecision = classifyDbCardForOwnConflictSettlement({
      dbCard: undefined,
      dbRef: {
        tag: channelCardDecisionTag(decA),
        decisionId: decA,
        kind: "approval",
        version: 1,
        messageId: "dc_msg_a",
      },
      dbTransition: dueTransitionB,
      dbWatermark: 9,
      ownRoomId: "room_R1",
      ownRoomSeq: 10,
      targetDecisionId: decB,
      supersededDecisionId: decA,
    });
    expect(capturedADecision).toEqual({
      clearDecisionId: decA,
      clearActiveCardRef: true,
      preserveDbCard: false,
    });

    // Part B: Card B + trailing document -> card persisted, document sent, final
    // post_commit hits two consecutive 503s -> B closes & newer Card C installs in DB ->
    // replay settles closed B WITHOUT unconditionally wiping Card C or C's active_card_ref!
    const bindingId = "imc_r13_p1_3_replay";
    const db = createStrictDb({
      roomId: "room_R1",
      roomSeq: 9,
      roomEpoch: 1,
    });
    const ledger = new OutboundIntentRecoveryLedger({
      retryBaseMs: 5,
      logger: silentLogger(),
    });
    const observedReports: InternalIMChannelStatusReport[] = [];
    let failPostCommitCount = 0;

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
      checkDecisionOpen: async (_id, decId) =>
        db.closedDecisionIds.has(decId) ? "closed" : "open",
      reportStatus: async () => true,
      reportStatusDetailed: async (_id, report) => {
        observedReports.push(structuredClone(report));
        // Fail both initial post_commit attempts with HTTP 503 after doc is sent.
        if (report.outbound_room_seq === 10 && failPostCommitCount < 2) {
          failPostCommitCount += 1;
          return { ok: false, reason: "uncertain", status: 503 };
        }
        return applyStrictCardIntentCas(db, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: async () => undefined,
      downloadDocument: async () => ({
        bytes: new TextEncoder().encode("release-notes"),
        filename: "notes.txt",
        mediaType: "text/plain",
      }),
    };

    const adapter = makeDiscordAdapterForBinding(
      makeBindingFromDb(bindingId, db),
      {
        onPost: async () =>
          Response.json({
            id: "dc_r13_p1_3_msg_b",
            timestamp: new Date().toISOString(),
          }),
      },
    );
    const runner: OutboundRunnerState = {
      bindingId,
      adapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 9,
      pendingCard: undefined,
      initialOutboundSynced: true,
    };

    const eventBWithDoc: InternalIMChannelOutboundEvent = {
      ...makeApprovalCardEvent(10, decB),
      documents: [
        {
          document_id: "doc_r13_1",
          filename: "notes.txt",
          media_type: "text/plain",
        },
      ],
    };

    const deliveryCtx: OutboundDeliveryContext = {
      teamHub,
      logger: silentLogger(),
      setTypingBestEffort: () => {},
      intentLedger: ledger,
    };

    // First attempt: card B sent & persisted, doc sent, final post_commit hits 2x 503.
    const firstAttemptOk = await deliverChannelEvent(
      runner,
      eventBWithDoc,
      deliveryCtx,
      "room_R1",
    );
    expect(firstAttemptOk).toBe(false);
    expect(failPostCommitCount).toBe(2);
    expect(db.roomSeq).toBe(9);

    // Concurrently, Card B closes and newer third-party Card C installs in DB!
    db.closedDecisionIds.add(decB);
    const cardC: PendingCardState = {
      kind: "approval",
      decisionId: decC,
      decisionKind: "runtime_permission",
      version: 1,
      title: "Newer Card C",
    };
    db.pendingCard = cardC as unknown as Record<string, unknown>;
    db.adapterState = {
      ...db.adapterState,
      active_card_ref: refC,
    };

    // Replay event B: ledger settles post_2xx_checkpoint (clearing doc intent),
    // then deliverChannelEvent sees B is closed and settles closed B at seq 10!
    const replayOk = await deliverChannelEvent(
      runner,
      eventBWithDoc,
      deliveryCtx,
      "room_R1",
    );
    expect(replayOk).toBe(true);
    expect(db.roomSeq).toBe(10);

    // Every closed-card clear report MUST carry explicit clear_pending_card_decision_id
    // scoped to B (NEVER unscoped!) and DB + runner + adapter MUST keep Card C intact!
    const closedClears = observedReports.filter(
      (r) => r.clear_pending_card === true && r.outbound_room_seq === 10,
    );
    expect(closedClears).toHaveLength(1);
    expect(closedClears[0]?.clear_pending_card_decision_id).toBe(decB);
    expect(db.pendingCard?.decisionId).toBe(decC);
    expect(db.adapterState.active_card_ref).toEqual(refC);
    expect(runner.pendingCard?.decisionId).toBe(decC);
    expect(runner.initialActiveCardRef).toEqual(refC);
    expect(adapter.getPendingCardStatePatch(cardC)).toEqual({
      active_card_ref: expect.objectContaining({
        decisionId: decC,
        messageId: "dc_msg_c",
      }),
    });
  });

  it("R13-P1-4 / R14-P1-7: when SQL CAS preserves newer Card C during settlement, real ChannelSupervisor + supervisor-card-state + Discord interactions sync and lazily hydrate ref-only Card C with epoch-guarded readback so same-watermark clicks submit C and NEVER strip C's buttons", async () => {
    for (const mode of [
      "authoritative_response",
      "authoritative_ref_only",
      "legacy_readback",
    ] as const) {
      const bindingId = `imc_r13_p1_4_${mode}`;
      const decB = `dec_r13_p1_4_b_${mode}`;
      const decC = `dec_r13_p1_4_c_${mode}`;
      const cardCMessageId = `dc_msg_c_${mode}`;
      const cardC: PendingCardState = {
        kind: "approval",
        decisionId: decC,
        decisionKind: "runtime_permission",
        version: 1,
        title: "Live Card C",
      };
      const refC = {
        tag: channelCardDecisionTag(decC),
        decisionId: decC,
        kind: "approval",
        version: 1,
        messageId: cardCMessageId,
      };
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 9,
        roomEpoch: 1,
      });

      let armIntentId: string | undefined;
      let injectedCardC = false;
      const strippedButtonPatches: Record<string, unknown>[] = [];
      const ephemeralFollowups: Record<string, unknown>[] = [];
      const decidedCards: Array<{ decisionId: string; decision?: string }> = [];
      let patchesBeforeDecide = -1;
      let sock: ControlledSocket | undefined;
      let cardBEventSent = false;

      const cardBEvent = makeApprovalCardEvent(10, decB);
      const cardCEvent = makeApprovalCardEvent(10, decC);

      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
        verifyBindingActive: async () => "active",
        checkDecisionOpen: async (_id, decId) =>
          db.closedDecisionIds.has(decId) ? "closed" : "open",
        decideCard: async (_id, decisionId, req) => {
          patchesBeforeDecide = strippedButtonPatches.length;
          decidedCards.push({
            decisionId,
            ...(req.decision ? { decision: req.decision } : {}),
          });
          return "ok";
        },
        reportStatus: async (_id, report) =>
          applyStrictCardIntentCas(db, report).ok,
        reportStatusDetailed: async (_id, report) => {
          const prog = parseOutboundEventProgress(
            report.adapter_state_patch?.outbound_progress,
          );
          if (prog?.inFlightIntent?.intentId) {
            armIntentId = prog.inFlightIntent.intentId;
            return applyStrictCardIntentCas(db, report);
          }
          // Right before the own-intent settlement PUT executes in SQL (after
          // read-back already ran and saw no Card C yet!), install newer Card C
          // in DB at the SAME watermark so SQL CAS protects Card C!
          if (
            report.expected_outbound_intent_id === armIntentId &&
            report.clear_pending_card &&
            !injectedCardC
          ) {
            injectedCardC = true;
            db.pendingCard =
              mode === "authoritative_ref_only"
                ? undefined
                : (cardC as unknown as Record<string, unknown>);
            db.adapterState = {
              ...db.adapterState,
              active_card_ref: refC,
            };
            const applied = applyStrictCardIntentCas(db, report);
            if (mode === "legacy_readback" && applied.ok) {
              return { ok: true };
            }
            return applied;
          }
          return applyStrictCardIntentCas(db, report);
        },
        ingestInbound: acceptInbound,
        listOutbound: async (_id, afterSeq) => {
          // Initial drain (afterSeq=9) delivers Card B (seq 10). Once Card C is
          // preserved ref-only at watermark 10, epoch-guarded lazy readback
          // queries same-room outbound history (afterSeq=0) and hydrates Card C!
          const items: InternalIMChannelOutboundEvent[] = [];
          if (afterSeq < 10) {
            if (!cardBEventSent || afterSeq === 0) {
              items.push(cardBEvent);
            }
            if (injectedCardC && afterSeq === 0) {
              items.push(cardCEvent);
            }
          }
          return {
            room_id: db.roomId,
            another_me_actor_id: "bot_1",
            human_actor_id: "human_1",
            latest_room_seq: 10,
            has_more: false,
            items,
          };
        },
      };

      const supervisor = new ChannelSupervisor({
        teamHub,
        logger: silentLogger(),
        intentFlushRetryBaseMs: 5,
        createAdapter: (binding) =>
          makeDiscordAdapterForBinding(binding, {
            onSocket: (s) => {
              sock = s;
            },
            onPost: async () => {
              cardBEventSent = true;
              db.closedDecisionIds.add(decB);
              return Response.json({
                id: `dc_msg_b_${mode}`,
                timestamp: new Date().toISOString(),
              });
            },
            onPatch: async (_url, body) => {
              if (
                Array.isArray(body.components) &&
                body.components.length === 0
              ) {
                strippedButtonPatches.push(body);
              }
              return Response.json({ id: cardCMessageId });
            },
            onFollowup: async (body) => {
              ephemeralFollowups.push(body);
              return Response.json({ id: "dc_followup_r13" });
            },
          }),
      });

      expect(await supervisor.reconcile()).toBe(1);
      await vi.waitFor(() => expect(sock).toBeDefined());
      sock!.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
      sock!.emit({
        op: 0,
        s: 1,
        t: "READY",
        d: { session_id: `sess_${mode}`, user: { id: BOT_ID } },
      });

      await vi.waitFor(() => {
        expect(injectedCardC).toBe(true);
        expect(db.roomSeq).toBe(10);
      });

      // SQL CAS protected Card C in DB!
      expect(db.adapterState.active_card_ref).toEqual(refC);
      if (mode !== "authoritative_ref_only") {
        expect(db.pendingCard?.decisionId).toBe(decC);
      } else {
        expect(db.pendingCard).toBeUndefined();
      }

      // Emit a REAL Discord button click on Card C through the FULL
      // DiscordBotAdapter -> interactions.ts -> ChannelSupervisor.#handleCardAction
      // -> executeRunnerCardAction -> checkCardActionTargetState ->
      // refreshUnhydratedActiveCardRefFromTeamHub -> decideCard pipeline!
      sock!.emit({
        op: 0,
        s: 2,
        t: "INTERACTION_CREATE",
        d: {
          id: `ix_c_${mode}`,
          application_id: BOT_ID,
          token: `tok_ix_c_${mode}`,
          type: 3,
          channel_id: DM_CHANNEL_ID,
          channel: { id: DM_CHANNEL_ID, type: 1 },
          user: { id: OWNER_ID, username: "owner" },
          message: { id: cardCMessageId, channel_id: DM_CHANNEL_ID },
          data: {
            custom_id: `ap:${channelCardDecisionTag(decC)}:1:1`,
            component_type: 2,
          },
        },
      });
      await vi.waitFor(() => {
        expect(decidedCards).toEqual([
          { decisionId: decC, decision: "approve" },
        ]);
      });
      // Must have hydrated and submitted Card C directly (0 stale button-strip
      // patches BEFORE decideCard and 0 "This prompt is no longer active." notices).
      expect(patchesBeforeDecide).toBe(0);
      expect(ephemeralFollowups).toEqual([]);

      await supervisor.stop();
    }
  });

  it("R13-P1-5: arming a new inFlightIntent atomically rejects with 409 when another writer's tok2 is active, leaves tok2 intact, issues ZERO Discord POSTs, and enters persisted read-only foreign_watch", async () => {
    const { filePath } = makeTempLedgerPath();
    const bindingId = "imc_r13_p1_5";
    const db = createStrictDb({
      roomId: "room_R1",
      roomSeq: 4,
      roomEpoch: 1,
      // Writer B has already armed tok2 on seq 5 while Writer A's retry timer wakes up!
      adapterState: {
        dm_channel_id: DM_CHANNEL_ID,
        outbound_progress: {
          roomId: "room_R1",
          roomSeq: 5,
          sentChunks: 0,
          cardSent: false,
          cardPersisted: false,
          sentHtmlAttachments: 0,
          sentDocuments: 0,
          inFlightIntent: {
            intentId: "tok2_writer_b_active",
            stage: "chunk",
            index: 0,
            roomId: "room_R1",
            roomSeq: 5,
            roomEpoch: 1,
          },
        },
      },
    });
    const ledger = new OutboundIntentRecoveryLedger({
      persistPath: filePath,
      retryBaseMs: 5,
      logger: silentLogger(),
    });

    let discordPosts = 0;
    const armStatuses: number[] = [];
    const scheduledDelays: number[] = [];

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
      reportStatus: async () => true,
      reportStatusDetailed: async (_id, report) => {
        const res = applyStrictCardIntentCas(db, report);
        const prog = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (prog?.inFlightIntent) {
          armStatuses.push(res.ok ? 200 : res.status);
        }
        return res;
      },
      ingestInbound: acceptInbound,
      listOutbound: async () => undefined,
    };

    const adapter = makeDiscordAdapterForBinding(
      makeBindingFromDb(bindingId, db),
      {
        onPost: async () => {
          discordPosts += 1;
          return Response.json({
            id: "dc_should_never_post",
            timestamp: new Date().toISOString(),
          });
        },
      },
    );

    // Writer A wakes up from a cooldown retry with NO local inFlightIntent and NO foreign watch yet.
    const runnerA: OutboundRunnerState = {
      bindingId,
      adapter,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 4,
      pendingCard: undefined,
      initialOutboundSynced: true,
    };

    const event5: InternalIMChannelOutboundEvent = {
      room_seq: 5,
      event_type: "message_created",
      message_id: "msg_r13_p1_5",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Single-delivery text under mutual exclusion",
    };

    const deliveryCtx: OutboundDeliveryContext = {
      teamHub,
      logger: silentLogger(),
      setTypingBestEffort: () => {},
      scheduleRetry: (_runner, delayMs) => {
        scheduledDelays.push(delayMs);
      },
      intentLedger: ledger,
    };

    const delivered = await deliverChannelEvent(
      runnerA,
      event5,
      deliveryCtx,
      "room_R1",
    );
    expect(delivered).toBe(false);

    // Arming attempt MUST have been rejected atomically with HTTP 409!
    expect(armStatuses).toEqual([409]);
    // ZERO physical Discord POSTs!
    expect(discordPosts).toBe(0);
    // Writer B's active tok2 MUST remain 100% untouched in DB!
    expect(
      parseOutboundEventProgress(db.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe("tok2_writer_b_active");
    // Writer A MUST have entered read-only foreign_watch(tok2) in memory AND on disk!
    expect(runnerA.outboundProgress).toBeUndefined();
    expect(runnerA.foreignIntentWatch).toMatchObject({
      intentId: "tok2_writer_b_active",
      roomId: "room_R1",
      roomSeq: 5,
      roomEpoch: 1,
    });
    expect(ledger.getForeignIntentWatch(bindingId)).toMatchObject({
      foreignIntentId: "tok2_writer_b_active",
      roomId: "room_R1",
      roomEpoch: 1,
    });
    expect(loadOutboundIntentLedgerFile(filePath)).toEqual([
      expect.objectContaining({
        kind: "foreign_watch",
        bindingId,
        roomId: "room_R1",
        roomEpoch: 1,
        observedIntentId: "tok2_writer_b_active",
      }),
    ]);
    expect(scheduledDelays.length).toBeGreaterThan(0);

    // Subsequent poll while tok2 is still live stays strictly read-only (0 arming PUTs, 0 POSTs).
    const pollWhileLive = await deliverChannelEvent(
      runnerA,
      event5,
      deliveryCtx,
      "room_R1",
    );
    expect(pollWhileLive).toBe(false);
    expect(armStatuses).toEqual([409]);
    expect(discordPosts).toBe(0);

    // Once Writer B settles tok2 and commits seq=5, Writer A cleanly converges with 0 duplicate POSTs!
    const settledByB = applyStrictCardIntentCas(db, {
      outbound_room_id: "room_R1",
      expected_outbound_room_id: "room_R1",
      expected_outbound_room_epoch: 1,
      expected_outbound_intent_id: "tok2_writer_b_active",
      outbound_room_seq: 5,
      adapter_state_patch: { outbound_progress: null },
    });
    expect(settledByB.ok).toBe(true);

    const converged = await deliverChannelEvent(
      runnerA,
      event5,
      deliveryCtx,
      "room_R1",
    );
    expect(converged).toBe(true);
    expect(runnerA.outboundSeq).toBe(5);
    expect(runnerA.foreignIntentWatch).toBeUndefined();
    expect(discordPosts).toBe(0);
    expect(loadOutboundIntentLedgerFile(filePath)).toEqual([]);
  });
});
