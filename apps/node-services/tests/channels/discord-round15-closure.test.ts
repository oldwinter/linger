import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import { afterEach, describe, expect, it, vi } from "vitest";

import { channelCardDecisionTag } from "../../src/channels/card-ref.js";
import {
  deliverChannelEvent,
  parseOutboundEventProgress,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery.js";
import { handleOutboundIntentConflict } from "../../src/channels/outbound-intent-conflict.js";
import { OutboundIntentRecoveryLedger } from "../../src/channels/outbound-intent-ledger.js";
import {
  isLocalProcessAlive,
  listOutboundIntentLedgerEntryFiles,
  resolveOutboundIntentLedgerDir,
  writeOutboundIntentLedgerEntry,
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
const activeLedgers: OutboundIntentRecoveryLedger[] = [];

function makeTempLedgerPath(filename = "outbound-intent-handoff.json"): {
  readonly dir: string;
  readonly filePath: string;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-r15-ledger-"));
  tempDirs.push(dir);
  return { dir, filePath: path.join(dir, filename) };
}

function trackLedger(
  ledger: OutboundIntentRecoveryLedger,
): OutboundIntentRecoveryLedger {
  activeLedgers.push(ledger);
  return ledger;
}

function obtainRealDeadLocalPid(): number {
  const child = spawnSync(process.execPath, ["-e", "process.exit(0)"], {
    stdio: "ignore",
  });
  if (
    typeof child.pid === "number" &&
    child.pid > 0 &&
    !isLocalProcessAlive(child.pid)
  ) {
    return child.pid;
  }
  // Fallback probe for an unused high PID if OS reused the child PID immediately.
  for (let candidate = 999_001; candidate < 999_200; candidate += 1) {
    if (!isLocalProcessAlive(candidate)) {
      return candidate;
    }
  }
  throw new Error("Could not obtain a provably dead local PID (ESRCH)");
}

afterEach(() => {
  vi.restoreAllMocks();
  while (activeLedgers.length > 0) {
    activeLedgers.pop()?.dispose();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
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

describe("PR #1684 Discord Codex Round 15 closure invariants (6 P1)", () => {
  it("R15-P1-1: late closed seq=5 clear MUST 409 and preserve seq=6 sentChunks=1 so chunk 0 of seq=6 is NEVER resent", async () => {
    const bindingId = "imc_r15_p1_1";
    const { filePath } = makeTempLedgerPath("r15-p1-1.json");
    const dec5 = "dec_r15_p1_1_closed_seq5";
    const db = createStrictDb({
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
    db.closedDecisionIds.add(dec5);

    const ledgerA = trackLedger(
      new OutboundIntentRecoveryLedger({
        persistPath: filePath,
        retryBaseMs: 5,
        logger: silentLogger(),
      }),
    );
    let saw409OnClosedSeq5Clear = false;
    const postedBodies: string[] = [];

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
      verifyBindingActive: async () => "active",
      checkDecisionOpen: async (_id, decId) =>
        db.closedDecisionIds.has(decId) ? "closed" : "open",
      reportStatus: async (_id, report) =>
        applyStrictCardIntentCas(db, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const res = applyStrictCardIntentCas(db, report);
        if (
          !res.ok &&
          res.reason === "conflict" &&
          report.outbound_room_seq === 5 &&
          report.adapter_state_patch?.outbound_progress === null
        ) {
          saw409OnClosedSeq5Clear = true;
        }
        return res;
      },
      ingestInbound: acceptInbound,
      listOutbound: async () => undefined,
    };

    // Stale Writer A still believes watermark is 4 and attempts to settle closed seq=5.
    const runnerA: OutboundRunnerState = {
      bindingId,
      adapter: makeDiscordAdapterForBinding(makeBindingFromDb(bindingId, db), {
        onPost: async (_url, body) => {
          postedBodies.push(
            typeof body.content === "string" ? body.content : "",
          );
          return Response.json({
            id: `dc_r15_p1_1_${String(postedBodies.length)}`,
          });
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
      initialOutboundSynced: false,
    };

    const closedSeq5Delivered = await deliverChannelEvent(
      runnerA,
      makeApprovalCardEvent(5, dec5),
      {
        teamHub,
        logger: silentLogger(),
        setTypingBestEffort: () => {},
        intentLedger: ledgerA,
      },
      "room_R1",
    );

    expect(closedSeq5Delivered).toBe(false);
    expect(saw409OnClosedSeq5Clear).toBe(true);
    // DB seq=6 sentChunks=1 MUST remain intact and runnerA MUST read it back!
    expect(
      parseOutboundEventProgress(db.adapterState.outbound_progress),
    ).toMatchObject({
      roomId: "room_R1",
      roomSeq: 6,
      sentChunks: 1,
    });
    expect(runnerA.outboundSeq).toBe(5);
    expect(runnerA.outboundProgress).toMatchObject({
      roomId: "room_R1",
      roomSeq: 6,
      sentChunks: 1,
    });
    expect(postedBodies).toEqual([]);

    // Now deliver multi-chunk seq=6 -> MUST resume at chunk 1 ONLY (ZERO duplicate chunk 0)!
    const chunk0Prefix = "A".repeat(1900);
    const chunk1Suffix = "B".repeat(400);
    const seq6Event: InternalIMChannelOutboundEvent = {
      room_seq: 6,
      event_type: "message_created",
      message_id: "msg_r15_p1_1_seq6",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: `${chunk0Prefix}\n\n${chunk1Suffix}`,
    };
    const seq6Delivered = await deliverChannelEvent(
      runnerA,
      seq6Event,
      {
        teamHub,
        logger: silentLogger(),
        setTypingBestEffort: () => {},
        intentLedger: ledgerA,
      },
      "room_R1",
    );
    expect(seq6Delivered).toBe(true);
    expect(postedBodies).toHaveLength(1);
    expect(postedBodies[0]).toContain("BBBB");
    expect(postedBodies[0]).not.toContain("AAAA");
    expect(db.roomSeq).toBe(6);
    expect(db.adapterState.outbound_progress).toBeUndefined();
  });

  it("R15-P1-2: live instance B's owner_armed in a shared ledger dir is NEVER marked ambiguous by instance A, and dead local PID orphans allow at most one exclusive O_CREAT|O_EXCL winner", async () => {
    // Part A: Two LIVE ChannelSupervisor instances B & A share the SAME ledger dir.
    // B arms tokB and pauses mid-Discord-POST. A starts and reconciles: A MUST
    // recognize B is live in activeInstanceIds, stay strictly read-only foreign_watch,
    // NEVER promote tokB to ambiguousDelivery, and let B's 2xx settle cleanly!
    {
      const { filePath } = makeTempLedgerPath("r15-p1-2-live-shared.json");
      const bindingId = "imc_r15_p1_2_live";
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 0,
        roomEpoch: 1,
      });
      const msgEvent: InternalIMChannelOutboundEvent = {
        room_seq: 1,
        event_type: "message_created",
        message_id: "msg_r15_p1_2_live",
        author_actor_id: "bot_1",
        author_kind: "agent",
        message_kind: "conversation",
        raw_message: "Live B in-flight POST",
      };

      const bPostStarted = deferred();
      const releaseBPost = deferred();
      let postsB = 0;
      let postsA = 0;
      const writesFromA: InternalIMChannelStatusReport[] = [];

      const makeTeamHub = (actor: "A" | "B"): ChannelsTeamHubClient => ({
        listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
        verifyBindingActive: async () => "active",
        reportStatus: async (_id, report) => {
          if (
            actor === "A" &&
            (report.adapter_state_patch?.outbound_progress !== undefined ||
              report.expected_outbound_intent_id !== undefined ||
              report.outbound_room_seq !== undefined ||
              report.runtime_error_code !== undefined)
          ) {
            writesFromA.push(structuredClone(report));
          }
          return applyStrictCardIntentCas(db, report).ok;
        },
        reportStatusDetailed: async (_id, report) => {
          if (
            actor === "A" &&
            (report.adapter_state_patch?.outbound_progress !== undefined ||
              report.expected_outbound_intent_id !== undefined ||
              report.outbound_room_seq !== undefined ||
              report.runtime_error_code !== undefined)
          ) {
            writesFromA.push(structuredClone(report));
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
          items: afterSeq < 1 ? [msgEvent] : [],
        }),
      });

      const supB = new ChannelSupervisor({
        teamHub: makeTeamHub("B"),
        logger: silentLogger(),
        intentFlushRetryBaseMs: 10,
        intentLedgerPath: filePath,
        createAdapter: (binding) =>
          makeDiscordAdapterForBinding(binding, {
            onPost: async () => {
              postsB += 1;
              bPostStarted.resolve();
              await releaseBPost.promise;
              return Response.json({ id: "dc_r15_p1_2_live_b_1" });
            },
          }),
      });
      expect(await supB.reconcile()).toBe(1);
      await bPostStarted.promise;

      const armedTokB = parseOutboundEventProgress(
        db.adapterState.outbound_progress,
      )?.inFlightIntent?.intentId;
      expect(armedTokB).toBeTruthy();

      // Instance A starts while live Instance B is still mid-POST in the SAME ledger dir!
      const supA = new ChannelSupervisor({
        teamHub: makeTeamHub("A"),
        logger: silentLogger(),
        intentFlushRetryBaseMs: 10,
        intentLedgerPath: filePath,
        createAdapter: (binding) =>
          makeDiscordAdapterForBinding(binding, {
            onPost: async () => {
              postsA += 1;
              return Response.json({ id: "dc_r15_p1_2_dup_a" });
            },
          }),
      });
      expect(await supA.reconcile()).toBe(1);
      supA.wakeRoom("room_R1");
      await new Promise((r) => setTimeout(r, 60));
      supA.wakeRoom("room_R1");
      await new Promise((r) => setTimeout(r, 60));

      // Instance A MUST have performed ZERO status writes (no ambiguousDelivery!),
      // ZERO Discord POSTs, and left live B's tokB completely untouched in DB!
      expect(writesFromA).toEqual([]);
      expect(postsA).toBe(0);
      expect(db.runtimeErrorCode).toBeUndefined();
      const progDuringBPost = parseOutboundEventProgress(
        db.adapterState.outbound_progress,
      );
      expect(progDuringBPost?.inFlightIntent?.intentId).toBe(armedTokB);
      expect(progDuringBPost?.ambiguousDelivery).toBeUndefined();

      // Release live B's Discord POST -> 2xx -> B cleanly settles tokB & advances watermark!
      releaseBPost.resolve();
      await vi.waitFor(() => {
        expect(db.roomSeq).toBe(1);
        expect(db.adapterState.outbound_progress).toBeUndefined();
      });
      // Wake A so it observes DB settled and unlinks its watch file.
      supA.wakeRoom("room_R1");
      await vi.waitFor(() => {
        expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(0);
      });
      expect(postsB).toBe(1);
      expect(postsA).toBe(0);

      await supA.stop();
      await supB.stop();
    }

    // Part B: Remote host, live external PID, and real dead PID (ESRCH) atomic
    // O_CREAT | O_EXCL exclusive takeover race (at most ONE winner!).
    {
      const { filePath } = makeTempLedgerPath("r15-p1-2-claim-race.json");
      const bindingId = "imc_r15_p1_2_race";
      const currentHost = os.hostname().trim() || "localhost";

      // 1. Remote host owner_armed -> unproven -> MUST NOT claim!
      expect(
        writeOutboundIntentLedgerEntry(filePath, {
          kind: "owner_armed",
          bindingId,
          roomId: "room_R1",
          roomSeq: 2,
          roomEpoch: 1,
          intentId: "tok_remote_host",
          ownerInstanceId: "inst_remote_1",
          ownerPid: 999_999,
          ownerHost: `${currentHost}-other-node`,
          updatedAt: Date.now(),
        }).status,
      ).toBe("written");

      // 2. Live external PID on same host -> MUST NOT claim!
      expect(
        writeOutboundIntentLedgerEntry(filePath, {
          kind: "owner_armed",
          bindingId,
          roomId: "room_R1",
          roomSeq: 3,
          roomEpoch: 1,
          intentId: "tok_live_ext_pid",
          ownerInstanceId: "inst_live_ext_1",
          ownerPid: process.ppid > 0 ? process.ppid : process.pid + 1,
          ownerHost: currentHost,
          updatedAt: Date.now(),
        }).status,
      ).toBe("written");

      // 3. Provably dead local PID (real OS ESRCH!) -> exactly ONE exclusive winner!
      const deadPid = obtainRealDeadLocalPid();
      expect(isLocalProcessAlive(deadPid)).toBe(false);
      expect(
        writeOutboundIntentLedgerEntry(filePath, {
          kind: "owner_armed",
          bindingId,
          roomId: "room_R1",
          roomSeq: 4,
          roomEpoch: 1,
          intentId: "tok_dead_orphan",
          ownerInstanceId: "inst_dead_crash_1",
          ownerPid: deadPid,
          ownerHost: currentHost,
          updatedAt: Date.now(),
        }).status,
      ).toBe("written");

      const contender1 = trackLedger(
        new OutboundIntentRecoveryLedger({
          persistPath: filePath,
          logger: silentLogger(),
          ownerHost: currentHost,
        }),
      );
      const contender2 = trackLedger(
        new OutboundIntentRecoveryLedger({
          persistPath: filePath,
          logger: silentLogger(),
          ownerHost: currentHost,
        }),
      );

      // Neither contender may claim remote-host or live-external-PID intents!
      expect(
        contender1.hasOwnedIntentProof(
          bindingId,
          "tok_remote_host",
          "room_R1",
          1,
        ),
      ).toBe(false);
      expect(
        contender1.hasOwnedIntentProof(
          bindingId,
          "tok_live_ext_pid",
          "room_R1",
          1,
        ),
      ).toBe(false);

      // Both contenders attempt to claim the dead-PID orphan: AT MOST ONE wins!
      const win1 = contender1.hasOwnedIntentProof(
        bindingId,
        "tok_dead_orphan",
        "room_R1",
        1,
      );
      const win2 = contender2.hasOwnedIntentProof(
        bindingId,
        "tok_dead_orphan",
        "room_R1",
        1,
      );
      expect([win1, win2].filter(Boolean)).toHaveLength(1);
      const winner = win1 ? contender1 : contender2;
      const loser = win1 ? contender2 : contender1;

      // Repeated check on loser MUST stay false (winner is alive!).
      expect(
        loser.hasOwnedIntentProof(bindingId, "tok_dead_orphan", "room_R1", 1),
      ).toBe(false);
      // Winner retains ownership and cleans up BOTH owner JSON and .claim marker on settle!
      expect(
        winner.hasOwnedIntentProof(bindingId, "tok_dead_orphan", "room_R1", 1),
      ).toBe(true);
      expect(
        winner.clearIntentForRoomEpoch(
          bindingId,
          "tok_dead_orphan",
          "room_R1",
          1,
        ),
      ).toBe(true);
      const remainingClaims = readdirSync(
        resolveOutboundIntentLedgerDir(filePath),
      ).filter((name) => name.endsWith(".claim"));
      expect(remainingClaims).toEqual([]);
    }
  });

  it("R15-P1-3: owned/exclusively-claimed armed Card B crashing and closing offline settles with original expected_outbound_intent_id + (roomId, roomEpoch), and 409 self-readback never deadlocks in foreign_watch", async () => {
    const decB = "dec_r15_p1_3_closed_b";
    const decC = "dec_r15_p1_3_newer_c";
    const refC = {
      tag: channelCardDecisionTag(decC),
      decisionId: decC,
      kind: "approval",
      version: 1,
      messageId: "dc_msg_r15_p1_3_c",
    };

    // Subcase A: Dead host armed tokB for Card B and crashed; decision B closed
    // offline while DB still holds inFlightIntent=tokB (and newer ref-only Card C).
    // Restart claims tokB exclusively and settles closed Card B WITH tokB + (roomId, roomEpoch)!
    {
      const { filePath } = makeTempLedgerPath("r15-p1-3-direct.json");
      const bindingId = "imc_r15_p1_3_direct";
      const tokB = "tokB_armed_card_crash_closed";
      const deadPid = obtainRealDeadLocalPid();
      const currentHost = os.hostname().trim() || "localhost";
      expect(
        writeOutboundIntentLedgerEntry(filePath, {
          kind: "owner_armed",
          bindingId,
          roomId: "room_R1",
          roomSeq: 10,
          roomEpoch: 1,
          intentId: tokB,
          ownerInstanceId: "inst_crashed_card_b",
          ownerPid: deadPid,
          ownerHost: currentHost,
          updatedAt: Date.now(),
        }).status,
      ).toBe("written");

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
            inFlightIntent: {
              intentId: tokB,
              stage: "card",
              index: 0,
              roomId: "room_R1",
              roomSeq: 10,
              roomEpoch: 1,
            },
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
      let posts = 0;
      const sup = new ChannelSupervisor({
        teamHub: {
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
          listOutbound: async (_id, afterSeq) => ({
            room_id: db.roomId,
            another_me_actor_id: "bot_1",
            human_actor_id: "human_1",
            latest_room_seq: 10,
            has_more: false,
            items: afterSeq < 10 ? [makeApprovalCardEvent(10, decB)] : [],
          }),
        },
        logger: silentLogger(),
        intentFlushRetryBaseMs: 10,
        intentLedgerPath: filePath,
        createAdapter: (binding) =>
          makeDiscordAdapterForBinding(binding, {
            onPost: async () => {
              posts += 1;
              return Response.json({ id: "dc_must_not_send_closed_b" });
            },
          }),
      });

      expect(await sup.reconcile()).toBe(1);
      await vi.waitFor(() => {
        expect(db.roomSeq).toBe(10);
        expect(db.adapterState.outbound_progress).toBeUndefined();
      });

      // Settled on first report with original tokB + (roomId, roomEpoch), 0 Discord POSTs,
      // refC preserved, and ledger directory completely cleaned (0 files)!
      expect(posts).toBe(0);
      expect(
        reports.some(
          (r) =>
            r.expected_outbound_intent_id === tokB &&
            r.expected_outbound_room_id === "room_R1" &&
            r.expected_outbound_room_epoch === 1 &&
            r.outbound_room_seq === 10,
        ),
      ).toBe(true);
      expect(db.adapterState.active_card_ref).toEqual(refC);
      expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(0);
      await sup.stop();
    }

    // Subcase B: Concurrent 409 during closed-card settle reads back our OWN tokB ->
    // MUST recognize tokB as own intent and settle cleanly (NEVER deadlock watching own tokB!).
    {
      const { filePath } = makeTempLedgerPath("r15-p1-3-409-self.json");
      const bindingId = "imc_r15_p1_3_409_self";
      const tokB = "tokB_own_409_readback";
      const ledger = trackLedger(
        new OutboundIntentRecoveryLedger({
          persistPath: filePath,
          retryBaseMs: 5,
          logger: silentLogger(),
        }),
      );
      expect(
        ledger.recordOwnerArmed({
          bindingId,
          intentId: tokB,
          roomId: "room_R1",
          roomSeq: 10,
          roomEpoch: 1,
        }),
      ).toBe(true);

      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 9,
        roomEpoch: 1,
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
            inFlightIntent: {
              intentId: tokB,
              stage: "card",
              index: 0,
              roomId: "room_R1",
              roomSeq: 10,
              roomEpoch: 1,
            },
          },
        },
      });
      db.closedDecisionIds.add(decB);

      let injectedFirst409 = false;
      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
        verifyBindingActive: async () => "active",
        checkDecisionOpen: async (_id, decId) =>
          db.closedDecisionIds.has(decId) ? "closed" : "open",
        reportStatus: async (_id, report) =>
          applyStrictCardIntentCas(db, report).ok,
        reportStatusDetailed: async (_id, report) => {
          if (
            !injectedFirst409 &&
            report.expected_outbound_intent_id === tokB
          ) {
            injectedFirst409 = true;
            return { ok: false, reason: "conflict", status: 409 };
          }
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
        initialOutboundSynced: true,
      };

      const settled = await deliverChannelEvent(
        runner,
        makeApprovalCardEvent(10, decB),
        {
          teamHub,
          logger: silentLogger(),
          setTypingBestEffort: () => {},
          intentLedger: ledger,
        },
        "room_R1",
      );
      expect(injectedFirst409).toBe(true);
      expect(settled).toBe(true);
      expect(db.roomSeq).toBe(10);
      expect(db.adapterState.outbound_progress).toBeUndefined();
      expect(db.adapterState.active_card_ref).toEqual(refC);
      expect(runner.foreignIntentWatch).toBeUndefined();
      expect(ledger.isWatchingForeignIntent(bindingId)).toBe(false);
      expect(ledger.hasPendingForBinding(bindingId)).toBe(false);
    }
  });

  it("R15-P1-4: 2xx + TeamHub 503 + disk write failure leaving old owner_armed on disk NEVER causes shutdown flush to discard unpersisted pending_write", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      return;
    }
    const { filePath } = makeTempLedgerPath("r15-p1-4-unpersisted-flush.json");
    const bindingId = "imc_r15_p1_4";
    const tok1 = "tok1_2xx_503_disk_fail";
    const db = createStrictDb({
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
            intentId: tok1,
            stage: "chunk",
            index: 0,
            roomId: "room_R1",
            roomSeq: 1,
            roomEpoch: 1,
          },
        },
      },
    });

    const ledger = trackLedger(
      new OutboundIntentRecoveryLedger({
        persistPath: filePath,
        retryBaseMs: 5,
        logger: silentLogger(),
      }),
    );
    expect(
      ledger.recordOwnerArmed({
        bindingId,
        intentId: tok1,
        roomId: "room_R1",
        roomSeq: 1,
        roomEpoch: 1,
      }),
    ).toBe(true);

    const ledgerDir = resolveOutboundIntentLedgerDir(filePath);
    chmodSync(ledgerDir, 0o500);
    try {
      // Disk write fails while old owner_armed remains on disk!
      expect(
        ledger.recordPending({
          kind: "post_2xx_checkpoint",
          bindingId,
          intentId: tok1,
          roomId: "room_R1",
          roomSeq: 1,
          roomEpoch: 1,
          confirmedProgress: {
            roomId: "room_R1",
            roomSeq: 1,
            sentChunks: 1,
            cardSent: false,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
          advanceWatermarkSeq: 1,
          clearOutboundProgress: true,
        }),
      ).toBe(false);

      expect(ledger.getPendingForBinding(bindingId)).toEqual([
        expect.objectContaining({
          state: "pending_write",
          intentId: tok1,
          diskPersisted: false,
        }),
      ]);

      // 1. Flush while TeamHub returns 503 AND disk still holds old owner_armed ->
      //    MUST attempt TeamHub retries and MUST NOT drop the in-memory pending_write!
      let flushCallsWhile503 = 0;
      await ledger.flushAll(
        {
          teamHub: {
            reportStatus: async () => false,
            reportStatusDetailed: async () => {
              flushCallsWhile503 += 1;
              return { ok: false, reason: "uncertain", status: 503 };
            },
          },
          logger: silentLogger(),
        },
        { maxAttempts: 2, retryBaseMs: 5, maxTotalMs: 500 },
      );
      expect(flushCallsWhile503).toBe(2);
      expect(ledger.hasPendingWrite()).toBe(true);
      expect(ledger.getPendingForBinding(bindingId)).toHaveLength(1);

      // 2. Shutdown flush when TeamHub recovers (503 on attempt 1, 200 OK on attempt 2)
      //    while disk is STILL read-only -> MUST settle DB with tok1 CAS!
      let recoveryAttempt = 0;
      await ledger.flushAll(
        {
          teamHub: {
            reportStatus: async (_id, report) =>
              applyStrictCardIntentCas(db, report).ok,
            reportStatusDetailed: async (_id, report) => {
              recoveryAttempt += 1;
              if (recoveryAttempt === 1) {
                return { ok: false, reason: "uncertain", status: 503 };
              }
              return applyStrictCardIntentCas(db, report);
            },
          },
          logger: silentLogger(),
        },
        { maxAttempts: 3, retryBaseMs: 5, maxTotalMs: 500 },
      );
      expect(recoveryAttempt).toBe(2);
      expect(db.roomSeq).toBe(1);
      expect(db.adapterState.outbound_progress).toBeUndefined();
    } finally {
      chmodSync(ledgerDir, 0o700);
    }

    // Once disk recovers, cleanup removes leftover owner_armed file cleanly.
    expect(ledger.clearIntentForRoomEpoch(bindingId, tok1, "room_R1", 1)).toBe(
      true,
    );
    expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(0);
  });

  it("R15-P1-5: 409 conflict readback and foreign_watch completion returning ref-only Card C strictly clear old Card A first, then sync & preserve C so clicking C NEVER strips C's buttons", async () => {
    const decA = "dec_r15_p1_5_old_a";
    const msgA = "dc_msg_r15_p1_5_a";
    const decC = "dec_r15_p1_5_ref_only_c";
    const msgC = "dc_msg_r15_p1_5_c";
    const cardA: PendingCardState = {
      kind: "approval",
      decisionId: decA,
      decisionKind: "runtime_permission",
      version: 1,
      title: "Old Superseded Card A",
    };
    const refA = {
      tag: channelCardDecisionTag(decA),
      decisionId: decA,
      kind: "approval",
      version: 1,
      messageId: msgA,
    };
    const refC = {
      tag: channelCardDecisionTag(decC),
      decisionId: decC,
      kind: "approval",
      version: 1,
      messageId: msgC,
    };

    const runScenario = async (mode: "conflict_409" | "foreign_watch_end") => {
      const bindingId = `imc_r15_p1_5_${mode}`;
      const { filePath } = makeTempLedgerPath(`r15-p1-5-${mode}.json`);
      const ledger = trackLedger(
        new OutboundIntentRecoveryLedger({
          persistPath: filePath,
          retryBaseMs: 5,
          logger: silentLogger(),
        }),
      );
      // Initial DB starts with old Card A; then authoritative readback returns
      // pending_card = undefined + active_card_ref = refC (ref-only Card C!).
      const initialDb = createStrictDb({
        roomId: "room_R1",
        roomSeq: 9,
        roomEpoch: 1,
        pendingCard: structuredClone(
          cardA as unknown as Record<string, unknown>,
        ),
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refA },
      });
      const authoritativeDb = createStrictDb({
        roomId: "room_R1",
        roomSeq: 10,
        roomEpoch: 1,
        pendingCard: undefined,
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refC },
      });

      let sock: ControlledSocket | undefined;
      const strippedMessages: string[] = [];
      const cardActions: Array<{ decisionId?: string; externalId?: string }> =
        [];

      const adapter = makeDiscordAdapterForBinding(
        makeBindingFromDb(bindingId, initialDb),
        {
          onSocket: (s) => {
            sock = s;
          },
          onPatch: async (url, body) => {
            if (
              Array.isArray(body.components) &&
              body.components.length === 0
            ) {
              strippedMessages.push(url);
            }
            return Response.json({ id: "patched" });
          },
          onFollowup: async () => Response.json({ id: "fu_1" }),
        },
      );
      const controller = new AbortController();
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
        pendingCard: structuredClone(cardA),
        initialActiveCardRef: structuredClone(refA),
        initialOutboundSynced: true,
      };
      const startPromise = adapter.start({
        signal: controller.signal,
        onInbound: async () => true,
        onStatus: async () => true,
        onCardAction: async (action) => {
          cardActions.push({
            ...(action.decisionId ? { decisionId: action.decisionId } : {}),
            externalId: action.externalId,
          });
          return "deferred";
        },
        shouldDeferCardCallback: () => false,
        verifyBindingActive: async () => true,
      });

      try {
        await vi.waitFor(() => expect(sock).toBeDefined());
        sock!.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
        sock!.emit({
          op: 0,
          s: 1,
          t: "READY",
          d: { session_id: `sess_${mode}`, user: { id: BOT_ID } },
        });
        await new Promise((r) => setTimeout(r, 20));

        if (mode === "conflict_409") {
          const outcome = await handleOutboundIntentConflict(
            runner,
            {
              teamHub: {
                listEnabledBindings: async () => [
                  makeBindingFromDb(bindingId, authoritativeDb),
                ],
              },
              logger: silentLogger(),
              intentLedger: ledger,
            },
            {
              intentId: "tok_old_a_409",
              roomId: "room_R1",
              roomSeq: 10,
              roomEpoch: 1,
              source: "test_409_ref_only_c",
            },
          );
          expect(outcome).toBe("cleared");
        } else {
          expect(
            ledger.markForeignIntentWatch({
              bindingId,
              foreignIntentId: "tok_foreign_done",
              roomId: "room_R1",
              roomSeq: 10,
              roomEpoch: 1,
            }),
          ).toBe(true);
          runner.foreignIntentWatch = {
            intentId: "tok_foreign_done",
            roomId: "room_R1",
            roomSeq: 10,
            roomEpoch: 1,
          };
          const settled = await ledger.settlePendingForRunner(runner, {
            teamHub: {
              listEnabledBindings: async () => [
                makeBindingFromDb(bindingId, authoritativeDb),
              ],
              reportStatus: async () => true,
            },
            logger: silentLogger(),
          });
          expect(settled).toBe(true);
        }

        // Old Card A MUST be cleared and ref-only Card C MUST be preserved!
        expect(runner.pendingCard).toBeUndefined();
        expect(runner.initialActiveCardRef).toEqual(refC);

        // 1. Click Card C button -> MUST match preserved refC, invoke onCardAction,
        //    and send ZERO button-strip PATCHes on msgC!
        sock!.emit({
          op: 0,
          s: 2,
          t: "INTERACTION_CREATE",
          d: {
            id: `ix_c_${mode}`,
            application_id: BOT_ID,
            token: `tok_c_${mode}`,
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
          expect(cardActions.length).toBeGreaterThanOrEqual(1);
        });
        expect(cardActions.every((a) => a.decisionId === decC)).toBe(true);
        expect(strippedMessages.some((u) => u.includes(msgC))).toBe(false);

        // 2. Click old superseded Card A button -> MUST be treated as stale and strip msgA!
        sock!.emit({
          op: 0,
          s: 3,
          t: "INTERACTION_CREATE",
          d: {
            id: `ix_a_${mode}`,
            application_id: BOT_ID,
            token: `tok_a_${mode}`,
            type: 3,
            channel_id: DM_CHANNEL_ID,
            channel: { id: DM_CHANNEL_ID, type: 1 },
            user: { id: OWNER_ID, username: "owner" },
            message: { id: msgA, channel_id: DM_CHANNEL_ID },
            data: {
              custom_id: `ap:${channelCardDecisionTag(decA)}:1:1`,
              component_type: 2,
            },
          },
        });
        await vi.waitFor(() => {
          expect(strippedMessages.some((u) => u.includes(msgA))).toBe(true);
        });
        expect(strippedMessages.some((u) => u.includes(msgC))).toBe(false);
      } finally {
        controller.abort();
        await startPromise.catch(() => undefined);
      }
    };

    await runScenario("conflict_409");
    await runScenario("foreign_watch_end");
  });

  it("R15-P1-6: async paginated history readback of old Card C MUST discard C and NEVER overwrite newer Card D committed in the same room and same epoch", async () => {
    const bindingId = "imc_r15_p1_6";
    const decC = "dec_r15_p1_6_old_c";
    const decD = "dec_r15_p1_6_new_d";
    const refC = {
      tag: channelCardDecisionTag(decC),
      decisionId: decC,
      kind: "approval",
      version: 1,
      messageId: "dc_msg_r15_c",
    };
    const cardD: PendingCardState = {
      kind: "approval",
      decisionId: decD,
      decisionKind: "runtime_permission",
      version: 1,
      title: "Newer Same-Room Same-Epoch Card D",
    };
    const refD = {
      tag: channelCardDecisionTag(decD),
      decisionId: decD,
      kind: "approval",
      version: 1,
      messageId: "dc_msg_r15_d",
    };

    // Subcase A: Card D commits in the SAME room & SAME epoch (even before watermark
    // advances AND with watermark advance) while multi-page listOutbound is awaiting!
    for (const advanceWatermark of [false, true] as const) {
      const dbRefC = createStrictDb({
        roomId: "room_R1",
        roomSeq: 10,
        roomEpoch: 1,
        pendingCard: undefined,
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refC },
      });
      const adapter = makeDiscordAdapterForBinding(
        makeBindingFromDb(bindingId, dbRefC),
        {},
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
        outboundSeq: 10,
        pendingCard: undefined,
        initialActiveCardRef: structuredClone(refC),
        initialOutboundSynced: true,
      };

      const page2Entered = deferred();
      const releasePage2 = deferred();
      let pageCalls = 0;

      const refreshPromise = refreshUnhydratedActiveCardRefFromTeamHub(
        runner,
        { decisionId: decC, expectedVersion: 1 },
        {
          teamHub: {
            listEnabledBindings: async () => [
              makeBindingFromDb(bindingId, dbRefC),
            ],
            checkDecisionOpen: async () => "open",
            reportStatus: async () => true,
            ingestInbound: acceptInbound,
            listOutbound: async () => {
              pageCalls += 1;
              if (pageCalls === 1) {
                return {
                  room_id: "room_R1",
                  another_me_actor_id: "bot_1",
                  human_actor_id: "human_1",
                  latest_room_seq: 10,
                  has_more: true,
                  items: [makeApprovalCardEvent(9, decC)],
                };
              }
              page2Entered.resolve();
              await releasePage2.promise;
              return {
                room_id: "room_R1",
                another_me_actor_id: "bot_1",
                human_actor_id: "human_1",
                latest_room_seq: 10,
                has_more: false,
                items: [
                  {
                    room_seq: 10,
                    event_type: "message_created",
                    message_id: "msg_plain_10",
                    author_actor_id: "bot_1",
                    author_kind: "agent",
                    message_kind: "conversation",
                    raw_message: "Trailing plain text",
                  },
                ],
              };
            },
          },
          isLive: () => true,
        },
      );

      await page2Entered.promise;
      // Commit newer Card D in the EXACT SAME (room_R1, epoch 1)!
      runner.pendingCard = structuredClone(cardD);
      runner.initialActiveCardRef = structuredClone(refD);
      if (advanceWatermark) {
        runner.outboundSeq = 11;
      }
      adapter.syncAdapterCardState({
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: refD,
      });
      adapter.syncPendingCard(cardD);

      releasePage2.resolve();

      expect(await refreshPromise).toBe("deferred");
      // Card D MUST NOT be overwritten by stale Card C in runner OR adapter!
      expect(runner.pendingCard?.decisionId).toBe(decD);
      expect(runner.initialActiveCardRef).toEqual(refD);
      expect(adapter.getPendingCardStatePatch(cardD)).toEqual({
        active_card_ref: expect.objectContaining({
          decisionId: decD,
          messageId: "dc_msg_r15_d",
        }),
      });
    }

    // Subcase B: Card D commits while checkDecisionOpen is awaiting (and listOutbound
    // is never reached) -> fallback MUST NOT overwrite runner.initialActiveCardRef with refC!
    {
      const dbRefC = createStrictDb({
        roomId: "room_R1",
        roomSeq: 10,
        roomEpoch: 1,
        pendingCard: undefined,
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refC },
      });
      const adapter = makeDiscordAdapterForBinding(
        makeBindingFromDb(bindingId, dbRefC),
        {},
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
        outboundSeq: 10,
        pendingCard: undefined,
        initialActiveCardRef: structuredClone(refC),
        initialOutboundSynced: true,
      };
      const checkEntered = deferred();
      const releaseCheck = deferred();
      let listOutboundCalls = 0;

      const refreshPromise = refreshUnhydratedActiveCardRefFromTeamHub(
        runner,
        { decisionId: decC, expectedVersion: 1 },
        {
          teamHub: {
            listEnabledBindings: async () => [
              makeBindingFromDb(bindingId, dbRefC),
            ],
            checkDecisionOpen: async () => {
              checkEntered.resolve();
              await releaseCheck.promise;
              return "open";
            },
            reportStatus: async () => true,
            ingestInbound: acceptInbound,
            listOutbound: async () => {
              listOutboundCalls += 1;
              return undefined;
            },
          },
          isLive: () => true,
        },
      );

      await checkEntered.promise;
      runner.pendingCard = structuredClone(cardD);
      runner.initialActiveCardRef = structuredClone(refD);
      runner.outboundSeq = 11;
      adapter.syncAdapterCardState({
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: refD,
      });
      adapter.syncPendingCard(cardD);
      releaseCheck.resolve();

      expect(await refreshPromise).toBe("deferred");
      expect(listOutboundCalls).toBe(0);
      expect(runner.pendingCard?.decisionId).toBe(decD);
      expect(runner.initialActiveCardRef).toEqual(refD);
    }
  });
});
