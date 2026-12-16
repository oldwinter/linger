import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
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
import { handlePausedAmbiguousOutbound } from "../../src/channels/outbound-delivery-wal.js";
import {
  OutboundIntentRecoveryLedger,
  syncAuthoritativePostSettlementCardState,
} from "../../src/channels/outbound-intent-ledger.js";
import {
  buildOwnerClaimFilename,
  isLocalProcessAlive,
  listOutboundIntentLedgerEntryFiles,
  resolveOutboundIntentLedgerDir,
  tryClaimDeadOwnerArmedEntry,
  writeOutboundIntentLedgerEntry,
  type PersistedOwnerArmedIntentEntry,
} from "../../src/channels/outbound-intent-ledger-store.js";
import {
  ChannelSupervisor,
  ShutdownFlushIncompleteError,
} from "../../src/channels/supervisor.js";
import { applyReconciledBindingRoomUpdate } from "../../src/channels/supervisor-room-state.js";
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
  type StrictCardCasDb,
} from "./discord-round11-helpers.js";

const tempDirs: string[] = [];
const activeLedgers: OutboundIntentRecoveryLedger[] = [];

function makeTempLedgerPath(filename = "outbound-intent-handoff.json"): {
  readonly dir: string;
  readonly filePath: string;
} {
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-r16-ledger-"));
  tempDirs.push(dir);
  return { dir, filePath: path.join(dir, filename) };
}

function trackLedger(
  ledger: OutboundIntentRecoveryLedger,
): OutboundIntentRecoveryLedger {
  activeLedgers.push(ledger);
  return ledger;
}

function createLedger(persistPath: string): OutboundIntentRecoveryLedger {
  return trackLedger(
    new OutboundIntentRecoveryLedger({
      persistPath,
      retryBaseMs: 5,
      logger: silentLogger(),
    }),
  );
}

function makeStrictTeamHub(
  bindingId: string,
  db: StrictCardCasDb,
  overrides: Partial<ChannelsTeamHubClient> = {},
): ChannelsTeamHubClient {
  return {
    listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
    verifyBindingActive: async () => "active",
    checkDecisionOpen: async (_id, decId) =>
      db.closedDecisionIds.has(decId) ? "closed" : "open",
    reportStatus: async (_id, report) =>
      applyStrictCardIntentCas(db, report).ok,
    reportStatusDetailed: async (_id, report) =>
      applyStrictCardIntentCas(db, report),
    ingestInbound: acceptInbound,
    listOutbound: async () => undefined,
    ...overrides,
  };
}

function makeInFlightProgress(params: {
  readonly roomSeq: number;
  readonly intentId: string;
  readonly stage: "chunk" | "card" | "document";
  readonly sentChunks?: number;
  readonly cardSent?: boolean;
  readonly cardPersisted?: boolean;
  readonly sentDocuments?: number;
}) {
  return {
    roomId: "room_R1",
    roomSeq: params.roomSeq,
    sentChunks: params.sentChunks ?? 0,
    cardSent: params.cardSent ?? false,
    cardPersisted: params.cardPersisted ?? false,
    sentHtmlAttachments: 0,
    sentDocuments: params.sentDocuments ?? 0,
    inFlightIntent: {
      intentId: params.intentId,
      stage: params.stage,
      index: 0,
      roomId: "room_R1",
      roomSeq: params.roomSeq,
      roomEpoch: 1,
    },
  };
}

function makeApprovalCardAndRef(
  decisionId: string,
  title: string,
  messageId: string,
): {
  readonly card: PendingCardState;
  readonly ref: Record<string, unknown>;
} {
  return {
    card: {
      kind: "approval",
      decisionId,
      decisionKind: "runtime_permission",
      version: 1,
      title,
    },
    ref: {
      tag: channelCardDecisionTag(decisionId),
      decisionId,
      kind: "approval",
      version: 1,
      messageId,
    },
  };
}

function makeTestRunner(
  bindingId: string,
  db: StrictCardCasDb,
  handlers: Parameters<typeof makeDiscordAdapterForBinding>[1] = {},
  overrides: Partial<OutboundRunnerState> = {},
): OutboundRunnerState {
  return {
    bindingId,
    adapter: makeDiscordAdapterForBinding(
      makeBindingFromDb(bindingId, db),
      handlers,
    ),
    roomId: db.roomId,
    persistedOutboundRoomId: db.roomId,
    outboundRoomEpoch: db.roomEpoch,
    outboundRoomEpochConfirmed: true,
    anotherMeActorId: "bot_1",
    humanActorId: "human_1",
    outboundSeq: db.roomSeq,
    pendingCard: undefined,
    ...overrides,
  };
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
  for (let candidate = 999_001; candidate < 999_200; candidate += 1) {
    if (!isLocalProcessAlive(candidate)) {
      return candidate;
    }
  }
  throw new Error("Could not obtain a provably dead local PID (ESRCH)");
}

function setupDualFailureSupervisor(
  filename: string,
  bindingId: string,
  rawMessage: string,
) {
  const { filePath } = makeTempLedgerPath(filename);
  const ledgerDir = resolveOutboundIntentLedgerDir(filePath);
  const db = createStrictDb({ roomId: "room_R1", roomSeq: 0, roomEpoch: 1 });
  const msgEvent: InternalIMChannelOutboundEvent = {
    room_seq: 1,
    event_type: "message_created",
    message_id: `msg_${bindingId}`,
    author_actor_id: "bot_1",
    author_kind: "agent",
    message_kind: "conversation",
    raw_message: rawMessage,
  };
  let failTeamHub503 = false;
  const postReturned = deferred();
  const teamHub = makeStrictTeamHub(bindingId, db, {
    reportStatus: async (_id, report) =>
      failTeamHub503 ? false : applyStrictCardIntentCas(db, report).ok,
    reportStatusDetailed: async (_id, report) =>
      failTeamHub503
        ? { ok: false, reason: "uncertain", status: 503 }
        : applyStrictCardIntentCas(db, report),
    listOutbound: async (_id, afterSeq) => ({
      room_id: db.roomId,
      another_me_actor_id: "bot_1",
      human_actor_id: "human_1",
      latest_room_seq: 1,
      has_more: false,
      items: afterSeq < 1 ? [msgEvent] : [],
    }),
  });
  const sup = new ChannelSupervisor({
    teamHub,
    logger: silentLogger(),
    intentFlushRetryBaseMs: 5,
    intentLedgerPath: filePath,
    createAdapter: (binding) =>
      makeDiscordAdapterForBinding(binding, {
        onPost: async () => {
          failTeamHub503 = true;
          chmodSync(ledgerDir, 0o500);
          postReturned.resolve();
          return Response.json({ id: `dc_${bindingId}_1` });
        },
      }),
  });
  return {
    filePath,
    ledgerDir,
    db,
    teamHub,
    sup,
    postReturned,
    setFailTeamHub503: (next: boolean) => {
      failTeamHub503 = next;
    },
  };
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
          try {
            chmodSync(path.join(dir, name), 0o700);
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

describe("PR #1684 Discord Codex Round 16 closure invariants (5 P1 + 1 P2)", () => {
  it("R16-P1-1: when owner B dies during foreign_watch, observer A detects ESRCH on next poll, claims atomically, and recovers both crash orphans and post_2xx_checkpoints without hanging", async () => {
    const currentHost = os.hostname().trim() || "localhost";

    // Subcase A: B is a live OS process holding `owner_armed`; A1 & A2 stay
    // read-only in `foreign_watch` while B is alive, then B dies (SIGKILL -> ESRCH)
    // and exactly one contender wins atomic takeover on the next poll.
    {
      const { filePath } = makeTempLedgerPath("r16-p1-1-orphan.json");
      const bindingId = "imc_r16_p1_1_orphan";
      const tokB = "tok_r16_p1_1_dead_b";

      const sleeper = spawn(
        process.execPath,
        ["-e", "setInterval(() => {}, 60000)"],
        { stdio: "ignore" },
      );
      const bPid = sleeper.pid!;
      expect(bPid).toBeGreaterThan(0);
      expect(isLocalProcessAlive(bPid)).toBe(true);

      try {
        expect(
          writeOutboundIntentLedgerEntry(filePath, {
            kind: "owner_armed",
            bindingId,
            roomId: "room_R1",
            roomSeq: 1,
            roomEpoch: 1,
            intentId: tokB,
            ownerInstanceId: "inst_b_os_proc",
            ownerPid: bPid,
            ownerHost: currentHost,
            updatedAt: Date.now(),
          }).status,
        ).toBe("written");

        const db = createStrictDb({
          roomId: "room_R1",
          roomSeq: 0,
          roomEpoch: 1,
          adapterState: {
            dm_channel_id: DM_CHANNEL_ID,
            outbound_progress: makeInFlightProgress({
              roomSeq: 1,
              intentId: tokB,
              stage: "chunk",
            }),
          },
        });
        const msgEvent: InternalIMChannelOutboundEvent = {
          room_seq: 1,
          event_type: "message_created",
          message_id: "msg_r16_p1_1_1",
          author_actor_id: "bot_1",
          author_kind: "agent",
          message_kind: "conversation",
          raw_message: "In-flight message owned by B",
        };
        let discordPosts = 0;
        const teamHub = makeStrictTeamHub(bindingId, db);
        const ledgerA1 = createLedger(filePath);
        const ledgerA2 = createLedger(filePath);
        const watch = {
          intentId: tokB,
          roomId: "room_R1",
          roomSeq: 1,
          roomEpoch: 1,
        };
        for (const ledger of [ledgerA1, ledgerA2]) {
          expect(
            ledger.markForeignIntentWatch({
              bindingId,
              foreignIntentId: tokB,
              roomId: "room_R1",
              roomSeq: 1,
              roomEpoch: 1,
            }),
          ).toBe(true);
        }
        const postHandler = {
          onPost: async () => {
            discordPosts += 1;
            return Response.json({ id: `dc_${String(discordPosts)}` });
          },
        };
        const runnerA1 = makeTestRunner(bindingId, db, postHandler, {
          foreignIntentWatch: { ...watch },
        });
        const runnerA2 = makeTestRunner(bindingId, db, postHandler, {
          foreignIntentWatch: { ...watch },
        });

        // Poll while B is ALIVE -> strictly read-only in foreign_watch.
        expect(
          await ledgerA1.settlePendingForRunner(runnerA1, {
            teamHub,
            logger: silentLogger(),
          }),
        ).toBe(false);
        expect(ledgerA1.isWatchingForeignIntent(bindingId)).toBe(true);
        expect(runnerA1.foreignIntentWatch?.intentId).toBe(tokB);
        expect(db.runtimeErrorCode).toBeUndefined();

        // Kill B and confirm real OS ESRCH.
        const exitPromise = new Promise<void>((resolve) => {
          sleeper.once("exit", () => resolve());
        });
        sleeper.kill("SIGKILL");
        await exitPromise;
        await vi.waitFor(() => {
          expect(isLocalProcessAlive(bPid)).toBe(false);
        });

        // Next poll after B died -> A1 wins exclusive atomic claim and exits foreign_watch.
        expect(
          await ledgerA1.settlePendingForRunner(runnerA1, {
            teamHub,
            logger: silentLogger(),
          }),
        ).toBe(true);
        expect(ledgerA1.isWatchingForeignIntent(bindingId)).toBe(false);
        expect(runnerA1.foreignIntentWatch).toBeUndefined();
        expect(runnerA1.outboundProgress?.inFlightIntent?.intentId).toBe(tokB);

        // Contender A2 polling while winner A1 is alive stays strictly in foreign_watch.
        expect(
          await ledgerA2.settlePendingForRunner(runnerA2, {
            teamHub,
            logger: silentLogger(),
          }),
        ).toBe(false);
        expect(ledgerA2.isWatchingForeignIntent(bindingId)).toBe(true);

        // Winner A1 promotes dead orphan tokB to DISCORD_AMBIGUOUS_DELIVERY with ZERO duplicate POSTs.
        const delivered = await deliverChannelEvent(
          runnerA1,
          msgEvent,
          {
            teamHub,
            logger: silentLogger(),
            setTypingBestEffort: () => {},
            intentLedger: ledgerA1,
          },
          "room_R1",
        );
        expect(delivered).toBe(false);
        expect(discordPosts).toBe(0);
        expect(db.runtimeErrorCode).toBe("DISCORD_AMBIGUOUS_DELIVERY");
        const finalProg = parseOutboundEventProgress(
          db.adapterState.outbound_progress,
        );
        expect(finalProg?.ambiguousDelivery?.errorCode).toBe(
          "DISCORD_AMBIGUOUS_DELIVERY",
        );
        expect(finalProg?.inFlightIntent).toBeUndefined();
      } finally {
        try {
          sleeper.kill("SIGKILL");
        } catch {
          // already exited
        }
      }
    }

    // Subcase B: While A is in foreign_watch, B confirms 2xx, persists
    // `post_2xx_checkpoint`, and dies -> A adopts and replays settlement cleanly.
    {
      const { filePath } = makeTempLedgerPath("r16-p1-1-post2xx.json");
      const bindingId = "imc_r16_p1_1_post2xx";
      const tokB = "tok_r16_p1_1_post2xx";
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 0,
        roomEpoch: 1,
        adapterState: {
          dm_channel_id: DM_CHANNEL_ID,
          outbound_progress: makeInFlightProgress({
            roomSeq: 1,
            intentId: tokB,
            stage: "chunk",
          }),
        },
      });
      const ledgerB = createLedger(filePath);
      expect(
        ledgerB.recordOwnerArmed({
          bindingId,
          intentId: tokB,
          roomId: "room_R1",
          roomSeq: 1,
          roomEpoch: 1,
        }),
      ).toBe(true);

      const ledgerA = createLedger(filePath);
      expect(
        ledgerA.markForeignIntentWatch({
          bindingId,
          foreignIntentId: tokB,
          roomId: "room_R1",
          roomSeq: 1,
          roomEpoch: 1,
        }),
      ).toBe(true);
      const runnerA = makeTestRunner(
        bindingId,
        db,
        {},
        {
          foreignIntentWatch: {
            intentId: tokB,
            roomId: "room_R1",
            roomSeq: 1,
            roomEpoch: 1,
          },
        },
      );
      const teamHub = makeStrictTeamHub(bindingId, db);

      expect(
        await ledgerA.settlePendingForRunner(runnerA, {
          teamHub,
          logger: silentLogger(),
        }),
      ).toBe(false);
      expect(ledgerA.isWatchingForeignIntent(bindingId)).toBe(true);

      expect(
        ledgerB.recordPending({
          kind: "post_2xx_checkpoint",
          bindingId,
          intentId: tokB,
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
      ).toBe(true);
      ledgerB.dispose();

      expect(
        await ledgerA.settlePendingForRunner(runnerA, {
          teamHub,
          logger: silentLogger(),
        }),
      ).toBe(true);
      expect(ledgerA.isWatchingForeignIntent(bindingId)).toBe(false);
      expect(runnerA.foreignIntentWatch).toBeUndefined();
      expect(runnerA.outboundSeq).toBe(1);
      expect(db.roomSeq).toBe(1);
      expect(db.adapterState.outbound_progress).toBeUndefined();
      expect(db.runtimeErrorCode).toBeUndefined();
      expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(0);
    }
  });

  it("R16-P1-2: post_2xx_checkpoint persisted by B AFTER A was constructed is live-read and replayed first so A NEVER marks a confirmed delivery ambiguous", async () => {
    // Subcase A: Direct handlePausedAmbiguousOutbound with ledgerA constructed
    // BEFORE B persisted post_2xx_checkpoint -> MUST replay, NOT mark ambiguous.
    {
      const { filePath } = makeTempLedgerPath("r16-p1-2-direct.json");
      const bindingId = "imc_r16_p1_2_direct";
      const tokB = "tok_r16_p1_2_final";
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 0,
        roomEpoch: 1,
        adapterState: {
          dm_channel_id: DM_CHANNEL_ID,
          outbound_progress: makeInFlightProgress({
            roomSeq: 1,
            intentId: tokB,
            stage: "chunk",
          }),
        },
      });
      const ledgerA = createLedger(filePath);
      expect(ledgerA.hasPendingForBinding(bindingId)).toBe(false);

      expect(
        writeOutboundIntentLedgerEntry(filePath, {
          kind: "post_2xx_checkpoint",
          bindingId,
          roomId: "room_R1",
          roomEpoch: 1,
          intentId: tokB,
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
          updatedAt: Date.now(),
        }).status,
      ).toBe("written");

      const progress = parseOutboundEventProgress(
        db.adapterState.outbound_progress,
      )!;
      let discordPosts = 0;
      const runnerA = makeTestRunner(
        bindingId,
        db,
        {
          onPost: async () => {
            discordPosts += 1;
            return Response.json({ id: `dc_${String(discordPosts)}` });
          },
        },
        { outboundProgress: progress },
      );
      const settled = await handlePausedAmbiguousOutbound(
        runnerA,
        {
          room_seq: 1,
          event_type: "message_created",
          message_id: "msg_r16_p1_2_direct",
          author_actor_id: "bot_1",
          author_kind: "agent",
          message_kind: "conversation",
          raw_message: "Confirmed 2xx message",
        },
        {
          teamHub: makeStrictTeamHub(bindingId, db),
          logger: silentLogger(),
          setTypingBestEffort: () => {},
          intentLedger: ledgerA,
        },
        "room_R1",
        progress,
        {
          outbound_room_id: "room_R1",
          expected_outbound_room_id: "room_R1",
          expected_outbound_room_epoch: 1,
        },
      );
      expect(settled).toBe(true);
      expect(discordPosts).toBe(0);
      expect(db.roomSeq).toBe(1);
      expect(db.adapterState.outbound_progress).toBeUndefined();
      expect(db.runtimeErrorCode).toBeUndefined();
      expect(runnerA.outboundSeq).toBe(1);
      expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(0);
    }

    // Subcase B: Intermediate multi-chunk post_2xx_checkpoint persisted by B
    // AFTER A was constructed -> deliverChannelEvent replays chunk 0 checkpoint
    // and resumes ONLY chunk 1 with ZERO duplicate chunk 0 and ZERO ambiguous.
    {
      const { filePath } = makeTempLedgerPath("r16-p1-2-multichunk.json");
      const bindingId = "imc_r16_p1_2_multi";
      const tokChunk0 = "tok_r16_p1_2_chunk0";
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 1,
        roomEpoch: 1,
        adapterState: {
          dm_channel_id: DM_CHANNEL_ID,
          outbound_progress: makeInFlightProgress({
            roomSeq: 2,
            intentId: tokChunk0,
            stage: "chunk",
          }),
        },
      });
      const ledgerA = createLedger(filePath);

      expect(
        writeOutboundIntentLedgerEntry(filePath, {
          kind: "post_2xx_checkpoint",
          bindingId,
          roomId: "room_R1",
          roomEpoch: 1,
          intentId: tokChunk0,
          confirmedProgress: {
            roomId: "room_R1",
            roomSeq: 2,
            sentChunks: 1,
            cardSent: false,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
          updatedAt: Date.now(),
        }).status,
      ).toBe("written");

      const postedBodies: string[] = [];
      const runnerA = makeTestRunner(
        bindingId,
        db,
        {
          onPost: async (_url, body) => {
            postedBodies.push(
              typeof body.content === "string" ? body.content : "",
            );
            return Response.json({
              id: `dc_multi_${String(postedBodies.length)}`,
            });
          },
        },
        {
          outboundProgress: parseOutboundEventProgress(
            db.adapterState.outbound_progress,
          ),
        },
      );
      const ok = await deliverChannelEvent(
        runnerA,
        {
          room_seq: 2,
          event_type: "message_created",
          message_id: "msg_r16_p1_2_multi",
          author_actor_id: "bot_1",
          author_kind: "agent",
          message_kind: "conversation",
          raw_message: `${"X".repeat(1900)}\n\n${"Y".repeat(350)}`,
        },
        {
          teamHub: makeStrictTeamHub(bindingId, db),
          logger: silentLogger(),
          setTypingBestEffort: () => {},
          intentLedger: ledgerA,
        },
        "room_R1",
      );
      expect(ok).toBe(true);
      expect(postedBodies).toHaveLength(1);
      expect(postedBodies[0]).toContain("YYYY");
      expect(postedBodies[0]).not.toContain("XXXX");
      expect(db.roomSeq).toBe(2);
      expect(db.adapterState.outbound_progress).toBeUndefined();
      expect(db.runtimeErrorCode).toBeUndefined();
      expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(0);
    }
  });

  it("R16-P1-3: text sent + card armed + trailing attachments pending when crashed and card closed offline settles card step under tokB CAS (preserving newer Card C), resumes trailing attachments, and advances watermark", async () => {
    const { filePath } = makeTempLedgerPath("r16-p1-3-closed-card-media.json");
    const bindingId = "imc_r16_p1_3";
    const decB = "dec_r16_p1_3_closed_b";
    const decC = "dec_r16_p1_3_newer_c";
    const tokB = "tok_r16_p1_3_card_armed";
    const deadPid = obtainRealDeadLocalPid();
    const currentHost = os.hostname().trim() || "localhost";

    const { card: cardC, ref: refC } = makeApprovalCardAndRef(
      decC,
      "Newer Protected Card C",
      "dc_msg_r16_c",
    );

    expect(
      writeOutboundIntentLedgerEntry(filePath, {
        kind: "owner_armed",
        bindingId,
        roomId: "room_R1",
        roomSeq: 5,
        roomEpoch: 1,
        intentId: tokB,
        ownerInstanceId: "inst_dead_b_r16_p1_3",
        ownerPid: deadPid,
        ownerHost: currentHost,
        updatedAt: Date.now(),
      }).status,
    ).toBe("written");

    const db = createStrictDb({
      roomId: "room_R1",
      roomSeq: 4,
      roomEpoch: 1,
      pendingCard: structuredClone(cardC as unknown as Record<string, unknown>),
      adapterState: {
        dm_channel_id: DM_CHANNEL_ID,
        active_card_ref: structuredClone(refC),
        outbound_progress: makeInFlightProgress({
          roomSeq: 5,
          intentId: tokB,
          stage: "card",
          sentChunks: 1,
          sentDocuments: 1,
        }),
      },
    });
    db.closedDecisionIds.add(decB);

    const statusReports: InternalIMChannelStatusReport[] = [];
    const uploadedFilenames: string[] = [];
    const postedTexts: string[] = [];
    const teamHub = makeStrictTeamHub(bindingId, db, {
      reportStatus: async (_id, report) => {
        statusReports.push(structuredClone(report));
        return applyStrictCardIntentCas(db, report).ok;
      },
      reportStatusDetailed: async (_id, report) => {
        statusReports.push(structuredClone(report));
        return applyStrictCardIntentCas(db, report);
      },
      downloadDocument: async (_bindingId, docId) => ({
        bytes: new Uint8Array(Buffer.from(`payload:${docId}`, "utf8")),
        filename: `${docId}.txt`,
        mediaType: "text/plain",
      }),
    });

    const ledgerA = createLedger(filePath);
    const runnerA = makeTestRunner(
      bindingId,
      db,
      {
        onPost: async (_url, body, init) => {
          if (init?.body instanceof FormData) {
            const fileEntry = init.body.get("files[0]");
            if (fileEntry && typeof fileEntry !== "string") {
              uploadedFilenames.push(fileEntry.name);
            }
            return Response.json({
              id: `dc_file_${String(uploadedFilenames.length)}`,
            });
          }
          if (typeof body.content === "string" && body.content) {
            postedTexts.push(body.content);
          }
          return Response.json({ id: `dc_text_${String(postedTexts.length)}` });
        },
      },
      {
        pendingCard: structuredClone(cardC),
        initialActiveCardRef: structuredClone(refC),
        outboundProgress: parseOutboundEventProgress(
          db.adapterState.outbound_progress,
        ),
        initialOutboundSynced: false,
      },
    );

    const delivered = await deliverChannelEvent(
      runnerA,
      {
        ...makeApprovalCardEvent(
          5,
          decB,
          "Intro text already delivered before crash",
        ),
        documents: [
          {
            document_id: "doc_already_sent_0",
            filename: "doc_already_sent_0.txt",
            media_type: "text/plain",
          },
          {
            document_id: "doc_remaining_1",
            filename: "doc_remaining_1.txt",
            media_type: "text/plain",
          },
        ],
      },
      {
        teamHub,
        logger: silentLogger(),
        setTypingBestEffort: () => {},
        intentLedger: ledgerA,
      },
      "room_R1",
    );

    expect(delivered).toBe(true);
    const cardStepClear = statusReports.find(
      (r) => r.expected_outbound_intent_id === tokB,
    );
    expect(cardStepClear).toBeDefined();
    expect(cardStepClear?.expected_outbound_room_id).toBe("room_R1");
    expect(cardStepClear?.expected_outbound_room_epoch).toBe(1);
    expect(cardStepClear?.outbound_room_seq).toBeUndefined();
    expect(cardStepClear?.clear_pending_card).toBe(true);
    expect(cardStepClear?.clear_pending_card_decision_id).toBe(decB);
    expect(cardStepClear?.adapter_state_patch?.active_card_ref).toBeUndefined();
    expect(postedTexts).toEqual([]);
    expect(uploadedFilenames).toEqual(["doc_remaining_1.txt"]);
    expect(db.roomSeq).toBe(5);
    expect(db.adapterState.outbound_progress).toBeUndefined();
    expect(db.runtimeErrorCode).toBeUndefined();
    expect(db.pendingCard?.decisionId).toBe(decC);
    expect(
      (db.adapterState.active_card_ref as Record<string, unknown> | undefined)
        ?.decisionId,
    ).toBe(decC);
    expect(runnerA.pendingCard?.decisionId).toBe(decC);
    expect(runnerA.initialActiveCardRef?.decisionId).toBe(decC);
    expect(listOutboundIntentLedgerEntryFiles(filePath)).toHaveLength(0);

    // Negative safety check: if the crash happened while a trailing document
    // itself was armed (stage === "document", NOT "card"), takeover MUST still
    // mark DISCORD_AMBIGUOUS_DELIVERY and NEVER duplicate the uncertain upload.
    {
      const { filePath: docAmbigPath } = makeTempLedgerPath(
        "r16-p1-3-doc-ambig.json",
      );
      const docBindingId = "imc_r16_p1_3_doc_ambig";
      const tokDoc = "tok_r16_p1_3_doc_armed";
      expect(
        writeOutboundIntentLedgerEntry(docAmbigPath, {
          kind: "owner_armed",
          bindingId: docBindingId,
          roomId: "room_R1",
          roomSeq: 6,
          roomEpoch: 1,
          intentId: tokDoc,
          ownerInstanceId: "inst_dead_doc_b",
          ownerPid: deadPid,
          ownerHost: currentHost,
          updatedAt: Date.now(),
        }).status,
      ).toBe("written");
      const dbDoc = createStrictDb({
        roomId: "room_R1",
        roomSeq: 5,
        roomEpoch: 1,
        adapterState: {
          dm_channel_id: DM_CHANNEL_ID,
          outbound_progress: makeInFlightProgress({
            roomSeq: 6,
            intentId: tokDoc,
            stage: "document",
            sentChunks: 1,
            cardSent: true,
            cardPersisted: true,
          }),
        },
      });
      dbDoc.closedDecisionIds.add(decB);
      let docUploads = 0;
      const runnerDoc = makeTestRunner(
        docBindingId,
        dbDoc,
        {
          onPost: async () => {
            docUploads += 1;
            return Response.json({ id: `dc_doc_${String(docUploads)}` });
          },
        },
        {
          outboundProgress: parseOutboundEventProgress(
            dbDoc.adapterState.outbound_progress,
          ),
        },
      );
      const docDelivered = await deliverChannelEvent(
        runnerDoc,
        {
          ...makeApprovalCardEvent(6, decB, "Intro text"),
          documents: [
            {
              document_id: "doc_ambig_0",
              filename: "doc_ambig_0.txt",
              media_type: "text/plain",
            },
          ],
        },
        {
          teamHub: makeStrictTeamHub(docBindingId, dbDoc),
          logger: silentLogger(),
          setTypingBestEffort: () => {},
          intentLedger: createLedger(docAmbigPath),
        },
        "room_R1",
      );
      expect(docDelivered).toBe(false);
      expect(docUploads).toBe(0);
      expect(dbDoc.runtimeErrorCode).toBe("DISCORD_AMBIGUOUS_DELIVERY");
      expect(dbDoc.roomSeq).toBe(5);
    }
  });

  it("R16-P1-4: ChannelSupervisor.stop() under dual failure (TeamHub 503 + disk persist failure) refuses to dispose, throws ShutdownFlushIncompleteError, retains unpersisted entries, and settles cleanly on retry", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      return;
    }

    // Path A: Dual failure -> stop() throws ShutdownFlushIncompleteError and
    // keeps ledger undisposed -> TeamHub recovers -> retry stop() replays
    // post_2xx_checkpoint & disposes cleanly.
    {
      const ctx = setupDualFailureSupervisor(
        "r16-p1-4-teamhub-recover.json",
        "imc_r16_p1_4_th",
        "Post-2xx settlement under dual failure",
      );
      try {
        expect(await ctx.sup.reconcile()).toBe(1);
        await ctx.postReturned.promise;
        await vi.waitFor(() => {
          expect(ctx.sup.unpersistedPendingIntentCount()).toBe(1);
        });
        const armedTok = parseOutboundEventProgress(
          ctx.db.adapterState.outbound_progress,
        )?.inFlightIntent?.intentId;
        expect(armedTok).toBeTruthy();

        let caught: unknown;
        try {
          await ctx.sup.stop();
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ShutdownFlushIncompleteError);
        expect((caught as ShutdownFlushIncompleteError).code).toBe(
          "SHUTDOWN_FLUSH_INCOMPLETE",
        );
        expect(
          (caught as ShutdownFlushIncompleteError).unpersistedPendingCount,
        ).toBe(1);
        expect(ctx.sup.unpersistedPendingIntentCount()).toBe(1);

        // Undisposed ledger remains live in activeLedgerInstanceIds, preventing
        // any co-resident observer from claiming owner_armed and marking ambiguous.
        const observer = createLedger(ctx.filePath);
        expect(
          observer.hasOwnedIntentProof(
            "imc_r16_p1_4_th",
            armedTok,
            "room_R1",
            1,
          ),
        ).toBe(false);

        ctx.setFailTeamHub503(false);
        await expect(ctx.sup.stop()).resolves.toBeUndefined();
        expect(ctx.sup.unpersistedPendingIntentCount()).toBe(0);
        const settledProg = parseOutboundEventProgress(
          ctx.db.adapterState.outbound_progress,
        );
        expect(settledProg?.sentChunks).toBe(1);
        expect(settledProg?.inFlightIntent).toBeUndefined();
        expect(settledProg?.ambiguousDelivery).toBeUndefined();

        chmodSync(ctx.ledgerDir, 0o700);
        let coldStartPosts = 0;
        const supNext = new ChannelSupervisor({
          teamHub: ctx.teamHub,
          logger: silentLogger(),
          intentFlushRetryBaseMs: 5,
          intentLedgerPath: ctx.filePath,
          createAdapter: (binding) =>
            makeDiscordAdapterForBinding(binding, {
              onPost: async () => {
                coldStartPosts += 1;
                return Response.json({ id: "dc_dup_must_not_happen" });
              },
            }),
        });
        expect(await supNext.reconcile()).toBe(1);
        await vi.waitFor(() => {
          expect(ctx.db.roomSeq).toBe(1);
          expect(ctx.db.adapterState.outbound_progress).toBeUndefined();
        });
        expect(coldStartPosts).toBe(0);
        expect(ctx.db.runtimeErrorCode).toBeUndefined();
        await supNext.stop();
      } finally {
        try {
          chmodSync(ctx.ledgerDir, 0o700);
        } catch {
          // ignore
        }
      }
    }

    // Path B: Dual failure -> stop() throws -> disk becomes writable while TeamHub
    // is STILL 503 -> retry stop() durably persists post_2xx_checkpoint & disposes.
    {
      const ctx = setupDualFailureSupervisor(
        "r16-p1-4-disk-recover.json",
        "imc_r16_p1_4_disk",
        "Post-2xx settlement persisted on disk recovery",
      );
      try {
        expect(await ctx.sup.reconcile()).toBe(1);
        await ctx.postReturned.promise;
        await vi.waitFor(() => {
          expect(ctx.sup.unpersistedPendingIntentCount()).toBe(1);
        });
        await expect(ctx.sup.stop()).rejects.toThrow(
          ShutdownFlushIncompleteError,
        );
        expect(ctx.sup.unpersistedPendingIntentCount()).toBe(1);

        chmodSync(ctx.ledgerDir, 0o700);
        await expect(ctx.sup.stop()).resolves.toBeUndefined();
        expect(ctx.sup.unpersistedPendingIntentCount()).toBe(0);

        ctx.setFailTeamHub503(false);
        let coldStartPosts = 0;
        const supNext = new ChannelSupervisor({
          teamHub: ctx.teamHub,
          logger: silentLogger(),
          intentFlushRetryBaseMs: 5,
          intentLedgerPath: ctx.filePath,
          createAdapter: (binding) =>
            makeDiscordAdapterForBinding(binding, {
              onPost: async () => {
                coldStartPosts += 1;
                return Response.json({ id: "dc_dup_must_not_happen" });
              },
            }),
        });
        expect(await supNext.reconcile()).toBe(1);
        await vi.waitFor(() => {
          expect(ctx.db.roomSeq).toBe(1);
          expect(ctx.db.adapterState.outbound_progress).toBeUndefined();
        });
        expect(coldStartPosts).toBe(0);
        await supNext.stop();
      } finally {
        try {
          chmodSync(ctx.ledgerDir, 0o700);
        } catch {
          // ignore
        }
      }
    }
  });

  it("R16-P1-5: delayed old clear-card 200 OK arriving after same-room same-epoch newer Card D reconcile MUST NOT wipe Card D from runner or Discord adapter", async () => {
    const bindingId = "imc_r16_p1_5";
    const decB = "dec_r16_p1_5_old_closed_b";
    const msgB = "dc_msg_r16_p1_5_b";
    const decD = "dec_r16_p1_5_newer_d";
    const msgD = "dc_msg_r16_p1_5_d";

    const { card: cardB, ref: refB } = makeApprovalCardAndRef(
      decB,
      "Old Closed Card B",
      msgB,
    );
    const { card: cardD, ref: refD } = makeApprovalCardAndRef(
      decD,
      "Newer Same-Room Same-Epoch Card D",
      msgD,
    );

    for (const mode of ["authoritative_empty", "ref_only_d"] as const) {
      const dbInitial = createStrictDb({
        roomId: "room_R1",
        roomSeq: 4,
        roomEpoch: 1,
        pendingCard: structuredClone(
          cardB as unknown as Record<string, unknown>,
        ),
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refB },
      });
      const dbWithD = createStrictDb({
        roomId: "room_R1",
        roomSeq: 8,
        roomEpoch: 1,
        pendingCard:
          mode === "authoritative_empty"
            ? structuredClone(cardD as unknown as Record<string, unknown>)
            : undefined,
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refD },
      });

      let sock: ControlledSocket | undefined;
      const strippedUrls: string[] = [];
      const cardActions: Array<{ decisionId?: string }> = [];
      const adapter = makeDiscordAdapterForBinding(
        makeBindingFromDb(bindingId, dbInitial),
        {
          onSocket: (s) => {
            sock = s;
          },
          onPatch: async (url, body) => {
            if (
              Array.isArray(body.components) &&
              body.components.length === 0
            ) {
              strippedUrls.push(url);
            }
            return Response.json({ id: "patched" });
          },
          onFollowup: async () => Response.json({ id: "fu" }),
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
        outboundSeq: 4,
        pendingCard: structuredClone(cardB),
        initialActiveCardRef: structuredClone(refB),
        initialOutboundSynced: false,
      };
      const startPromise = adapter.start({
        signal: controller.signal,
        onInbound: async () => true,
        onStatus: async () => true,
        onCardAction: async (action) => {
          cardActions.push({
            ...(action.decisionId ? { decisionId: action.decisionId } : {}),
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
          d: { session_id: `sess_r16_${mode}`, user: { id: BOT_ID } },
        });
        await new Promise((r) => setTimeout(r, 20));

        const clearEntered = deferred();
        const releaseClear = deferred();
        const clearPromise = deliverChannelEvent(
          runner,
          makeApprovalCardEvent(5, decB),
          {
            teamHub: makeStrictTeamHub(bindingId, dbWithD, {
              checkDecisionOpen: async () => "closed",
              reportStatus: async () => true,
              reportStatusDetailed: async () => {
                clearEntered.resolve();
                await releaseClear.promise;
                return {
                  ok: true,
                  cardStateAuthoritative: true,
                  pendingCard: undefined,
                  activeCardRef: undefined,
                };
              },
            }),
            logger: silentLogger(),
            setTypingBestEffort: () => {},
          },
          "room_R1",
        );

        await clearEntered.promise;
        applyReconciledBindingRoomUpdate(
          runner,
          makeBindingFromDb(bindingId, dbWithD),
        );
        expect(runner.outboundSeq).toBe(8);
        expect(runner.initialActiveCardRef?.decisionId).toBe(decD);

        releaseClear.resolve();
        await clearPromise;

        expect(runner.outboundSeq).toBe(8);
        if (mode === "authoritative_empty") {
          expect(runner.pendingCard?.decisionId).toBe(decD);
        } else {
          expect(runner.pendingCard).toBeUndefined();
        }
        expect(runner.initialActiveCardRef).toEqual(refD);

        sock!.emit({
          op: 0,
          s: 2,
          t: "INTERACTION_CREATE",
          d: {
            id: `ix_d_${mode}`,
            application_id: BOT_ID,
            token: `tok_d_${mode}`,
            type: 3,
            channel_id: DM_CHANNEL_ID,
            channel: { id: DM_CHANNEL_ID, type: 1 },
            user: { id: OWNER_ID, username: "owner" },
            message: { id: msgD, channel_id: DM_CHANNEL_ID },
            data: {
              custom_id: `ap:${channelCardDecisionTag(decD)}:1:1`,
              component_type: 2,
            },
          },
        });
        await vi.waitFor(() => {
          expect(cardActions.length).toBeGreaterThanOrEqual(1);
        });
        expect(cardActions.every((a) => a.decisionId === decD)).toBe(true);
        expect(strippedUrls.some((u) => u.includes(msgD))).toBe(false);
      } finally {
        controller.abort();
        await startPromise.catch(() => undefined);
      }
    }

    // Direct syncAuthoritativePostSettlementCardState guard without preRequestSnapshot.
    const dbD = createStrictDb({
      roomId: "room_R1",
      roomSeq: 8,
      roomEpoch: 1,
      pendingCard: structuredClone(cardD as unknown as Record<string, unknown>),
      adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refD },
    });
    const directRunner = makeTestRunner(
      bindingId,
      dbD,
      {},
      {
        pendingCard: structuredClone(cardD),
        initialActiveCardRef: structuredClone(refD),
      },
    );
    await syncAuthoritativePostSettlementCardState(
      directRunner,
      {
        ok: true,
        cardStateAuthoritative: true,
        pendingCard: undefined,
        activeCardRef: undefined,
      },
      {
        expectedRoomId: "room_R1",
        expectedRoomEpoch: 1,
        attemptedCardClear: true,
        clearedDecisionIds: new Set([decB]),
      },
    );
    expect(directRunner.pendingCard?.decisionId).toBe(decD);
    expect(directRunner.initialActiveCardRef).toEqual(refD);
  });

  it("R16-P2-1: exclusive claim publishes via temp-file + fsync + POSIX linkSync so ENOSPC/EIO mid-write leaves ZERO 0-byte poison claim or .tmp files and preserves exclusive single-winner takeover", () => {
    const { filePath } = makeTempLedgerPath("r16-p2-1-atomic-link.json");
    const ledgerDir = resolveOutboundIntentLedgerDir(filePath);
    const bindingId = "imc_r16_p2_1";
    const deadPid = obtainRealDeadLocalPid();
    const currentHost = os.hostname().trim() || "localhost";
    const ownerEntry: PersistedOwnerArmedIntentEntry = {
      kind: "owner_armed",
      bindingId,
      roomId: "room_R1",
      roomSeq: 3,
      roomEpoch: 1,
      intentId: "tok_r16_p2_1",
      ownerInstanceId: "inst_dead_orig",
      ownerPid: deadPid,
      ownerHost: currentHost,
      updatedAt: Date.now(),
    };
    expect(writeOutboundIntentLedgerEntry(filePath, ownerEntry).status).toBe(
      "written",
    );

    const deadCheck = (owner: {
      readonly instanceId: string;
      readonly pid: number;
      readonly host: string;
    }) =>
      owner.instanceId === "inst_dead_orig" && !isLocalProcessAlive(owner.pid);

    // 1. Simulated ENOSPC during writeFileSync -> ZERO poison .claim or .tmp files.
    const enospcRes = tryClaimDeadOwnerArmedEntry(
      filePath,
      ownerEntry,
      { instanceId: "inst_enospc", pid: process.pid, host: currentHost },
      deadCheck,
      silentLogger(),
      {
        writeFileSync: () => {
          const err = new Error(
            "ENOSPC: no space left on device",
          ) as NodeJS.ErrnoException;
          err.code = "ENOSPC";
          throw err;
        },
      },
    );
    expect(enospcRes.status).toBe("not_claimed");
    expect(readdirSync(ledgerDir).filter((f) => f.endsWith(".claim"))).toEqual(
      [],
    );
    expect(readdirSync(ledgerDir).filter((f) => f.endsWith(".tmp"))).toEqual(
      [],
    );

    // 2. Simulated EIO during fsyncSync -> ZERO poison .claim or .tmp files.
    const eioRes = tryClaimDeadOwnerArmedEntry(
      filePath,
      ownerEntry,
      { instanceId: "inst_eio", pid: process.pid, host: currentHost },
      deadCheck,
      silentLogger(),
      {
        fsyncSync: () => {
          const err = new Error(
            "EIO: input/output error",
          ) as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        },
      },
    );
    expect(eioRes.status).toBe("not_claimed");
    expect(readdirSync(ledgerDir).filter((f) => f.endsWith(".claim"))).toEqual(
      [],
    );
    expect(readdirSync(ledgerDir).filter((f) => f.endsWith(".tmp"))).toEqual(
      [],
    );

    // 3. Clean POSIX linkSync publish wins exclusively with complete JSON, 0600 mode, and ZERO .tmp leftovers.
    const winnerRes = tryClaimDeadOwnerArmedEntry(
      filePath,
      ownerEntry,
      { instanceId: "inst_winner_1", pid: process.pid, host: currentHost },
      deadCheck,
      silentLogger(),
    );
    expect(winnerRes.status).toBe("claimed");
    if (winnerRes.status === "claimed") {
      expect(winnerRes.entry.ownerInstanceId).toBe("inst_winner_1");
    }

    const claimFilename = buildOwnerClaimFilename(
      bindingId,
      "room_R1",
      1,
      "tok_r16_p2_1",
      "inst_dead_orig",
    );
    const claimPath = path.join(ledgerDir, claimFilename);
    const filesAfterWin = readdirSync(ledgerDir);
    expect(filesAfterWin).toContain(claimFilename);
    expect(filesAfterWin.filter((f) => f.endsWith(".tmp"))).toEqual([]);
    const claimStat = statSync(claimPath);
    expect(claimStat.size).toBeGreaterThan(0);
    if (process.platform !== "win32") {
      expect(claimStat.mode & 0o777).toBe(0o600);
    }
    const parsedClaim = JSON.parse(readFileSync(claimPath, "utf8")) as Record<
      string,
      unknown
    >;
    expect(parsedClaim.claimedByInstanceId).toBe("inst_winner_1");
    expect(parsedClaim.previousOwnerInstanceId).toBe("inst_dead_orig");

    // 4. Second contender hitting EEXIST on linkSync against live winner fails closed.
    const loserRes = tryClaimDeadOwnerArmedEntry(
      filePath,
      ownerEntry,
      { instanceId: "inst_loser_2", pid: process.pid, host: currentHost },
      deadCheck,
      silentLogger(),
    );
    expect(loserRes.status).toBe("not_claimed");
    expect(readdirSync(ledgerDir).filter((f) => f.endsWith(".tmp"))).toEqual(
      [],
    );
  });
});
