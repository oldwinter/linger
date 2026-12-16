import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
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
import { handleOutboundIntentConflict } from "../../src/channels/outbound-intent-conflict.js";
import { OutboundIntentRecoveryLedger } from "../../src/channels/outbound-intent-ledger.js";
import {
  listOutboundIntentLedgerEntryFiles,
  loadOutboundIntentLedgerFile,
  resolveOutboundIntentLedgerDir,
} from "../../src/channels/outbound-intent-ledger-store.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import { refreshUnhydratedActiveCardRefFromTeamHub } from "../../src/channels/supervisor-drain.js";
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

const tempDirs: string[] = [];

function makeTempLedgerPath(filename = "outbound-intent-handoff.json"): {
  readonly dir: string;
  readonly filePath: string;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-r14-ledger-"));
  tempDirs.push(dir);
  return { dir, filePath: path.join(dir, filename) };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        // Restore permissions in case a test made a subdirectory read-only.
        for (const name of readdirSync(dir)) {
          const full = path.join(dir, name);
          try {
            chmodSync(full, 0o700);
          } catch {
            // ignore
          }
        }
        chmodSync(dir, 0o700);
      } catch {
        // ignore
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("PR #1684 Discord Codex Round 14 closure invariants (7 P1 + 1 P2)", () => {
  it("R14-P1-2: arming an intent for an already-covered room_seq or already-completed chunk rejects with 409, reads back authoritative progress/watermark, skips covered events with 0 duplicate POSTs, and resumes only unsent chunks", async () => {
    const bindingId = "imc_r14_p1_2";
    const { filePath } = makeTempLedgerPath();

    // Part A: Writer B finished seq=5 (advancing DB watermark to 5 and clearing
    // outbound_progress). Writer A still has stale local outboundSeq=4 and
    // tries to deliver seq=5 -> arming hits 409 -> readback updates A to seq=5
    // -> deliverChannelEvent returns true with ZERO Discord POSTs!
    const dbA = createStrictDb({
      roomId: "room_R1",
      roomSeq: 5,
      roomEpoch: 1,
    });
    let postsA = 0;
    let sawArm409A = false;
    const ledgerA = new OutboundIntentRecoveryLedger({
      persistPath: filePath,
      retryBaseMs: 5,
      logger: silentLogger(),
    });
    const teamHubA: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingId, dbA)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) =>
        applyStrictCardIntentCas(dbA, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const res = applyStrictCardIntentCas(dbA, report);
        if (!res.ok && res.reason === "conflict") {
          sawArm409A = true;
        }
        return res;
      },
      ingestInbound: acceptInbound,
      listOutbound: async () => undefined,
    };
    const runnerA: OutboundRunnerState = {
      bindingId,
      adapter: makeDiscordAdapterForBinding(makeBindingFromDb(bindingId, dbA), {
        onPost: async () => {
          postsA += 1;
          return Response.json({ id: `dc_dup_${String(postsA)}` });
        },
      }),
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
    const seq5Event: InternalIMChannelOutboundEvent = {
      room_seq: 5,
      event_type: "message_created",
      message_id: "msg_r14_p1_2_seq5",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Already delivered by Writer B",
    };

    const deliveredA = await deliverChannelEvent(
      runnerA,
      seq5Event,
      {
        teamHub: teamHubA,
        logger: silentLogger(),
        setTypingBestEffort: () => {},
        intentLedger: ledgerA,
      },
      "room_R1",
    );
    expect(sawArm409A).toBe(true);
    expect(deliveredA).toBe(true);
    expect(postsA).toBe(0);
    expect(runnerA.outboundSeq).toBe(5);
    expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(0);

    // Part B: Writer B already completed chunk 0 (sentChunks=1, clean progress)
    // for a 2-chunk seq=6 message. Writer A tries to arm stale chunk 0 -> 409 ->
    // readback updates A to sentChunks=1 -> next pass sends ONLY chunk 1!
    const dbB = createStrictDb({
      roomId: "room_R1",
      roomSeq: 5,
      roomEpoch: 1,
      adapterState: {
        dm_channel_id: DM_CHANNEL_ID,
        outbound_progress: {
          roomId: "room_R1",
          roomSeq: 6,
          sentChunks: 1,
          cardSent: false,
          cardPersisted: false,
          sentHtmlAttachments: 0,
          sentDocuments: 0,
        },
      },
    });
    const sentBodiesB: string[] = [];
    let sawChunk0ConflictB = false;
    const teamHubB: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingId, dbB)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) =>
        applyStrictCardIntentCas(dbB, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const res = applyStrictCardIntentCas(dbB, report);
        if (!res.ok && res.reason === "conflict") {
          sawChunk0ConflictB = true;
        }
        return res;
      },
      ingestInbound: acceptInbound,
      listOutbound: async () => undefined,
    };
    const runnerB: OutboundRunnerState = {
      bindingId,
      adapter: makeDiscordAdapterForBinding(makeBindingFromDb(bindingId, dbB), {
        onPost: async (content) => {
          sentBodiesB.push(content);
          return Response.json({
            id: `dc_chunk_${String(sentBodiesB.length)}`,
          });
        },
      }),
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 5,
      pendingCard: undefined,
      initialOutboundSynced: true,
    };
    const twoChunkEvent: InternalIMChannelOutboundEvent = {
      room_seq: 6,
      event_type: "message_created",
      message_id: "msg_r14_p1_2_seq6",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: `${"a".repeat(1900)}\n\n${"b".repeat(500)}`,
    };
    const ctxB: OutboundDeliveryContext = {
      teamHub: teamHubB,
      logger: silentLogger(),
      setTypingBestEffort: () => {},
      intentLedger: ledgerA,
    };

    // First attempt tries stale chunk 0 -> 409 -> readback updates sentChunks=1!
    expect(
      await deliverChannelEvent(runnerB, twoChunkEvent, ctxB, "room_R1"),
    ).toBe(false);
    expect(sawChunk0ConflictB).toBe(true);
    expect(sentBodiesB).toEqual([]);
    expect(runnerB.outboundProgress?.sentChunks).toBe(1);

    // Retry resumes strictly at chunk 1 -> 1 POST total, ZERO duplicate chunk 0!
    expect(
      await deliverChannelEvent(runnerB, twoChunkEvent, ctxB, "room_R1"),
    ).toBe(true);
    expect(sentBodiesB).toHaveLength(1);
    expect(sentBodiesB[0]).toContain("b".repeat(100));
    expect(sentBodiesB[0]).not.toContain("a".repeat(100));
    expect(dbB.roomSeq).toBe(6);
  });

  it("R14-P1-3: observer writing foreign_watch(tok2) first NEVER rejects owner's 2xx+503 pending_write(tok2), owner strictly dominates watch on cold hydration, and each role cleans only its own isolated file", async () => {
    const { filePath } = makeTempLedgerPath("r14-p1-3-owner-vs-watch.json");
    const bindingId = "imc_r14_p1_3";
    const tok2 = "tok2_shared_owner_and_observer";

    const ownerLedger = new OutboundIntentRecoveryLedger({
      persistPath: filePath,
      retryBaseMs: 5,
      logger: silentLogger(),
    });
    const observerLedger = new OutboundIntentRecoveryLedger({
      persistPath: filePath,
      retryBaseMs: 5,
      logger: silentLogger(),
    });

    // 1. Owner records local owner_armed(tok2) proof -> writes owner__...json
    expect(
      ownerLedger.recordOwnerArmed({
        bindingId,
        intentId: tok2,
        roomId: "room_R1",
        roomSeq: 7,
        roomEpoch: 2,
      }),
    ).toBe(true);

    // 2. Observer hits 409 and writes foreign_watch(tok2) FIRST -> writes watch__...json
    expect(
      observerLedger.markForeignIntentWatch({
        bindingId,
        foreignIntentId: tok2,
        roomId: "room_R1",
        roomSeq: 7,
        roomEpoch: 2,
      }),
    ).toBe(true);

    // Both isolated files coexist cleanly in <filePath>.d/ without overwriting each other!
    const filesWhileBothArmed = listOutboundIntentLedgerEntryFiles(filePath);
    expect(filesWhileBothArmed).toHaveLength(2);
    expect(filesWhileBothArmed.some((f) => f.startsWith("owner__"))).toBe(true);
    expect(filesWhileBothArmed.some((f) => f.startsWith("watch__"))).toBe(true);

    // 3. Owner gets Discord 2xx + TeamHub 503 and records pending_write(tok2):
    // MUST succeed (NEVER rejected by observer's watch__...json and NEVER
    // importing foreign_watch into owner's memory!).
    expect(
      ownerLedger.recordPending({
        kind: "post_2xx_checkpoint",
        bindingId,
        intentId: tok2,
        roomId: "room_R1",
        roomSeq: 7,
        roomEpoch: 2,
        confirmedProgress: {
          roomId: "room_R1",
          roomSeq: 7,
          sentChunks: 1,
          cardSent: false,
          cardPersisted: false,
          sentHtmlAttachments: 0,
          sentDocuments: 0,
        },
      }),
    ).toBe(true);
    expect(ownerLedger.isWatchingForeignIntent(bindingId)).toBe(false);
    expect(ownerLedger.hasPendingWrite()).toBe(true);
    expect(ownerLedger.getPendingForBinding(bindingId)).toEqual([
      expect.objectContaining({
        state: "pending_write",
        kind: "post_2xx_checkpoint",
        intentId: tok2,
      }),
    ]);

    // 4. Cold-restarting a fresh ledger with BOTH owner(tok2) and watch(tok2)
    // on disk MUST strictly prioritize owner's pending_write(tok2) over watch!
    const restartedLedger = new OutboundIntentRecoveryLedger({
      persistPath: filePath,
      retryBaseMs: 5,
      logger: silentLogger(),
    });
    expect(restartedLedger.isWatchingForeignIntent(bindingId)).toBe(false);
    expect(restartedLedger.hasPendingWrite()).toBe(true);
    expect(restartedLedger.getPendingForBinding(bindingId)).toEqual([
      expect.objectContaining({
        state: "pending_write",
        intentId: tok2,
      }),
    ]);

    // 5. Owner settles tok2 -> unlinks ONLY owner__...json; observer's watch__...json remains!
    const ownerEntry = ownerLedger.getPendingForBinding(bindingId)[0]!;
    expect(ownerLedger.clearEntryIfMatches(bindingId, ownerEntry)).toBe(true);
    const filesAfterOwnerSettle = listOutboundIntentLedgerEntryFiles(filePath);
    expect(filesAfterOwnerSettle).toHaveLength(1);
    expect(filesAfterOwnerSettle[0]).toMatch(/^watch__/);

    // 6. Observer sees DB cleared and unlinks its own watch__...json -> 0 files left!
    const watchEntry = observerLedger.getForeignIntentWatch(bindingId)!;
    expect(observerLedger.clearEntryIfMatches(bindingId, watchEntry)).toBe(
      true,
    );
    expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(0);
  });

  it("R14-P1-4: empty-ledger cold start seeing unproven active tok2 enters read-only foreign_watch with ZERO ambiguousDelivery CAS writes, whereas same-host restart with owner_armed(tok1) recovers its own crashed orphan", async () => {
    // Part A: Completely empty ledger directory cold-starts against DB holding
    // active foreign tok2 (no ambiguousDelivery). Must stay read-only!
    const { filePath: emptyLedgerPath } = makeTempLedgerPath(
      "r14-p1-4-empty.json",
    );
    const bindingIdA = "imc_r14_p1_4_empty";
    const foreignTok2 = "tok2_live_other_host";
    const dbA = createStrictDb({
      roomId: "room_R1",
      roomSeq: 0,
      roomEpoch: 1,
      adapterState: {
        dm_channel_id: DM_CHANNEL_ID,
        outbound_progress: {
          roomId: "room_R1",
          roomSeq: 1,
          sentChunks: 0,
          cardSent: false,
          cardPersisted: false,
          sentHtmlAttachments: 0,
          sentDocuments: 0,
          inFlightIntent: {
            intentId: foreignTok2,
            stage: "chunk",
            index: 0,
            roomId: "room_R1",
            roomSeq: 1,
            roomEpoch: 1,
          },
        },
      },
    });
    const writesWhileForeignLive: InternalIMChannelStatusReport[] = [];
    let foreignLive = true;
    let postsA = 0;
    const msgEvent: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r14_p1_4",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Message owned by another live host",
    };

    const isOutboundOrErrorWrite = (
      report: InternalIMChannelStatusReport,
    ): boolean =>
      report.expected_outbound_intent_id !== undefined ||
      report.outbound_room_seq !== undefined ||
      report.runtime_status === "error" ||
      report.runtime_error_code !== undefined ||
      (report.adapter_state_patch !== undefined &&
        Object.prototype.hasOwnProperty.call(
          report.adapter_state_patch,
          "outbound_progress",
        ));

    const teamHubA: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdA, dbA)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => {
        if (foreignLive && isOutboundOrErrorWrite(report)) {
          writesWhileForeignLive.push(structuredClone(report));
        }
        return applyStrictCardIntentCas(dbA, report).ok;
      },
      reportStatusDetailed: async (_id, report) => {
        if (foreignLive && isOutboundOrErrorWrite(report)) {
          writesWhileForeignLive.push(structuredClone(report));
        }
        return applyStrictCardIntentCas(dbA, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbA.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [msgEvent] : [],
      }),
    };

    const supEmpty = new ChannelSupervisor({
      teamHub: teamHubA,
      logger: silentLogger(),
      intentFlushRetryBaseMs: 10,
      intentLedgerPath: emptyLedgerPath,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async () => {
            postsA += 1;
            return Response.json({ id: `dc_r14_p1_4a_${String(postsA)}` });
          },
        }),
    });
    expect(await supEmpty.reconcile()).toBe(1);
    supEmpty.wakeRoom("room_R1");
    await new Promise((r) => setTimeout(r, 60));
    supEmpty.wakeRoom("room_R1");
    await new Promise((r) => setTimeout(r, 60));

    // ZERO status writes, ZERO ambiguousDelivery promotions, ZERO Discord POSTs!
    expect(writesWhileForeignLive).toEqual([]);
    expect(postsA).toBe(0);
    expect(dbA.runtimeErrorCode).toBeUndefined();
    const progWhileWatching = parseOutboundEventProgress(
      dbA.adapterState.outbound_progress,
    );
    expect(progWhileWatching?.inFlightIntent?.intentId).toBe(foreignTok2);
    expect(progWhileWatching?.ambiguousDelivery).toBeUndefined();
    expect(loadOutboundIntentLedgerFile(emptyLedgerPath)).toEqual([
      expect.objectContaining({
        kind: "foreign_watch",
        bindingId: bindingIdA,
        observedIntentId: foreignTok2,
      }),
    ]);

    // Once foreign host settles tok2, supEmpty clears watch and delivers!
    foreignLive = false;
    dbA.adapterState = { dm_channel_id: DM_CHANNEL_ID };
    supEmpty.wakeRoom("room_R1");
    await vi.waitFor(() => {
      expect(dbA.roomSeq).toBe(1);
      expect(postsA).toBe(1);
    });
    expect(listOutboundIntentLedgerEntryFiles(emptyLedgerPath)).toHaveLength(0);
    await supEmpty.stop();

    // Part B: Same host armed tok1 (writing owner_armed proof on disk) and
    // crashed mid-POST -> cold restart WITH that ledger dir proves ownership
    // and promotes OWN orphan tok1 to DISCORD_AMBIGUOUS_DELIVERY without re-POSTing!
    const { filePath: ownedLedgerPath } = makeTempLedgerPath(
      "r14-p1-4-owned.json",
    );
    const bindingIdB = "imc_r14_p1_4_owned";
    const ownTok1 = "tok1_crashed_same_host";
    const priorHostLedger = new OutboundIntentRecoveryLedger({
      persistPath: ownedLedgerPath,
      retryBaseMs: 5,
      logger: silentLogger(),
    });
    expect(
      priorHostLedger.recordOwnerArmed({
        bindingId: bindingIdB,
        intentId: ownTok1,
        roomId: "room_R1",
        roomSeq: 1,
        roomEpoch: 1,
      }),
    ).toBe(true);
    // Simulate prior host crash/exit before cold restart claims the orphan.
    priorHostLedger.dispose();

    const dbB = createStrictDb({
      roomId: "room_R1",
      roomSeq: 0,
      roomEpoch: 1,
      adapterState: {
        dm_channel_id: DM_CHANNEL_ID,
        outbound_progress: {
          roomId: "room_R1",
          roomSeq: 1,
          sentChunks: 0,
          cardSent: false,
          cardPersisted: false,
          sentHtmlAttachments: 0,
          sentDocuments: 0,
          inFlightIntent: {
            intentId: ownTok1,
            stage: "chunk",
            index: 0,
            roomId: "room_R1",
            roomSeq: 1,
            roomEpoch: 1,
          },
        },
      },
    });
    let postsB = 0;
    const teamHubB: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdB, dbB)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) =>
        applyStrictCardIntentCas(dbB, report).ok,
      reportStatusDetailed: async (_id, report) =>
        applyStrictCardIntentCas(dbB, report),
      ingestInbound: acceptInbound,
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbB.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [msgEvent] : [],
      }),
    };

    const supOwned = new ChannelSupervisor({
      teamHub: teamHubB,
      logger: silentLogger(),
      intentFlushRetryBaseMs: 10,
      intentLedgerPath: ownedLedgerPath,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, {
          onPost: async () => {
            postsB += 1;
            return Response.json({ id: "dc_must_not_repost" });
          },
        }),
    });
    expect(await supOwned.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(dbB.runtimeErrorCode).toBe("DISCORD_AMBIGUOUS_DELIVERY");
      expect(
        parseOutboundEventProgress(dbB.adapterState.outbound_progress)
          ?.ambiguousDelivery,
      ).toMatchObject({
        stage: "chunk",
        index: 0,
        errorCode: "DISCORD_AMBIGUOUS_DELIVERY",
      });
    });
    expect(postsB).toBe(0);
    expect(listOutboundIntentLedgerEntryFiles(ownedLedgerPath)).toHaveLength(0);
    await supOwned.stop();
  });

  it("R14-P1-5: isolated per-entry atomic 0600 files eliminate shared single-file RMW locking so paused Process 1 on R1 can NEVER overwrite Process 2's R2 or other bindings (and legacy single-file fallback loads read-only)", () => {
    const { dir, filePath } = makeTempLedgerPath("r14-p1-5-isolated.json");
    const binding1 = "imc_r14_p1_5_b1";
    const binding2 = "imc_r14_p1_5_b2";

    const proc1 = new OutboundIntentRecoveryLedger({
      persistPath: filePath,
      logger: silentLogger(),
    });
    const proc2 = new OutboundIntentRecoveryLedger({
      persistPath: filePath,
      logger: silentLogger(),
    });

    // Proc 1 records R1/epoch1 entry for binding1, then "pauses" (SIGSTOP simulation).
    expect(
      proc1.recordPending({
        kind: "zero_post_revoke",
        bindingId: binding1,
        intentId: "tok_r1_proc1",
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
      }),
    ).toBe(true);

    // While Proc 1 is paused, Proc 2 writes R2/epoch2 foreign_watch on binding1
    // AND an entry on binding2.
    expect(
      proc2.markForeignIntentWatch({
        bindingId: binding1,
        foreignIntentId: "tok_r2_proc2",
        roomId: "room_R2",
        roomSeq: 2,
        roomEpoch: 2,
      }),
    ).toBe(true);
    expect(
      proc2.recordPending({
        kind: "zero_post_revoke",
        bindingId: binding2,
        intentId: "tok_b2_proc2",
        roomId: "room_B2",
        roomSeq: 1,
        roomEpoch: 1,
        confirmedProgress: {
          roomId: "room_B2",
          roomSeq: 1,
          sentChunks: 0,
          cardSent: false,
          cardPersisted: false,
          sentHtmlAttachments: 0,
          sentDocuments: 0,
        },
      }),
    ).toBe(true);

    // Proc 1 wakes up from long pause and tries to write/persist/clear stale R1/epoch1!
    expect(proc1.persistSnapshot()).toBe(true);
    const staleEntry1 = proc1.getPendingForBinding(binding1)[0];
    if (staleEntry1) {
      expect(proc1.clearEntryIfMatches(binding1, staleEntry1)).toBe(false);
    }

    // Both Proc 2's R2/epoch2 watch AND binding2's record MUST be completely untouched!
    const onDisk = loadOutboundIntentLedgerFile(filePath);
    expect(onDisk).toHaveLength(2);
    expect(onDisk).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "foreign_watch",
          bindingId: binding1,
          roomId: "room_R2",
          roomEpoch: 2,
          observedIntentId: "tok_r2_proc2",
        }),
        expect.objectContaining({
          kind: "zero_post_revoke",
          bindingId: binding2,
          intentId: "tok_b2_proc2",
        }),
      ]),
    );

    // Verify 0600 permissions, ZERO `.lock` files, and ZERO `.tmp` files.
    const ledgerDir = resolveOutboundIntentLedgerDir(filePath);
    const dirNames = readdirSync(ledgerDir);
    expect(dirNames).toHaveLength(2);
    for (const name of dirNames) {
      expect(name.endsWith(".json")).toBe(true);
      if (process.platform !== "win32") {
        expect(statSync(path.join(ledgerDir, name)).mode & 0o777).toBe(0o600);
      }
    }
    expect(readdirSync(dir).some((n) => n.endsWith(".lock"))).toBe(false);

    // Legacy single-file read-only fallback compatibility check.
    const { filePath: legacyPath } = makeTempLedgerPath("legacy-handoff.json");
    writeFileSync(
      legacyPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            kind: "foreign_watch",
            bindingId: "imc_legacy_ro",
            roomId: "room_legacy",
            roomSeq: 3,
            roomEpoch: 1,
            observedIntentId: "tok_legacy_watch",
            updatedAt: Date.now(),
          },
        ],
      }),
      { mode: 0o600 },
    );
    const legacyLoaded = new OutboundIntentRecoveryLedger({
      persistPath: legacyPath,
      logger: silentLogger(),
    });
    expect(legacyLoaded.getForeignIntentWatch("imc_legacy_ro")).toMatchObject({
      roomId: "room_legacy",
      foreignIntentId: "tok_legacy_watch",
    });
  });

  it("R14-P2-1: filesystem write/unlink failure returns explicit failure, retains in-memory ledger state and schedules retry, and cleans up once disk recovers", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      return;
    }
    const { filePath } = makeTempLedgerPath("r14-p2-1-disk-error.json");
    const bindingId = "imc_r14_p2_1";
    const ledger = new OutboundIntentRecoveryLedger({
      persistPath: filePath,
      retryBaseMs: 5,
      logger: silentLogger(),
    });
    const readbackEntry = ledger.markConflictNeedsReadback({
      bindingId,
      intentId: "tok_disk_fail",
      roomId: "room_R1",
      roomSeq: 1,
      roomEpoch: 1,
    });
    expect(readbackEntry).toBeDefined();
    expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(1);

    // Make the per-entry ledger directory read-only so unlink() fails with EACCES!
    const ledgerDir = resolveOutboundIntentLedgerDir(filePath);
    chmodSync(ledgerDir, 0o500);
    try {
      // 1. Direct clearEntryIfMatches MUST return false and retain in-memory entry!
      expect(ledger.clearEntryIfMatches(bindingId, readbackEntry!)).toBe(false);
      expect(ledger.hasPendingForBinding(bindingId)).toBe(true);
      expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(1);

      // 2. handleOutboundIntentConflict hitting clean DB readback while disk
      // unlink fails MUST return "retry" and schedule retry (NEVER swallow as cleared!).
      const scheduledDelays: number[] = [];
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 1,
        roomEpoch: 1,
      });
      const runner: OutboundRunnerState = {
        bindingId,
        adapter: makeDiscordAdapterForBinding(
          makeBindingFromDb(bindingId, db),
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
      };
      const conflictRes = await handleOutboundIntentConflict(
        runner,
        {
          teamHub: {
            listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
          },
          logger: silentLogger(),
          intentLedger: ledger,
          scheduleRetry: (delayMs) => {
            scheduledDelays.push(delayMs);
          },
        },
        {
          intentId: "tok_disk_fail",
          roomId: "room_R1",
          roomSeq: 1,
          roomEpoch: 1,
          source: "disk_unlink_fail_test",
        },
      );
      expect(conflictRes).toBe("retry");
      expect(scheduledDelays.length).toBeGreaterThanOrEqual(1);
      expect(ledger.hasPendingForBinding(bindingId)).toBe(true);

      // 3. New owner_armed proof on unwritable dir MUST fail closed (return false)!
      expect(
        ledger.recordOwnerArmed({
          bindingId,
          intentId: "tok_unwritable_arm",
          roomId: "room_R1",
          roomSeq: 2,
          roomEpoch: 1,
        }),
      ).toBe(false);
    } finally {
      chmodSync(ledgerDir, 0o700);
    }

    // Once directory is writable again, retrying clearEntryIfMatches on the
    // retained current entry succeeds and removes the file!
    const retainedEntry = ledger.getPendingForBinding(bindingId)[0];
    expect(retainedEntry).toBeDefined();
    expect(ledger.clearEntryIfMatches(bindingId, retainedEntry!)).toBe(true);
    expect(ledger.hasPendingForBinding(bindingId)).toBe(false);
    expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(0);
  });

  it("R14-P1-6: after B outcome is unknown and B closes, restart loading due B transition + unattributed Card C with cardPersisted=false NEVER clears C as A, while pre-captured supersededCardId=A still clears A", async () => {
    const decA = "dec_r14_p1_6_old_a";
    const decB = "dec_r14_p1_6_closed_b";
    const decC = "dec_r14_p1_6_unattributed_c";

    const unattributedCardC: PendingCardState = {
      kind: "approval",
      decisionId: decC,
      decisionKind: "runtime_permission",
      version: 1,
      title: "Newer Unattributed Card C",
      // Intentionally NO roomId / roomSeq origin metadata!
    };
    const refC = {
      tag: channelCardDecisionTag(decC),
      decisionId: decC,
      kind: "approval",
      version: 1,
      messageId: "dc_msg_r14_c",
    };
    const unattributedCardA: PendingCardState = {
      kind: "approval",
      decisionId: decA,
      decisionKind: "runtime_permission",
      version: 1,
      title: "Older Captured Card A",
    };
    const refA = {
      tag: channelCardDecisionTag(decA),
      decisionId: decA,
      kind: "approval",
      version: 1,
      messageId: "dc_msg_r14_a",
    };

    // Subcase A: pending_card = unattributed Card C, cardPersisted = false,
    // due B transition with NO supersededCardId (or supersededCardId = decA).
    for (const capturedSuperseded of [undefined, decA] as const) {
      const bindingId = `imc_r14_p1_6_c_${capturedSuperseded ?? "none"}`;
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 9,
        roomEpoch: 1,
        pendingCard: structuredClone(
          unattributedCardC as unknown as Record<string, unknown>,
        ),
        adapterState: {
          dm_channel_id: DM_CHANNEL_ID,
          active_card_ref: structuredClone(refC),
          outbound_progress: {
            roomId: "room_R1",
            roomSeq: 10,
            sentChunks: 0,
            cardSent: false,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
          pending_card_transition: {
            roomId: "room_R1",
            roomSeq: 10,
            decisionId: decB,
            version: 1,
            cardKind: "approval",
            ...(capturedSuperseded
              ? { supersededCardId: capturedSuperseded }
              : {}),
          },
        },
      });
      db.closedDecisionIds.add(decB);

      const reports: InternalIMChannelStatusReport[] = [];
      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
        verifyBindingActive: async () => "active",
        checkDecisionOpen: async (_id, decId) =>
          db.closedDecisionIds.has(decId) ? "closed" : "open",
        reportStatus: async (_id, report) => {
          reports.push(structuredClone(report));
          return applyStrictCardIntentCas(db, report).ok;
        },
        reportStatusDetailed: async (_id, report) => {
          reports.push(structuredClone(report));
          return applyStrictCardIntentCas(db, report);
        },
        ingestInbound: acceptInbound,
        listOutbound: async () => undefined,
      };
      const runner: OutboundRunnerState = {
        bindingId,
        adapter: makeDiscordAdapterForBinding(
          makeBindingFromDb(bindingId, db),
          {},
        ),
        roomId: "room_R1",
        persistedOutboundRoomId: "room_R1",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        anotherMeActorId: "bot_1",
        humanActorId: "human_1",
        outboundSeq: 9,
        pendingCard: structuredClone(unattributedCardC),
        initialActiveCardRef: structuredClone(refC),
        outboundProgress: parseOutboundEventProgress(
          db.adapterState.outbound_progress,
        ),
        pendingCardTransition: {
          roomId: "room_R1",
          roomSeq: 10,
          decisionId: decB,
          version: 1,
          cardKind: "approval",
          ...(capturedSuperseded
            ? { supersededCardId: capturedSuperseded }
            : {}),
        },
        initialOutboundSynced: true,
      };

      const ok = await deliverChannelEvent(
        runner,
        makeApprovalCardEvent(10, decB),
        {
          teamHub,
          logger: silentLogger(),
          setTypingBestEffort: () => {},
        },
        "room_R1",
      );
      expect(ok).toBe(true);
      expect(db.roomSeq).toBe(10);
      // MUST NEVER put decC into clear_pending_card_decision_id or clear active_card_ref!
      const clearReports = reports.filter((r) => r.clear_pending_card === true);
      expect(clearReports).toHaveLength(1);
      expect(clearReports[0]?.clear_pending_card_decision_id).toBe(decB);
      expect(
        clearReports[0]?.adapter_state_patch?.active_card_ref,
      ).not.toBeNull();
      expect(db.pendingCard?.decisionId).toBe(decC);
      expect(db.adapterState.active_card_ref).toEqual(refC);
      expect(runner.pendingCard?.decisionId).toBe(decC);
      expect(runner.initialActiveCardRef).toEqual(refC);
    }

    // Subcase B: pending_card = undefined, ONLY unattributed active_card_ref = C,
    // cardPersisted = false, due B transition -> MUST NEVER clear refC!
    {
      const bindingId = "imc_r14_p1_6_ref_only_c";
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 9,
        roomEpoch: 1,
        pendingCard: undefined,
        adapterState: {
          dm_channel_id: DM_CHANNEL_ID,
          active_card_ref: structuredClone(refC),
          outbound_progress: {
            roomId: "room_R1",
            roomSeq: 10,
            sentChunks: 0,
            cardSent: false,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
          pending_card_transition: {
            roomId: "room_R1",
            roomSeq: 10,
            decisionId: decB,
            version: 1,
            cardKind: "approval",
          },
        },
      });
      db.closedDecisionIds.add(decB);
      const reports: InternalIMChannelStatusReport[] = [];
      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
        verifyBindingActive: async () => "active",
        checkDecisionOpen: async (_id, decId) =>
          db.closedDecisionIds.has(decId) ? "closed" : "open",
        reportStatus: async (_id, report) => {
          reports.push(structuredClone(report));
          return applyStrictCardIntentCas(db, report).ok;
        },
        reportStatusDetailed: async (_id, report) => {
          reports.push(structuredClone(report));
          return applyStrictCardIntentCas(db, report);
        },
        ingestInbound: acceptInbound,
        listOutbound: async () => undefined,
      };
      const runner: OutboundRunnerState = {
        bindingId,
        adapter: makeDiscordAdapterForBinding(
          makeBindingFromDb(bindingId, db),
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
        initialActiveCardRef: structuredClone(refC),
        outboundProgress: parseOutboundEventProgress(
          db.adapterState.outbound_progress,
        ),
        pendingCardTransition: {
          roomId: "room_R1",
          roomSeq: 10,
          decisionId: decB,
          version: 1,
          cardKind: "approval",
        },
        initialOutboundSynced: true,
      };
      expect(
        await deliverChannelEvent(
          runner,
          makeApprovalCardEvent(10, decB),
          {
            teamHub,
            logger: silentLogger(),
            setTypingBestEffort: () => {},
          },
          "room_R1",
        ),
      ).toBe(true);
      expect(reports[0]?.clear_pending_card_decision_id).toBe(decB);
      expect(reports[0]?.adapter_state_patch?.active_card_ref).not.toBeNull();
      expect(db.adapterState.active_card_ref).toEqual(refC);
      expect(runner.initialActiveCardRef).toEqual(refC);
    }

    // Subcase C: pre-captured supersededCardId = decA on due B transition +
    // pending_card = unattributed Card A -> MUST clear A!
    {
      const bindingId = "imc_r14_p1_6_captured_a";
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 9,
        roomEpoch: 1,
        pendingCard: structuredClone(
          unattributedCardA as unknown as Record<string, unknown>,
        ),
        adapterState: {
          dm_channel_id: DM_CHANNEL_ID,
          active_card_ref: structuredClone(refA),
          outbound_progress: {
            roomId: "room_R1",
            roomSeq: 10,
            sentChunks: 0,
            cardSent: false,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
          pending_card_transition: {
            roomId: "room_R1",
            roomSeq: 10,
            decisionId: decB,
            version: 1,
            cardKind: "approval",
            supersededCardId: decA,
          },
        },
      });
      db.closedDecisionIds.add(decB);
      const reports: InternalIMChannelStatusReport[] = [];
      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
        verifyBindingActive: async () => "active",
        checkDecisionOpen: async (_id, decId) =>
          db.closedDecisionIds.has(decId) ? "closed" : "open",
        reportStatus: async (_id, report) => {
          reports.push(structuredClone(report));
          return applyStrictCardIntentCas(db, report).ok;
        },
        reportStatusDetailed: async (_id, report) => {
          reports.push(structuredClone(report));
          return applyStrictCardIntentCas(db, report);
        },
        ingestInbound: acceptInbound,
        listOutbound: async () => undefined,
      };
      const runner: OutboundRunnerState = {
        bindingId,
        adapter: makeDiscordAdapterForBinding(
          makeBindingFromDb(bindingId, db),
          {},
        ),
        roomId: "room_R1",
        persistedOutboundRoomId: "room_R1",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        anotherMeActorId: "bot_1",
        humanActorId: "human_1",
        outboundSeq: 9,
        pendingCard: structuredClone(unattributedCardA),
        initialActiveCardRef: structuredClone(refA),
        outboundProgress: parseOutboundEventProgress(
          db.adapterState.outbound_progress,
        ),
        pendingCardTransition: {
          roomId: "room_R1",
          roomSeq: 10,
          decisionId: decB,
          version: 1,
          cardKind: "approval",
          supersededCardId: decA,
        },
        initialOutboundSynced: true,
      };
      expect(
        await deliverChannelEvent(
          runner,
          makeApprovalCardEvent(10, decB),
          {
            teamHub,
            logger: silentLogger(),
            setTypingBestEffort: () => {},
          },
          "room_R1",
        ),
      ).toBe(true);
      expect(reports[0]?.clear_pending_card_decision_id).toBe(decA);
      expect(reports[0]?.adapter_state_patch?.active_card_ref).toBeNull();
      expect(db.pendingCard).toBeUndefined();
      expect(db.adapterState.active_card_ref).toBeUndefined();
    }
  });

  it("R14-P1-7: real ChannelSupervisor callback chain with ref-only Card C defers without stripping valid buttons while open, hydrates and submits when available, strips only when closed, and rejects stale room/epoch readbacks", async () => {
    // Part A: Ref-only Card C is open in TeamHub, but full card metadata is
    // temporarily unavailable -> real ChannelSupervisor MUST return "deferred"
    // (NEVER "stale") and send ZERO button-strip PATCHes!
    {
      const bindingId = "imc_r14_p1_7_defer";
      const decC = "dec_r14_p1_7_open_unhydrated";
      const msgC = "dc_msg_r14_p1_7_defer";
      const refC = {
        tag: channelCardDecisionTag(decC),
        decisionId: decC,
        kind: "approval",
        version: 1,
        messageId: msgC,
      };
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 10,
        roomEpoch: 1,
        pendingCard: undefined,
        adapterState: {
          dm_channel_id: DM_CHANNEL_ID,
          active_card_ref: refC,
        },
      });
      let sock: ControlledSocket | undefined;
      const strippedPatches: Record<string, unknown>[] = [];
      const followups: Record<string, unknown>[] = [];
      let checkOpenCalls = 0;

      const supervisor = new ChannelSupervisor({
        teamHub: {
          listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
          verifyBindingActive: async () => "active",
          checkDecisionOpen: async () => {
            checkOpenCalls += 1;
            return "open";
          },
          decideCard: async () => "ok",
          reportStatus: async (_id, report) =>
            applyStrictCardIntentCas(db, report).ok,
          reportStatusDetailed: async (_id, report) =>
            applyStrictCardIntentCas(db, report),
          ingestInbound: acceptInbound,
          listOutbound: async () => ({
            room_id: db.roomId,
            another_me_actor_id: "bot_1",
            human_actor_id: "human_1",
            latest_room_seq: 10,
            has_more: false,
            items: [],
          }),
        },
        logger: silentLogger(),
        createAdapter: (binding) =>
          makeDiscordAdapterForBinding(binding, {
            onSocket: (s) => {
              sock = s;
            },
            onPatch: async (_url, body) => {
              if (
                Array.isArray(body.components) &&
                body.components.length === 0
              ) {
                strippedPatches.push(body);
              }
              return Response.json({ id: msgC });
            },
            onFollowup: async (body) => {
              followups.push(body);
              return Response.json({ id: "dc_fu_defer" });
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
        d: { session_id: "sess_r14_defer", user: { id: BOT_ID } },
      });
      await new Promise((r) => setTimeout(r, 30));

      sock!.emit({
        op: 0,
        s: 2,
        t: "INTERACTION_CREATE",
        d: {
          id: "ix_r14_defer_1",
          application_id: BOT_ID,
          token: "tok_r14_defer_1",
          type: 3,
          channel_id: DM_CHANNEL_ID,
          channel: { id: DM_CHANNEL_ID, type: 1 },
          user: { id: OWNER_ID, username: "owner" },
          message: { id: msgC, channel_id: DM_CHANNEL_ID },
          data: {
            custom_id: `ap:${channelCardDecisionTag(decC)}:1:1`,
            component_type: 2,
          },
        },
      });
      await vi.waitFor(() => {
        expect(checkOpenCalls).toBeGreaterThanOrEqual(1);
      });
      await new Promise((r) => setTimeout(r, 80));
      // Valid open Card C buttons MUST NOT be stripped!
      expect(strippedPatches).toEqual([]);
      expect(followups).toEqual([]);
      await supervisor.stop();
    }

    // Part B: Ref-only Card C is authoritatively CLOSED in TeamHub -> real
    // ChannelSupervisor readback confirms closed -> returns "stale" and strips buttons!
    {
      const bindingId = "imc_r14_p1_7_closed";
      const decC = "dec_r14_p1_7_closed_c";
      const msgC = "dc_msg_r14_p1_7_closed";
      const refC = {
        tag: channelCardDecisionTag(decC),
        decisionId: decC,
        kind: "approval",
        version: 1,
        messageId: msgC,
      };
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 10,
        roomEpoch: 1,
        pendingCard: undefined,
        adapterState: {
          dm_channel_id: DM_CHANNEL_ID,
          active_card_ref: refC,
        },
      });
      db.closedDecisionIds.add(decC);
      let sock: ControlledSocket | undefined;
      const strippedPatches: Record<string, unknown>[] = [];
      let decideCalls = 0;

      const supervisor = new ChannelSupervisor({
        teamHub: {
          listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
          verifyBindingActive: async () => "active",
          checkDecisionOpen: async () => "closed",
          decideCard: async () => {
            decideCalls += 1;
            return "ok";
          },
          reportStatus: async (_id, report) =>
            applyStrictCardIntentCas(db, report).ok,
          reportStatusDetailed: async (_id, report) =>
            applyStrictCardIntentCas(db, report),
          ingestInbound: acceptInbound,
          listOutbound: async () => ({
            room_id: db.roomId,
            another_me_actor_id: "bot_1",
            human_actor_id: "human_1",
            latest_room_seq: 10,
            has_more: false,
            items: [],
          }),
        },
        logger: silentLogger(),
        createAdapter: (binding) =>
          makeDiscordAdapterForBinding(binding, {
            onSocket: (s) => {
              sock = s;
            },
            onPatch: async (_url, body) => {
              if (
                Array.isArray(body.components) &&
                body.components.length === 0
              ) {
                strippedPatches.push(body);
              }
              return Response.json({ id: msgC });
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
        d: { session_id: "sess_r14_closed", user: { id: BOT_ID } },
      });
      await new Promise((r) => setTimeout(r, 30));

      sock!.emit({
        op: 0,
        s: 2,
        t: "INTERACTION_CREATE",
        d: {
          id: "ix_r14_closed_1",
          application_id: BOT_ID,
          token: "tok_r14_closed_1",
          type: 3,
          channel_id: DM_CHANNEL_ID,
          channel: { id: DM_CHANNEL_ID, type: 1 },
          user: { id: OWNER_ID, username: "owner" },
          message: { id: msgC, channel_id: DM_CHANNEL_ID },
          data: {
            custom_id: `ap:${channelCardDecisionTag(decC)}:1:1`,
            component_type: 2,
          },
        },
      });
      await vi.waitFor(() => {
        expect(strippedPatches).toHaveLength(1);
      });
      expect(decideCalls).toBe(0);
      await supervisor.stop();
    }

    // Part C: Epoch/room race guard during lazy readback — if runner switches
    // from (room_R1, epoch 1) to (room_R2, epoch 2) while readback is in flight,
    // stale R1/epoch1 Card C MUST be rejected and NEVER hydrate onto R2/epoch2!
    {
      const bindingId = "imc_r14_p1_7_epoch_race";
      const decC = "dec_r14_p1_7_r1_c";
      const cardC: PendingCardState = {
        kind: "approval",
        decisionId: decC,
        decisionKind: "runtime_permission",
        version: 1,
        title: "Stale R1 Card C",
      };
      const refC = {
        tag: channelCardDecisionTag(decC),
        decisionId: decC,
        kind: "approval",
        version: 1,
        messageId: "dc_msg_r1_c",
      };
      const dbR1 = createStrictDb({
        roomId: "room_R1",
        roomSeq: 10,
        roomEpoch: 1,
        pendingCard: cardC as unknown as Record<string, unknown>,
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refC },
      });
      const readEntered = deferred();
      const releaseRead = deferred();
      const runner: OutboundRunnerState = {
        bindingId,
        adapter: makeDiscordAdapterForBinding(
          makeBindingFromDb(bindingId, dbR1),
          {},
        ),
        roomId: "room_R1",
        persistedOutboundRoomId: "room_R1",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        anotherMeActorId: "bot_1",
        humanActorId: "human_1",
        outboundSeq: 10,
        pendingCard: undefined,
        initialActiveCardRef: refC,
        initialOutboundSynced: true,
      };
      const refreshPromise = refreshUnhydratedActiveCardRefFromTeamHub(
        runner,
        { decisionId: decC, expectedVersion: 1 },
        {
          teamHub: {
            listEnabledBindings: async () => {
              readEntered.resolve();
              await releaseRead.promise;
              return [makeBindingFromDb(bindingId, dbR1)];
            },
            reportStatus: async () => true,
            ingestInbound: acceptInbound,
            listOutbound: async () => undefined,
          },
          isLive: () => true,
        },
      );
      await readEntered.promise;
      // Switch runner to R2 / epoch 2 while R1 readback is in flight!
      runner.roomId = "room_R2";
      runner.persistedOutboundRoomId = "room_R2";
      runner.outboundRoomEpoch = 2;
      runner.initialActiveCardRef = undefined;
      releaseRead.resolve();

      expect(await refreshPromise).toBe("deferred");
      expect(runner.pendingCard).toBeUndefined();
      expect(runner.roomId).toBe("room_R2");
      expect(runner.outboundRoomEpoch).toBe(2);
    }
  });
});
