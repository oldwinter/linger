import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import {
  deliverChannelEvent,
  parseOutboundEventProgress,
  type OutboundDeliveryContext,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery.js";
import {
  listOutboundIntentLedgerEntryFiles,
  loadOutboundIntentLedgerFile,
  resolveOutboundIntentLedgerDir,
} from "../../src/channels/outbound-intent-ledger-store.js";
import { DiscordBotAdapter } from "../../src/channels/providers/discord/index.js";
import { ChannelSupervisor } from "../../src/channels/supervisor.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
  StatusReportOutcome,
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

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface StrictCasDb {
  adapterState: Record<string, unknown>;
  roomId: string;
  roomSeq: number;
  roomEpoch: number;
  runtimeStatus: InternalIMChannelBinding["runtime_status"];
  runtimeErrorCode: string | undefined;
  cooldownUntil: string | undefined;
  config: Record<string, unknown>;
}

function createStrictCasDb(overrides: Partial<StrictCasDb> = {}): StrictCasDb {
  return {
    adapterState: { dm_channel_id: DM_CHANNEL_ID },
    roomId: "room_R1",
    roomSeq: 0,
    roomEpoch: 1,
    runtimeStatus: "connected",
    runtimeErrorCode: undefined,
    cooldownUntil: undefined,
    config: { bot_id: BOT_ID, remote_user_id: OWNER_ID },
    ...overrides,
  };
}

function makeBindingFromDb(
  id: string,
  db: StrictCasDb,
): InternalIMChannelBinding {
  return {
    id,
    tenant_id: "ten_1",
    account_id: "acc_1",
    human_actor_id: "human_1",
    provider: "discord",
    enabled: true,
    credentials: { bot_token: VALID_DISCORD_TOKEN },
    config: structuredClone(db.config),
    adapter_state: structuredClone(db.adapterState),
    another_me_actor_id: "bot_1",
    another_me_room_id: db.roomId,
    outbound_room_id: db.roomId,
    outbound_room_seq: db.roomSeq,
    outbound_room_epoch: db.roomEpoch,
    runtime_status: db.runtimeStatus,
    ...(db.runtimeErrorCode ? { runtime_error_code: db.runtimeErrorCode } : {}),
    ...(db.cooldownUntil ? { cooldown_until: db.cooldownUntil } : {}),
  };
}

function applyStrictIntentCas(
  db: StrictCasDb,
  report: InternalIMChannelStatusReport,
): StatusReportOutcome {
  if (
    report.expected_outbound_room_id !== undefined &&
    report.expected_outbound_room_id !== db.roomId
  ) {
    return { ok: false, reason: "conflict", status: 409 };
  }
  if (
    report.expected_outbound_room_epoch !== undefined &&
    report.expected_outbound_room_epoch !== db.roomEpoch
  ) {
    return { ok: false, reason: "conflict", status: 409 };
  }
  if (report.expected_outbound_intent_id !== undefined) {
    const curProg = parseOutboundEventProgress(
      db.adapterState.outbound_progress,
    );
    if (
      !curProg ||
      curProg.ambiguousDelivery ||
      curProg.inFlightIntent?.intentId !== report.expected_outbound_intent_id
    ) {
      return { ok: false, reason: "conflict", status: 409 };
    }
  }
  if (
    report.outbound_room_seq !== undefined &&
    report.outbound_room_seq > db.roomSeq
  ) {
    db.roomSeq = report.outbound_room_seq;
  }
  if (report.runtime_status) {
    db.runtimeStatus = report.runtime_status;
  }
  if (report.clear_error_code) {
    db.runtimeErrorCode = undefined;
  } else if (report.runtime_error_code !== undefined) {
    db.runtimeErrorCode = report.runtime_error_code;
  }
  if (report.clear_cooldown) {
    db.cooldownUntil = undefined;
  } else if (report.cooldown_until !== undefined) {
    db.cooldownUntil = report.cooldown_until;
  }
  if (report.adapter_state_patch) {
    const nextState = { ...db.adapterState };
    for (const [k, v] of Object.entries(report.adapter_state_patch)) {
      if (v === null) {
        delete nextState[k];
      } else {
        nextState[k] = structuredClone(v);
      }
    }
    db.adapterState = nextState;
  }
  return { ok: true };
}

function replaceDbIntentId(db: StrictCasDb, nextIntentId: string): void {
  const cur = parseOutboundEventProgress(db.adapterState.outbound_progress)!;
  db.adapterState = {
    ...db.adapterState,
    outbound_progress: {
      ...cur,
      inFlightIntent: {
        ...cur.inFlightIntent!,
        intentId: nextIntentId,
      },
    },
  };
}

const acceptInbound: ChannelsTeamHubClient["ingestInbound"] = async () => ({
  ok: true,
  value: { accepted: true, kind: "message" },
});

function singleItemOutbound(
  db: StrictCasDb,
  event: InternalIMChannelOutboundEvent,
): ChannelsTeamHubClient["listOutbound"] {
  return async (_id, afterSeq) => ({
    room_id: db.roomId,
    another_me_actor_id: "bot_1",
    human_actor_id: "human_1",
    latest_room_seq: 1,
    has_more: false,
    items: afterSeq < 1 ? [event] : [],
  });
}

function makeDiscordAdapterForBinding(
  binding: InternalIMChannelBinding,
  onPost: (content: string) => Promise<Response>,
  extraOptions: Partial<
    ConstructorParameters<typeof DiscordBotAdapter>[0]
  > = {},
): DiscordBotAdapter {
  const sock = new ControlledSocket();
  return new DiscordBotAdapter({
    bindingId: binding.id,
    botToken: VALID_DISCORD_TOKEN,
    botId: BOT_ID,
    remoteUserId: OWNER_ID,
    initialState: binding.adapter_state,
    logger: silentLogger(),
    sleepImpl: async () => undefined,
    fetchImpl: async (input, init) => {
      const url = requestUrl(input);
      if (url.endsWith("/gateway/bot")) {
        return Response.json({ url: "wss://gateway.discord.gg" });
      }
      if (
        init?.method === "POST" &&
        url.endsWith(`/channels/${DM_CHANNEL_ID}/messages`)
      ) {
        const parsed = JSON.parse(
          typeof init.body === "string" ? init.body : "{}",
        ) as { content: string };
        return onPost(parsed.content);
      }
      return Response.json({ id: "dc_unused" });
    },
    webSocketFactory: () => {
      queueMicrotask(() => sock.bootReady(`sess_${binding.id}`));
      return sock;
    },
    ...extraOptions,
  });
}

describe("PR #1603 Codex Round 10 — Final 2 P1 + 2 P2 Closure", () => {
  const tempDirs: string[] = [];

  function makeTempLedgerPath(
    filename = "outbound-intent-ledger.json",
  ): string {
    const dir = mkdtempSync(path.join(os.tmpdir(), "linger-r10-ledger-"));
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

  it("R10-P1-1: 409 read-back discovering foreign intent tok2 enters read-only foreign-intent watch (never wipes tok2 with its own CAS or marks ambiguous across wakes/polls) and resumes cleanly once tok2 settles", async () => {
    const event: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r10_p1_1",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Foreign intent watch message",
    };

    // Part A: Full ChannelSupervisor flow (409 on ledger settlement -> read-only
    // watch across multiple wakes, retry polls, and reconciles -> owner clears tok2 -> clean delivery).
    const bindingId = "imc_r10_p1_1a";
    const db = createStrictCasDb();
    const foreignTok2 = "intent_foreign_owner_tok2";
    const armCommitted = deferred();
    const releaseArm = deferred();
    let tok1: string | undefined;
    let outage = true;
    let saw409 = false;
    let readBacksWhileWatching = 0;
    const writesWhileForeignLive: InternalIMChannelStatusReport[] = [];
    let foreignLive = false;
    let discordPosts = 0;

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => {
        if (foreignLive) {
          readBacksWhileWatching += 1;
        }
        return [makeBindingFromDb(bindingId, db)];
      },
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => {
        if (foreignLive) {
          writesWhileForeignLive.push(report);
        }
        return applyStrictIntentCas(db, report).ok;
      },
      reportStatusDetailed: async (_id, report) => {
        if (
          foreignLive &&
          (report.expected_outbound_intent_id !== undefined ||
            report.adapter_state_patch?.outbound_progress !== undefined ||
            report.runtime_error_code !== undefined)
        ) {
          writesWhileForeignLive.push(report);
        }
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tok1) {
          const res = applyStrictIntentCas(db, report);
          tok1 = incomingProg.inFlightIntent.intentId;
          armCommitted.resolve();
          await releaseArm.promise;
          return res;
        }
        if (tok1 && report.expected_outbound_intent_id === tok1) {
          if (outage) {
            return { ok: false, reason: "uncertain", status: 503 };
          }
          const res = applyStrictIntentCas(db, report);
          if (!res.ok && res.reason === "conflict") {
            saw409 = true;
          }
          return res;
        }
        return applyStrictIntentCas(db, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: singleItemOutbound(db, event),
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () => {
          discordPosts += 1;
          return Response.json({ id: `dc_r10_p1_1a_${String(discordPosts)}` });
        }),
    });

    expect(await supervisor.reconcile()).toBe(1);
    await armCommitted.promise;
    supervisor.setPaused(true);
    releaseArm.resolve();
    await vi.waitFor(() => {
      expect(supervisor.activeCount()).toBe(0);
    });
    await new Promise((r) => setTimeout(r, 60));

    // Foreign writer replaces DB intent with foreignTok2 before resume.
    replaceDbIntentId(db, foreignTok2);
    outage = false;
    foreignLive = true;

    supervisor.setPaused(false);
    await vi.waitFor(() => {
      expect(saw409).toBe(true);
      expect(readBacksWhileWatching).toBeGreaterThanOrEqual(2);
    });

    // Repeated wakes, periodic retries, and reconciles while foreignTok2 is live
    // MUST stay strictly read-only: ZERO writes with tok2 CAS, ZERO ambiguous!
    supervisor.wakeRoom(db.roomId);
    supervisor.wakeRoom(db.roomId);
    await supervisor.reconcile();
    await new Promise((r) => setTimeout(r, 90));

    expect(
      writesWhileForeignLive.filter(
        (r) =>
          r.expected_outbound_intent_id === foreignTok2 ||
          r.runtime_error_code === "DISCORD_AMBIGUOUS_DELIVERY" ||
          parseOutboundEventProgress(r.adapter_state_patch?.outbound_progress)
            ?.ambiguousDelivery !== undefined,
      ),
    ).toEqual([]);
    expect(
      parseOutboundEventProgress(db.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(foreignTok2);
    expect(
      parseOutboundEventProgress(db.adapterState.outbound_progress)
        ?.ambiguousDelivery,
    ).toBeUndefined();
    expect(db.runtimeErrorCode).toBeUndefined();
    expect(discordPosts).toBe(0);

    // Original owner clears foreignTok2 in DB -> read-only watch detects clean
    // authoritative snapshot and resumes normal delivery cleanly!
    foreignLive = false;
    db.adapterState = { dm_channel_id: DM_CHANNEL_ID };
    supervisor.wakeRoom(db.roomId);

    await vi.waitFor(() => {
      expect(db.roomSeq).toBe(1);
      expect(discordPosts).toBe(1);
    });
    expect(db.runtimeErrorCode).toBeUndefined();
    expect(
      parseOutboundEventProgress(db.adapterState.outbound_progress),
    ).toBeUndefined();
    await supervisor.stop();

    // Part B: Standalone deliverChannelEvent (without intentLedger) hitting 409
    // and observing foreignTok2 MUST NOT promote tok2 to ambiguous on the next
    // poll; it must stay strictly read-only until tok2 clears, then deliver cleanly.
    const bindingIdB = "imc_r10_p1_1b";
    const dbB = createStrictCasDb();
    const foreignTokB = "intent_foreign_tok2_standalone";
    let tok1B: string | undefined;
    let saw409B = false;
    let foreignLiveB = false;
    let writesWhileForeignLiveB = 0;
    let readBacksB = 0;
    let discordPostsB = 0;
    let inject429Once = true;

    const adapterB = new DiscordBotAdapter({
      bindingId: bindingIdB,
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: dbB.adapterState,
      logger: silentLogger(),
      sleepImpl: async () => undefined,
      fetchImpl: async () => {
        if (inject429Once) {
          inject429Once = false;
          return new Response(
            JSON.stringify({ message: "rate limited", retry_after: 1 }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        }
        discordPostsB += 1;
        return Response.json({ id: `dc_r10_p1_1b_${String(discordPostsB)}` });
      },
    });
    const runnerB: OutboundRunnerState = {
      bindingId: bindingIdB,
      adapter: adapterB,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };
    const ctxB: OutboundDeliveryContext = {
      teamHub: {
        listEnabledBindings: async () => {
          if (saw409B) readBacksB += 1;
          return [makeBindingFromDb(bindingIdB, dbB)];
        },
        verifyBindingActive: async () => "active",
        reportStatus: async (_id, report) => {
          if (foreignLiveB) writesWhileForeignLiveB += 1;
          return applyStrictIntentCas(dbB, report).ok;
        },
        reportStatusDetailed: async (_id, report) => {
          if (foreignLiveB) {
            writesWhileForeignLiveB += 1;
            return applyStrictIntentCas(dbB, report);
          }
          const incomingProg = parseOutboundEventProgress(
            report.adapter_state_patch?.outbound_progress,
          );
          if (incomingProg?.inFlightIntent && !tok1B) {
            tok1B = incomingProg.inFlightIntent.intentId;
            return applyStrictIntentCas(dbB, report);
          }
          if (tok1B && report.expected_outbound_intent_id === tok1B) {
            replaceDbIntentId(dbB, foreignTokB);
            foreignLiveB = true;
            saw409B = true;
            return applyStrictIntentCas(dbB, report);
          }
          return applyStrictIntentCas(dbB, report);
        },
        ingestInbound: acceptInbound,
        listOutbound: async () => undefined,
      },
      logger: silentLogger(),
      setTypingBestEffort: () => {},
    };

    expect(await deliverChannelEvent(runnerB, event, ctxB, "room_R1")).toBe(
      false,
    );
    expect(saw409B).toBe(true);
    expect(runnerB.foreignIntentWatch?.intentId).toBe(foreignTokB);
    expect(runnerB.outboundProgress?.inFlightIntent).toBeUndefined();

    // Next 2 polls while foreignTokB is still active MUST stay read-only!
    expect(await deliverChannelEvent(runnerB, event, ctxB, "room_R1")).toBe(
      false,
    );
    expect(await deliverChannelEvent(runnerB, event, ctxB, "room_R1")).toBe(
      false,
    );
    expect(writesWhileForeignLiveB).toBe(0);
    expect(readBacksB).toBe(3);
    expect(
      parseOutboundEventProgress(dbB.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(foreignTokB);
    expect(dbB.runtimeErrorCode).toBeUndefined();
    expect(discordPostsB).toBe(0);

    // Owner clears foreignTokB -> next poll resumes and delivers cleanly!
    foreignLiveB = false;
    dbB.adapterState = { dm_channel_id: DM_CHANNEL_ID };
    expect(await deliverChannelEvent(runnerB, event, ctxB, "room_R1")).toBe(
      true,
    );
    expect(runnerB.foreignIntentWatch).toBeUndefined();
    expect(dbB.roomSeq).toBe(1);
    expect(discordPostsB).toBe(1);
    expect(dbB.runtimeErrorCode).toBeUndefined();
  });

  it("R10-P1-2: persistent 503 on zero-POST revoke and chunk-0 2xx checkpoint survives stop() via credential-free 0600 atomic handoff file and replays original intentId CAS across brand-new cold-started Supervisor (including 409 foreign-intent safety)", async () => {
    const singleEvent: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r10_p1_2_single",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Cross-process zero-POST revoke handoff",
    };
    const twoChunkEvent: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r10_p1_2_two_chunk",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: `${"a".repeat(1900)}\n\n${"b".repeat(1900)}`,
    };

    // Part A: Zero-POST revoke hits persistent 503 across stop() -> atomic
    // handoff file (0600, zero credentials) -> brand-new Supervisor cold start
    // keeps retrying original intentId CAS through initial 503 -> delivers cleanly
    // once TeamHub recovers and deletes the handoff file immediately!
    const ledgerPathA = makeTempLedgerPath("zero-post-handoff.json");
    const bindingIdA = "imc_r10_p1_2a";
    const dbA = createStrictCasDb();
    const armCommittedA = deferred();
    const releaseArmA = deferred();
    let tok1A: string | undefined;
    let statusOutageA = true;
    const revokeAttemptsA: InternalIMChannelStatusReport[] = [];
    let postsA = 0;

    const makeTeamHubA = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdA, dbA)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(dbA, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tok1A) {
          const res = applyStrictIntentCas(dbA, report);
          tok1A = incomingProg.inFlightIntent.intentId;
          armCommittedA.resolve();
          await releaseArmA.promise;
          return res;
        }
        if (tok1A && report.expected_outbound_intent_id === tok1A) {
          revokeAttemptsA.push(report);
          if (statusOutageA) {
            return { ok: false, reason: "uncertain", status: 503 };
          }
          return applyStrictIntentCas(dbA, report);
        }
        return applyStrictIntentCas(dbA, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: singleItemOutbound(dbA, singleEvent),
    });

    const supA1 = new ChannelSupervisor({
      teamHub: makeTeamHubA(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPathA,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () => {
          postsA += 1;
          return Response.json({ id: `dc_r10_p1_2a_${String(postsA)}` });
        }),
    });
    expect(await supA1.reconcile()).toBe(1);
    await armCommittedA.promise;
    const stopA1 = supA1.stop();
    releaseArmA.resolve();
    await stopA1;

    expect(postsA).toBe(0);
    const entryFilesA = listOutboundIntentLedgerEntryFiles(ledgerPathA);
    expect(entryFilesA).toHaveLength(1);
    const entryFilePathA = path.join(
      resolveOutboundIntentLedgerDir(ledgerPathA),
      entryFilesA[0]!,
    );
    if (process.platform !== "win32") {
      expect(statSync(entryFilePathA).mode & 0o777).toBe(0o600);
    }
    const rawFileA = readFileSync(entryFilePathA, "utf8");
    expect(rawFileA).not.toContain(VALID_DISCORD_TOKEN);
    const entriesA = loadOutboundIntentLedgerFile(ledgerPathA);
    expect(entriesA).toHaveLength(1);
    expect(entriesA[0]).toMatchObject({
      bindingId: bindingIdA,
      roomId: "room_R1",
      roomEpoch: 1,
      intentId: tok1A,
      kind: "zero_post_revoke",
      confirmedProgress: { sentChunks: 0 },
    });
    expect(typeof entriesA[0]?.updatedAt).toBe("number");

    // Brand-new Supervisor process cold-starts while TeamHub STILL returns 503!
    const attemptsBeforeColdStartA = revokeAttemptsA.length;
    const supA2 = new ChannelSupervisor({
      teamHub: makeTeamHubA(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPathA,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () => {
          postsA += 1;
          return Response.json({ id: `dc_r10_p1_2a_${String(postsA)}` });
        }),
    });
    expect(await supA2.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(revokeAttemptsA.length).toBeGreaterThanOrEqual(
        attemptsBeforeColdStartA + 2,
      );
    });
    // MUST NOT mark ambiguous while 503 persists!
    expect(postsA).toBe(0);
    expect(dbA.runtimeErrorCode).toBeUndefined();
    expect(
      parseOutboundEventProgress(dbA.adapterState.outbound_progress)
        ?.ambiguousDelivery,
    ).toBeUndefined();

    // TeamHub recovers -> supA2 replays tok1A CAS -> deletes handoff file -> delivers!
    statusOutageA = false;
    supA2.wakeRoom(dbA.roomId);
    await vi.waitFor(() => {
      expect(dbA.roomSeq).toBe(1);
      expect(postsA).toBe(1);
    });
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathA)).toHaveLength(0);
    expect(dbA.runtimeErrorCode).toBeUndefined();
    for (const attempt of revokeAttemptsA) {
      expect(attempt.expected_outbound_intent_id).toBe(tok1A);
    }
    await supA2.stop();

    // Part B: Chunk-0 2xx checkpoint hits persistent 503 across stop() ->
    // brand-new Supervisor cold-starts, replays chunk-0 intentId CAS to commit
    // sentChunks=1, deletes handoff file, skips chunk 0 (0 duplicate!), and
    // delivers ONLY chunk 1!
    const ledgerPathB = makeTempLedgerPath("chunk0-handoff.json");
    const bindingIdB = "imc_r10_p1_2b";
    const dbB = createStrictCasDb();
    const first503B = deferred();
    let chunk0TokB: string | undefined;
    let cpOutageB = true;
    const cpAttemptsB: InternalIMChannelStatusReport[] = [];
    const sentContentsB: string[] = [];

    const makeTeamHubB = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdB, dbB)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(dbB, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !chunk0TokB) {
          chunk0TokB = incomingProg.inFlightIntent.intentId;
          return applyStrictIntentCas(dbB, report);
        }
        if (
          incomingProg &&
          incomingProg.sentChunks === 1 &&
          !incomingProg.inFlightIntent
        ) {
          cpAttemptsB.push(report);
          if (cpOutageB) {
            first503B.resolve();
            return { ok: false, reason: "uncertain", status: 503 };
          }
          return applyStrictIntentCas(dbB, report);
        }
        return applyStrictIntentCas(dbB, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: singleItemOutbound(dbB, twoChunkEvent),
    });

    const supB1 = new ChannelSupervisor({
      teamHub: makeTeamHubB(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPathB,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async (content) => {
          sentContentsB.push(content);
          return Response.json({
            id: `dc_r10_p1_2b_${String(sentContentsB.length)}`,
          });
        }),
    });
    expect(await supB1.reconcile()).toBe(1);
    await first503B.promise;
    await supB1.stop();

    expect(sentContentsB).toHaveLength(1);
    expect(
      listOutboundIntentLedgerEntryFiles(ledgerPathB).length,
    ).toBeGreaterThan(0);
    expect(
      parseOutboundEventProgress(dbB.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(chunk0TokB);

    // Cold-start brand-new Supervisor after TeamHub recovers: pre-flush replays
    // chunk0TokB CAS, commits sentChunks=1, cleans up file, delivers ONLY chunk 1!
    cpOutageB = false;
    const supB2 = new ChannelSupervisor({
      teamHub: makeTeamHubB(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPathB,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async (content) => {
          sentContentsB.push(content);
          return Response.json({
            id: `dc_r10_p1_2b_${String(sentContentsB.length)}`,
          });
        }),
    });
    expect(await supB2.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(dbB.roomSeq).toBe(1);
      expect(sentContentsB).toHaveLength(2);
    });
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathB)).toHaveLength(0);
    expect(sentContentsB[0]).toContain("a".repeat(100));
    expect(sentContentsB[1]).toContain("b".repeat(100));
    expect(dbB.runtimeErrorCode).toBeUndefined();
    for (const attempt of cpAttemptsB) {
      expect(attempt.expected_outbound_intent_id).toBe(chunk0TokB);
    }
    await supB2.stop();

    // Part C: Cold-start handoff replay hitting 409 because another writer
    // replaced DB with tok2 MUST enter R10-P1-1 read-only watch and NEVER wipe tok2!
    const ledgerPathC = makeTempLedgerPath("handoff-409-foreign.json");
    const bindingIdC = "imc_r10_p1_2c";
    const dbC = createStrictCasDb();
    const foreignTokC = "intent_foreign_tok2_after_restart";
    const armCommittedC = deferred();
    const releaseArmC = deferred();
    let tok1C: string | undefined;
    let outageC = true;
    let saw409C = false;
    let foreignLiveC = false;
    const foreignWritesC: InternalIMChannelStatusReport[] = [];
    let postsC = 0;

    const makeTeamHubC = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdC, dbC)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(dbC, report).ok,
      reportStatusDetailed: async (_id, report) => {
        if (
          foreignLiveC &&
          report.expected_outbound_intent_id === foreignTokC
        ) {
          foreignWritesC.push(report);
        }
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tok1C) {
          const res = applyStrictIntentCas(dbC, report);
          tok1C = incomingProg.inFlightIntent.intentId;
          armCommittedC.resolve();
          await releaseArmC.promise;
          return res;
        }
        if (tok1C && report.expected_outbound_intent_id === tok1C) {
          if (outageC) {
            return { ok: false, reason: "uncertain", status: 503 };
          }
          const res = applyStrictIntentCas(dbC, report);
          if (!res.ok && res.reason === "conflict") {
            saw409C = true;
          }
          return res;
        }
        return applyStrictIntentCas(dbC, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: singleItemOutbound(dbC, singleEvent),
    });

    const supC1 = new ChannelSupervisor({
      teamHub: makeTeamHubC(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPathC,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () => {
          postsC += 1;
          return Response.json({ id: `dc_r10_p1_2c_${String(postsC)}` });
        }),
    });
    expect(await supC1.reconcile()).toBe(1);
    await armCommittedC.promise;
    const stopC1 = supC1.stop();
    releaseArmC.resolve();
    await stopC1;
    expect(
      listOutboundIntentLedgerEntryFiles(ledgerPathC).length,
    ).toBeGreaterThan(0);

    // Another writer replaces DB with foreignTokC before Process 2 cold-starts.
    replaceDbIntentId(dbC, foreignTokC);
    outageC = false;
    foreignLiveC = true;

    const supC2 = new ChannelSupervisor({
      teamHub: makeTeamHubC(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPathC,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () => {
          postsC += 1;
          return Response.json({ id: `dc_r10_p1_2c_${String(postsC)}` });
        }),
    });
    expect(await supC2.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(saw409C).toBe(true);
    });
    supC2.wakeRoom(dbC.roomId);
    await new Promise((r) => setTimeout(r, 80));

    const watchFilesC = listOutboundIntentLedgerEntryFiles(ledgerPathC);
    expect(watchFilesC).toHaveLength(1);
    const watchRawC = readFileSync(
      path.join(resolveOutboundIntentLedgerDir(ledgerPathC), watchFilesC[0]!),
      "utf8",
    );
    expect(watchRawC).not.toContain(VALID_DISCORD_TOKEN);
    expect(loadOutboundIntentLedgerFile(ledgerPathC)).toEqual([
      expect.objectContaining({
        kind: "foreign_watch",
        bindingId: bindingIdC,
        roomId: "room_R1",
        roomEpoch: 1,
        observedIntentId: foreignTokC,
      }),
    ]);
    expect(foreignWritesC).toEqual([]);
    expect(
      parseOutboundEventProgress(dbC.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(foreignTokC);
    expect(dbC.runtimeErrorCode).toBeUndefined();
    expect(postsC).toBe(0);

    foreignLiveC = false;
    dbC.adapterState = { dm_channel_id: DM_CHANNEL_ID };
    supC2.wakeRoom(dbC.roomId);
    await vi.waitFor(() => {
      expect(dbC.roomSeq).toBe(1);
      expect(postsC).toBe(1);
    });
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathC)).toHaveLength(0);
    await supC2.stop();
  });

  it("R10-P2-1: sampling retirement generation before pre-flush and checking both pre-GET and post-GET rejects stale binding B snapshots when B fast pauses/resumes during binding A pre-flush", async () => {
    const bindingA = "imc_r10_p2_1_a";
    const bindingB = "imc_r10_p2_1_b";
    const dbA = createStrictCasDb({ roomId: "room_A" });
    const dbB = createStrictCasDb({ roomId: "room_B" });
    const eventA: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r10_p2_1_a",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Binding A message",
    };
    const eventB: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r10_p2_1_b",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Binding B message",
    };

    const ledgerPath = makeTempLedgerPath("p2-1-preflush.json");
    // Seed an unsettled unowned pending_write for binding A via Process 1 stop().
    const armA = deferred();
    const releaseArmA = deferred();
    let tokA: string | undefined;
    let outageA = true;
    const preFlushAEntered = deferred();
    const releasePreFlushA = deferred();
    let gatePreFlushA = false;

    const armB = deferred();
    const releaseArmB = deferred();
    const revokeBEntered = deferred();
    const releaseRevokeB = deferred();
    let tokB: string | undefined;
    let enabledA = true;
    let enabledB = false;
    let listCallsAfterPreFlushGate = 0;
    let listCalledWhileRevokeBInFlight = false;
    let revokeBInFlight = false;
    let postsB = 0;

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => {
        if (gatePreFlushA) {
          listCallsAfterPreFlushGate += 1;
        }
        if (revokeBInFlight) {
          listCalledWhileRevokeBInFlight = true;
        }
        const out: InternalIMChannelBinding[] = [];
        if (enabledA) out.push(makeBindingFromDb(bindingA, dbA));
        if (enabledB) out.push(makeBindingFromDb(bindingB, dbB));
        return out;
      },
      verifyBindingActive: async () => "active",
      reportStatus: async (id, report) =>
        applyStrictIntentCas(id === bindingA ? dbA : dbB, report).ok,
      reportStatusDetailed: async (id, report) => {
        const targetDb = id === bindingA ? dbA : dbB;
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (id === bindingA) {
          if (incomingProg?.inFlightIntent && !tokA) {
            const res = applyStrictIntentCas(dbA, report);
            tokA = incomingProg.inFlightIntent.intentId;
            armA.resolve();
            await releaseArmA.promise;
            return res;
          }
          if (tokA && report.expected_outbound_intent_id === tokA) {
            if (gatePreFlushA) {
              preFlushAEntered.resolve();
              await releasePreFlushA.promise;
              return applyStrictIntentCas(dbA, report);
            }
            if (outageA) {
              return { ok: false, reason: "uncertain", status: 503 };
            }
          }
          return applyStrictIntentCas(dbA, report);
        }
        // Binding B
        if (incomingProg?.inFlightIntent && !tokB) {
          const res = applyStrictIntentCas(dbB, report);
          tokB = incomingProg.inFlightIntent.intentId;
          armB.resolve();
          await releaseArmB.promise;
          return res;
        }
        if (tokB && report.expected_outbound_intent_id === tokB) {
          revokeBInFlight = true;
          revokeBEntered.resolve();
          await releaseRevokeB.promise;
          const res = applyStrictIntentCas(dbB, report);
          revokeBInFlight = false;
          return res;
        }
        return applyStrictIntentCas(targetDb, report);
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async (id, afterSeq) => {
        const isA = id === bindingA;
        const targetDb = isA ? dbA : dbB;
        const ev = isA ? eventA : eventB;
        return {
          room_id: targetDb.roomId,
          another_me_actor_id: "bot_1",
          human_actor_id: "human_1",
          latest_room_seq: 1,
          has_more: false,
          items: afterSeq < 1 ? [ev] : [],
        };
      },
    };

    // Step 1: Seed pending_write for A onto disk via sup1.
    const sup1 = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPath,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () =>
          Response.json({ id: "dc_a_unused" }),
        ),
    });
    expect(await sup1.reconcile()).toBe(1);
    await armA.promise;
    const stop1 = sup1.stop();
    releaseArmA.resolve();
    await stop1;
    expect(
      listOutboundIntentLedgerEntryFiles(ledgerPath).length,
    ).toBeGreaterThan(0);

    // Step 2: Start sup2 with ONLY binding B enabled (A is disabled/unowned,
    // still sitting in ledger as pending_write while outageA=true!).
    enabledA = false;
    enabledB = true;
    const sup2 = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPath,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () => {
          if (binding.id === bindingB) {
            postsB += 1;
            return Response.json({ id: `dc_r10_p2_1_b_${String(postsB)}` });
          }
          return Response.json({ id: "dc_a_2" });
        }),
    });

    expect(await sup2.reconcile()).toBe(1);
    await armB.promise;

    // Step 3: Trigger reconcile() which pre-flushes unowned A while B is live
    // with armed tokB. Pause A's pre-flush in flight!
    outageA = false;
    gatePreFlushA = true;
    const racingReconcile = sup2.reconcile();
    await preFlushAEntered.promise;

    // WHILE A IS PRE-FLUSHING: fast pause -> resume retires B (tokB revoke starts!).
    sup2.setPaused(true);
    releaseArmB.resolve();
    await revokeBEntered.promise;
    sup2.setPaused(false);

    // Release A's pre-flush WHILE B's revocation is STILL IN FLIGHT!
    releasePreFlushA.resolve();
    await new Promise((r) => setTimeout(r, 30));

    // Pre-GET retirement generation check MUST prevent GET while B is retiring!
    expect(listCalledWhileRevokeBInFlight).toBe(false);
    expect(listCallsAfterPreFlushGate).toBe(0);
    expect(postsB).toBe(0);

    // Release B's revocation -> B clears tokB in DB -> sup2 retries with fresh
    // post-retirement snapshot and delivers B cleanly with ZERO ambiguous halt!
    releaseRevokeB.resolve();
    expect(await racingReconcile).toBe(1);
    await vi.waitFor(() => {
      expect(dbB.roomSeq).toBe(1);
      expect(postsB).toBe(1);
    });
    expect(listCalledWhileRevokeBInFlight).toBe(false);
    expect(dbB.runtimeErrorCode).toBeUndefined();
    expect(
      parseOutboundEventProgress(dbB.adapterState.outbound_progress)
        ?.ambiguousDelivery,
    ).toBeUndefined();
    await sup2.stop();

    // Part B: Post-GET retirement settlement race — B fast pauses, revokes, AND
    // finishes retiring (#stoppingRunners.size returns to 0) WHILE GET /bindings
    // is in flight returning B's stale pre-revocation snapshot. Post-GET checks
    // on retirement generation + settle counter MUST discard the stale snapshot
    // and re-fetch a fresh clean snapshot!
    const bindingPostGet = "imc_r10_p2_1_postget";
    const dbPostGet = createStrictCasDb({ roomId: "room_PG" });
    const eventPG: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r10_p2_1_pg",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Post-GET settled retirement message",
    };
    const armPG = deferred();
    const releaseArmPG = deferred();
    const listEnteredPG = deferred();
    const releaseListPG = deferred();
    const revokeDonePG = deferred();
    let tokPG: string | undefined;
    let listCallsPG = 0;
    let postsPG = 0;

    const teamHubPG: ChannelsTeamHubClient = {
      listEnabledBindings: async () => {
        listCallsPG += 1;
        if (listCallsPG === 2) {
          // Capture stale pre-revocation snapshot (still containing tokPG!).
          const staleSnap = [makeBindingFromDb(bindingPostGet, dbPostGet)];
          expect(
            parseOutboundEventProgress(
              staleSnap[0]!.adapter_state?.outbound_progress,
            )?.inFlightIntent?.intentId,
          ).toBe(tokPG);
          listEnteredPG.resolve();
          await releaseListPG.promise;
          return staleSnap;
        }
        return [makeBindingFromDb(bindingPostGet, dbPostGet)];
      },
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) =>
        applyStrictIntentCas(dbPostGet, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tokPG) {
          const res = applyStrictIntentCas(dbPostGet, report);
          tokPG = incomingProg.inFlightIntent.intentId;
          armPG.resolve();
          await releaseArmPG.promise;
          return res;
        }
        const res = applyStrictIntentCas(dbPostGet, report);
        if (tokPG && report.expected_outbound_intent_id === tokPG && res.ok) {
          revokeDonePG.resolve();
        }
        return res;
      },
      ingestInbound: acceptInbound,
      listOutbound: singleItemOutbound(dbPostGet, eventPG),
    };

    const supPG = new ChannelSupervisor({
      teamHub: teamHubPG,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () => {
          postsPG += 1;
          return Response.json({ id: `dc_r10_p2_1_pg_${String(postsPG)}` });
        }),
    });
    expect(await supPG.reconcile()).toBe(1);
    await armPG.promise;

    const racingRecPG = supPG.reconcile();
    await listEnteredPG.promise;
    // Pause, let revocation finish completely (so #stoppingRunners.size === 0!),
    // resume, and ONLY THEN release the stale pre-revocation GET snapshot!
    supPG.setPaused(true);
    releaseArmPG.resolve();
    await revokeDonePG.promise;
    await new Promise((r) => setTimeout(r, 20));
    supPG.setPaused(false);
    releaseListPG.resolve();

    expect(await racingRecPG).toBe(1);
    await vi.waitFor(() => {
      expect(dbPostGet.roomSeq).toBe(1);
      expect(postsPG).toBe(1);
    });
    expect(listCallsPG).toBeGreaterThanOrEqual(3);
    expect(dbPostGet.runtimeErrorCode).toBeUndefined();
    expect(
      parseOutboundEventProgress(dbPostGet.adapterState.outbound_progress)
        ?.ambiguousDelivery,
    ).toBeUndefined();
    await supPG.stop();
  });

  it("R10-P2-2: long 429 cooldown settled after runner rebuild syncs directly into DiscordBotAdapter so neither wakeRoom nor periodic outbound polling can POST before cooldown expires", async () => {
    const bindingId = "imc_r10_p2_2";
    const db = createStrictCasDb();
    const event: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r10_p2_2",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Long 429 cooldown sync message",
    };

    const firstFailure503 = deferred();
    const settledAfterRebuild = deferred();
    let tok1: string | undefined;
    let statusOutage = true;
    let discordPostCalls = 0;
    let adapterCreateCount = 0;
    let rebuiltAdapter: DiscordBotAdapter | undefined;
    let nowOffsetMs = 0;
    const controlledNow = () => Date.now() + nowOffsetMs;

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingId, db)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(db, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tok1) {
          tok1 = incomingProg.inFlightIntent.intentId;
          return applyStrictIntentCas(db, report);
        }
        if (tok1 && report.expected_outbound_intent_id === tok1) {
          if (statusOutage) {
            firstFailure503.resolve();
            return { ok: false, reason: "uncertain", status: 503 };
          }
          const res = applyStrictIntentCas(db, report);
          if (res.ok && report.cooldown_until) {
            settledAfterRebuild.resolve();
          }
          return res;
        }
        return applyStrictIntentCas(db, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: singleItemOutbound(db, event),
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      outboundIntervalMs: 30,
      createAdapter: (binding) => {
        adapterCreateCount += 1;
        const adapter = makeDiscordAdapterForBinding(
          binding,
          async () => {
            discordPostCalls += 1;
            if (discordPostCalls === 1) {
              // First attempt hits long 60s 429!
              return new Response(
                JSON.stringify({ message: "rate limited", retry_after: 60 }),
                {
                  status: 429,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            return Response.json({
              id: `dc_r10_p2_2_${String(discordPostCalls)}`,
            });
          },
          { nowMs: controlledNow },
        );
        if (adapterCreateCount === 2) {
          rebuiltAdapter = adapter;
        }
        return adapter;
      },
    });

    supervisor.startBackgroundLoops();
    await firstFailure503.promise;
    expect(discordPostCalls).toBe(1);
    expect(db.cooldownUntil).toBeUndefined();

    // Pause -> resume rebuilds Runner #2 while TeamHub STILL returns 503 so
    // Runner #2's fresh DiscordBotAdapter starts with cooldownUntilMs = 0!
    supervisor.setPaused(true);
    await vi.waitFor(() => {
      expect(supervisor.activeCount()).toBe(0);
    });
    await new Promise((r) => setTimeout(r, 60));

    supervisor.setPaused(false);
    await vi.waitFor(() => {
      expect(adapterCreateCount).toBe(2);
    });
    expect(rebuiltAdapter).toBeDefined();
    expect(rebuiltAdapter!.canSend()).toEqual({ ok: true });

    // TeamHub recovers -> rebuilt Runner #2 settles the pending long-429 report!
    statusOutage = false;
    supervisor.wakeRoom(db.roomId);
    await settledAfterRebuild.promise;

    // Wait a tick for onFailureReportCommitted + syncRateLimitUntil to finish.
    await vi.waitFor(() => {
      const preflight = rebuiltAdapter!.canSend();
      expect(preflight.ok).toBe(false);
      if (!preflight.ok) {
        expect(preflight.errorCode).toBe("DISCORD_RATE_LIMITED");
        expect(preflight.runtimeStatus).toBe("cooldown");
      }
    });
    expect(db.runtimeStatus).toBe("cooldown");
    expect(db.runtimeErrorCode).toBe("DISCORD_RATE_LIMITED");
    expect(db.cooldownUntil).toBeTruthy();

    // Fire repeated wakeRoom calls AND let multiple periodic outbound polls
    // (30ms interval, modeling the 20s poll) fire BEFORE cooldown expires!
    supervisor.wakeRoom(db.roomId);
    supervisor.wakeRoom(db.roomId);
    await new Promise((r) => setTimeout(r, 120));
    supervisor.wakeRoom(db.roomId);
    await new Promise((r) => setTimeout(r, 60));

    // Also verify direct adapter sendText is strictly blocked by active cooldown!
    const directSend = await rebuiltAdapter!.sendText({
      text: "Must be blocked during active cooldown",
      roomSeq: 1,
    });
    expect(directSend.ok).toBe(false);
    if (!directSend.ok) {
      expect(directSend.errorCode).toBe("DISCORD_RATE_LIMITED");
      expect(directSend.confirmedNotSent).toBe(true);
    }

    // MUST STILL have ZERO extra Discord POSTs while cooldown is active!
    expect(discordPostCalls).toBe(1);
    expect(db.roomSeq).toBe(0);

    // Advance adapter clock past the 60s cooldown -> wake delivers cleanly!
    nowOffsetMs = 65_000;
    supervisor.wakeRoom(db.roomId);
    await vi.waitFor(() => {
      expect(db.roomSeq).toBe(1);
      expect(discordPostCalls).toBe(2);
    });
    await supervisor.stop();

    // Part B: Cross-process cold start after persistent 503 on a long 429
    // failure report restores the cooldown from the atomic handoff file,
    // settles it on the new Supervisor, syncs DiscordBotAdapter, and blocks
    // both wakeRoom and periodic outbound polls until expiry!
    const ledgerPathB = makeTempLedgerPath("p2-2-long-429-handoff.json");
    const bindingIdB = "imc_r10_p2_2_cold";
    const dbB = createStrictCasDb();
    const first503B = deferred();
    const settledB = deferred();
    let tokB: string | undefined;
    let outageB = true;
    let postsB = 0;
    let coldAdapterB: DiscordBotAdapter | undefined;

    const makeTeamHubB = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdB, dbB)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(dbB, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tokB) {
          tokB = incomingProg.inFlightIntent.intentId;
          return applyStrictIntentCas(dbB, report);
        }
        if (tokB && report.expected_outbound_intent_id === tokB) {
          if (outageB) {
            first503B.resolve();
            return { ok: false, reason: "uncertain", status: 503 };
          }
          const res = applyStrictIntentCas(dbB, report);
          if (res.ok && report.cooldown_until) {
            settledB.resolve();
          }
          return res;
        }
        return applyStrictIntentCas(dbB, report);
      },
      ingestInbound: acceptInbound,
      listOutbound: singleItemOutbound(dbB, event),
    });

    const supB1 = new ChannelSupervisor({
      teamHub: makeTeamHubB(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      intentLedgerPath: ledgerPathB,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () => {
          postsB += 1;
          return new Response(
            JSON.stringify({ message: "rate limited", retry_after: 60 }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        }),
    });
    expect(await supB1.reconcile()).toBe(1);
    await first503B.promise;
    await supB1.stop();
    expect(postsB).toBe(1);
    expect(
      listOutboundIntentLedgerEntryFiles(ledgerPathB).length,
    ).toBeGreaterThan(0);

    // Cold-start Process 2 while TeamHub still returns 503 during initial
    // pre-flush, then recover -> settles long 429 -> syncs adapter -> blocks!
    const supB2 = new ChannelSupervisor({
      teamHub: makeTeamHubB(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      outboundIntervalMs: 30,
      intentLedgerPath: ledgerPathB,
      createAdapter: (binding) => {
        const adapter = makeDiscordAdapterForBinding(binding, async () => {
          postsB += 1;
          return Response.json({ id: `dc_r10_p2_2_cold_${String(postsB)}` });
        });
        coldAdapterB = adapter;
        return adapter;
      },
    });
    supB2.startBackgroundLoops();
    await vi.waitFor(() => {
      expect(coldAdapterB).toBeDefined();
    });
    outageB = false;
    supB2.wakeRoom(dbB.roomId);
    await settledB.promise;

    await vi.waitFor(() => {
      expect(coldAdapterB!.canSend().ok).toBe(false);
    });
    expect(listOutboundIntentLedgerEntryFiles(ledgerPathB)).toHaveLength(0);
    supB2.wakeRoom(dbB.roomId);
    await new Promise((r) => setTimeout(r, 100));
    expect(postsB).toBe(1);
    expect(dbB.roomSeq).toBe(0);
    await supB2.stop();
  });
});
