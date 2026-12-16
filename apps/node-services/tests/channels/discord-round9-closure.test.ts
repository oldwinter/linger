import { afterEach, describe, expect, it, vi } from "vitest";

import { resetNodeAirgapForTest } from "../../src/airgap-runtime.js";
import {
  deliverChannelEvent,
  parseOutboundEventProgress,
  type OutboundDeliveryContext,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery.js";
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

describe("PR #1603 Codex Round 9 — Final 3 P1 Closure (R9-P1-1, R9-P1-2, R9-P1-3)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
  });

  it("R9-P1-1: fast pause->resume, racing in-flight reconcile, and fingerprint replacement wait for old runner retirement and re-fetch a fresh snapshot before hydrating so revoked inFlightIntent is never misclassified as ambiguous", async () => {
    // Part A: Fast pause -> immediate resume while runner #1's CAS revocation
    // PUT is still in flight. Supervisor MUST finish retiring runner #1 BEFORE
    // calling listEnabledBindings for runner #2, so runner #2 hydrates clean
    // DB state with ZERO false DISCORD_AMBIGUOUS_DELIVERY!
    const bindingId = "imc_r9_p1_1a";
    const db = createStrictCasDb();
    const event: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r9_p1_1a",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Fast pause-resume message",
    };

    const armCommitted = deferred();
    const releaseArmResponse = deferred();
    const revokeEntered = deferred();
    const releaseRevoke = deferred();
    let armedIntentId: string | undefined;
    let listBindingsCalls = 0;
    let adapterCreates = 0;
    let discordPosts = 0;

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => {
        listBindingsCalls += 1;
        return [makeBindingFromDb(bindingId, db)];
      },
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(db, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !armedIntentId) {
          const res = applyStrictIntentCas(db, report);
          expect(res.ok).toBe(true);
          armedIntentId = incomingProg.inFlightIntent.intentId;
          armCommitted.resolve();
          await releaseArmResponse.promise;
          return res;
        }
        if (
          armedIntentId &&
          report.expected_outbound_intent_id === armedIntentId
        ) {
          revokeEntered.resolve();
          await releaseRevoke.promise;
          return applyStrictIntentCas(db, report);
        }
        return applyStrictIntentCas(db, report);
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async (_id, afterSeq) => ({
        room_id: db.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [event] : [],
      }),
    };

    const supervisor = new ChannelSupervisor({
      teamHub,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) => {
        adapterCreates += 1;
        return makeDiscordAdapterForBinding(binding, async () => {
          discordPosts += 1;
          return Response.json({ id: `dc_r9_p1_1a_${String(discordPosts)}` });
        });
      },
    });

    expect(await supervisor.reconcile()).toBe(1);
    expect(listBindingsCalls).toBe(1);
    expect(adapterCreates).toBe(1);

    await armCommitted.promise;
    // Pause while runner #1's arming PUT already committed in DB (0 Discord POSTs),
    // then immediately resume BEFORE runner #1's CAS revocation finishes!
    supervisor.setPaused(true);
    releaseArmResponse.resolve();
    await revokeEntered.promise;

    const listCallsBeforeResume = listBindingsCalls;
    supervisor.setPaused(false);
    await new Promise((r) => setTimeout(r, 25));

    // MUST NOT fetch snapshot or start runner #2 while runner #1 is still revoking!
    expect(listBindingsCalls).toBe(listCallsBeforeResume);
    expect(adapterCreates).toBe(1);
    expect(discordPosts).toBe(0);

    // Release runner #1's CAS revocation -> DB clears inFlightIntent ->
    // supervisor fetches a FRESH post-retirement snapshot and delivers cleanly!
    releaseRevoke.resolve();
    await vi.waitFor(() => {
      expect(adapterCreates).toBe(2);
      expect(db.roomSeq).toBe(1);
      expect(discordPosts).toBe(1);
    });
    expect(listBindingsCalls).toBeGreaterThan(listCallsBeforeResume);
    expect(db.runtimeErrorCode).toBeUndefined();
    expect(
      parseOutboundEventProgress(db.adapterState.outbound_progress)
        ?.ambiguousDelivery,
    ).toBeUndefined();
    await supervisor.stop();

    // Part B: Fingerprint change in reconcile() MUST retire old runner, wait
    // for its CAS revocation to finish, and re-fetch a fresh post-retirement
    // snapshot before starting replacement runner #2!
    const bindingIdB = "imc_r9_p1_1b";
    const dbB = createStrictCasDb();
    const armCommittedB = deferred();
    const releaseArmResponseB = deferred();
    let armedIntentIdB: string | undefined;
    let listCallsB = 0;
    let adapterCreatesB = 0;
    let discordPostsB = 0;

    const teamHubB: ChannelsTeamHubClient = {
      listEnabledBindings: async () => {
        listCallsB += 1;
        return [makeBindingFromDb(bindingIdB, dbB)];
      },
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(dbB, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !armedIntentIdB) {
          const res = applyStrictIntentCas(dbB, report);
          armedIntentIdB = incomingProg.inFlightIntent.intentId;
          armCommittedB.resolve();
          await releaseArmResponseB.promise;
          return res;
        }
        return applyStrictIntentCas(dbB, report);
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbB.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [event] : [],
      }),
    };

    const supervisorB = new ChannelSupervisor({
      teamHub: teamHubB,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) => {
        adapterCreatesB += 1;
        return makeDiscordAdapterForBinding(binding, async () => {
          discordPostsB += 1;
          return Response.json({ id: `dc_r9_p1_1b_${String(discordPostsB)}` });
        });
      },
    });

    expect(await supervisorB.reconcile()).toBe(1);
    await armCommittedB.promise;
    // Mutate config fingerprint while DB STILL holds runner #1's inFlightIntent!
    dbB.config = { bot_id: BOT_ID, remote_user_id: OWNER_ID, revision: 2 };
    const reconcilePromise = supervisorB.reconcile();
    // Release runner #1's arming response so runner #1 finishes retiring & revoking!
    releaseArmResponseB.resolve();
    expect(await reconcilePromise).toBe(1);
    await vi.waitFor(() => {
      expect(adapterCreatesB).toBe(2);
      expect(dbB.roomSeq).toBe(1);
      expect(discordPostsB).toBe(1);
    });
    // Must have re-fetched after retirement (1 initial + 1 fingerprint + 1 post-retirement)!
    expect(listCallsB).toBeGreaterThanOrEqual(3);
    expect(dbB.runtimeErrorCode).toBeUndefined();
    expect(
      parseOutboundEventProgress(dbB.adapterState.outbound_progress)
        ?.ambiguousDelivery,
    ).toBeUndefined();
    await supervisorB.stop();

    // Part C: An in-flight reconcile() whose listEnabledBindings started BEFORE
    // setPaused(true) -> setPaused(false) MUST discard the stale pre-pause
    // snapshot (which still contains old inFlightIntent), wait for retirement,
    // and re-fetch a fresh post-retirement snapshot!
    const bindingIdC = "imc_r9_p1_1c";
    const dbC = createStrictCasDb();
    const armCommittedC = deferred();
    const releaseArmResponseC = deferred();
    const racingListEnteredC = deferred();
    const releaseRacingListC = deferred();
    let armedIntentIdC: string | undefined;
    let listCallsC = 0;
    let adapterCreatesC = 0;
    let discordPostsC = 0;

    const teamHubC: ChannelsTeamHubClient = {
      listEnabledBindings: async () => {
        listCallsC += 1;
        if (listCallsC === 2) {
          // Capture the stale pre-pause snapshot (with old inFlightIntent!)
          // while reconcile #2 is in flight across setPaused(true)->setPaused(false).
          const staleSnap = [makeBindingFromDb(bindingIdC, dbC)];
          expect(
            parseOutboundEventProgress(
              staleSnap[0]!.adapter_state?.outbound_progress,
            )?.inFlightIntent?.intentId,
          ).toBe(armedIntentIdC);
          racingListEnteredC.resolve();
          await releaseRacingListC.promise;
          return staleSnap;
        }
        return [makeBindingFromDb(bindingIdC, dbC)];
      },
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(dbC, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !armedIntentIdC) {
          const res = applyStrictIntentCas(dbC, report);
          armedIntentIdC = incomingProg.inFlightIntent.intentId;
          armCommittedC.resolve();
          await releaseArmResponseC.promise;
          return res;
        }
        return applyStrictIntentCas(dbC, report);
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbC.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [event] : [],
      }),
    };

    const supervisorC = new ChannelSupervisor({
      teamHub: teamHubC,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) => {
        adapterCreatesC += 1;
        return makeDiscordAdapterForBinding(binding, async () => {
          discordPostsC += 1;
          return Response.json({ id: `dc_r9_p1_1c_${String(discordPostsC)}` });
        });
      },
    });

    expect(await supervisorC.reconcile()).toBe(1);
    await armCommittedC.promise;
    const racingReconcile = supervisorC.reconcile();
    await racingListEnteredC.promise;
    supervisorC.setPaused(true);
    releaseArmResponseC.resolve();
    supervisorC.setPaused(false);
    releaseRacingListC.resolve();
    expect(await racingReconcile).toBe(1);
    await vi.waitFor(() => {
      expect(adapterCreatesC).toBe(2);
      expect(dbC.roomSeq).toBe(1);
      expect(discordPostsC).toBe(1);
    });
    expect(listCallsC).toBeGreaterThanOrEqual(3);
    expect(dbC.runtimeErrorCode).toBeUndefined();
    expect(
      parseOutboundEventProgress(dbC.adapterState.outbound_progress)
        ?.ambiguousDelivery,
    ).toBeUndefined();
    await supervisorC.stop();
  });

  it("R9-P1-2: preserves zero-POST revoke 503 and post-2xx chunk checkpoint 503 in Supervisor cross-runner ledger across pause->resume rebuild and graceful stop(), retrying with original intentId CAS before outbound or ambiguous", async () => {
    // Part A: Zero-POST revoke hits 503 across initial revoke + retirement flush
    // + initial resume drain. Rebuilt runner #2 MUST inherit the Supervisor-level
    // record, refuse to mark ambiguous while 503 persists, retry with original
    // expected_outbound_intent_id CAS once TeamHub recovers, and deliver cleanly!
    const bindingIdA = "imc_r9_p1_2a";
    const dbA = createStrictCasDb();
    const singleEvent: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r9_p1_2a",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Zero-POST 503 survives pause-resume",
    };

    const armCommittedA = deferred();
    const releaseArmResponseA = deferred();
    let originalIntentIdA: string | undefined;
    let statusOutageA = true;
    const revokeCasAttemptsA: InternalIMChannelStatusReport[] = [];
    let adapterCreatesA = 0;
    let discordPostsA = 0;

    const teamHubA: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdA, dbA)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(dbA, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !originalIntentIdA) {
          const res = applyStrictIntentCas(dbA, report);
          originalIntentIdA = incomingProg.inFlightIntent.intentId;
          armCommittedA.resolve();
          await releaseArmResponseA.promise;
          return res;
        }
        if (
          originalIntentIdA &&
          report.expected_outbound_intent_id === originalIntentIdA
        ) {
          revokeCasAttemptsA.push(report);
          if (statusOutageA) {
            return { ok: false, reason: "uncertain", status: 503 };
          }
          return applyStrictIntentCas(dbA, report);
        }
        return applyStrictIntentCas(dbA, report);
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbA.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [singleEvent] : [],
      }),
    };

    const supA = new ChannelSupervisor({
      teamHub: teamHubA,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) => {
        adapterCreatesA += 1;
        return makeDiscordAdapterForBinding(binding, async () => {
          discordPostsA += 1;
          return Response.json({ id: `dc_r9_p1_2a_${String(discordPostsA)}` });
        });
      },
    });

    expect(await supA.reconcile()).toBe(1);
    await armCommittedA.promise;
    // Pause runner #1 while statusOutageA=true -> immediate revoke hits 503 AND
    // bounded retirement flush hits 503!
    supA.setPaused(true);
    releaseArmResponseA.resolve();
    await vi.waitFor(() => {
      // 1 immediate + 3 bounded retirement flush attempts = 4 attempts all with original intentId!
      expect(revokeCasAttemptsA.length).toBeGreaterThanOrEqual(4);
    });
    expect(discordPostsA).toBe(0);
    // DB STILL holds originalIntentIdA because TeamHub returned 503!
    expect(
      parseOutboundEventProgress(dbA.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(originalIntentIdA);

    // Resume while TeamHub GET /bindings succeeds (returning stale inFlightIntent)
    // and PUT /status STILL returns 503 -> runner #2 MUST NOT promote to ambiguous!
    supA.setPaused(false);
    await vi.waitFor(() => {
      expect(adapterCreatesA).toBe(2);
      expect(revokeCasAttemptsA.length).toBeGreaterThanOrEqual(5);
    });
    expect(discordPostsA).toBe(0);
    expect(dbA.runtimeErrorCode).toBeUndefined();
    expect(
      parseOutboundEventProgress(dbA.adapterState.outbound_progress)
        ?.ambiguousDelivery,
    ).toBeUndefined();

    // TeamHub recovers -> runner #2 retries with original intentId CAS -> clears DB -> delivers!
    statusOutageA = false;
    supA.wakeRoom(dbA.roomId);
    await vi.waitFor(() => {
      expect(dbA.roomSeq).toBe(1);
      expect(discordPostsA).toBe(1);
    });
    for (const attempt of revokeCasAttemptsA) {
      expect(attempt.expected_outbound_intent_id).toBe(originalIntentIdA);
      expect(attempt.expected_outbound_room_id).toBe("room_R1");
      expect(attempt.expected_outbound_room_epoch).toBe(1);
    }
    expect(dbA.runtimeErrorCode).toBeUndefined();
    await supA.stop();

    // Part B: Chunk 0 succeeds 200 OK, clean checkpoint hits 503, pause->resume
    // rebuilds runner #2 while 503 persists -> runner #2 inherits confirmed
    // sentChunks=1 + original chunk-0 intentId from Supervisor ledger, flushes
    // it once TeamHub recovers, skips chunk 0 (0 duplicate!), and sends ONLY chunk 1!
    const bindingIdB = "imc_r9_p1_2b";
    const dbB = createStrictCasDb();
    const twoChunkEvent: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r9_p1_2b",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: `${"a".repeat(1900)}\n\n${"b".repeat(1900)}`,
    };

    const chunk0Checkpoint503 = deferred();
    let chunk0IntentId: string | undefined;
    let checkpointOutageB = true;
    const chunk0CheckpointAttempts: InternalIMChannelStatusReport[] = [];
    const sentContentsB: string[] = [];
    let adapterCreatesB = 0;

    const teamHubB: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdB, dbB)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(dbB, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !chunk0IntentId) {
          chunk0IntentId = incomingProg.inFlightIntent.intentId;
          return applyStrictIntentCas(dbB, report);
        }
        if (
          incomingProg &&
          incomingProg.sentChunks === 1 &&
          !incomingProg.inFlightIntent
        ) {
          chunk0CheckpointAttempts.push(report);
          if (checkpointOutageB) {
            chunk0Checkpoint503.resolve();
            return { ok: false, reason: "uncertain", status: 503 };
          }
          return applyStrictIntentCas(dbB, report);
        }
        return applyStrictIntentCas(dbB, report);
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbB.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [twoChunkEvent] : [],
      }),
    };

    const supB = new ChannelSupervisor({
      teamHub: teamHubB,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) => {
        adapterCreatesB += 1;
        return makeDiscordAdapterForBinding(binding, async (content) => {
          sentContentsB.push(content);
          return Response.json({
            id: `dc_r9_p1_2b_${String(sentContentsB.length)}`,
          });
        });
      },
    });

    expect(await supB.reconcile()).toBe(1);
    await chunk0Checkpoint503.promise;
    expect(sentContentsB).toHaveLength(1);
    expect(chunk0IntentId).toBeTruthy();

    // Pause -> retirement flush hits 503 -> resume rebuilds runner #2 while DB
    // STILL has chunk 0's old inFlightIntent (sentChunks=0)!
    supB.setPaused(true);
    await vi.waitFor(() => {
      expect(chunk0CheckpointAttempts.length).toBeGreaterThanOrEqual(4);
    });
    expect(
      parseOutboundEventProgress(dbB.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(chunk0IntentId);

    supB.setPaused(false);
    await vi.waitFor(() => {
      expect(adapterCreatesB).toBe(2);
      expect(chunk0CheckpointAttempts.length).toBeGreaterThanOrEqual(5);
    });
    // Runner #2 MUST NOT mark ambiguous and MUST NOT resend chunk 0!
    expect(sentContentsB).toHaveLength(1);
    expect(dbB.runtimeErrorCode).toBeUndefined();

    // TeamHub recovers -> runner #2 commits sentChunks=1 with chunk0IntentId CAS
    // and delivers ONLY chunk 1!
    checkpointOutageB = false;
    supB.wakeRoom(dbB.roomId);
    await vi.waitFor(() => {
      expect(dbB.roomSeq).toBe(1);
      expect(sentContentsB).toHaveLength(2);
    });
    expect(sentContentsB[0]).toContain("a".repeat(100));
    expect(sentContentsB[1]).toContain("b".repeat(100));
    for (const attempt of chunk0CheckpointAttempts) {
      expect(attempt.expected_outbound_intent_id).toBe(chunk0IntentId);
      expect(attempt.expected_outbound_room_id).toBe("room_R1");
      expect(attempt.expected_outbound_room_epoch).toBe(1);
    }
    await supB.stop();

    // Part C: Graceful shutdown `stop()` flushes pending chunk-0 2xx checkpoint
    // under bounded retry budget (attempt 1 = 503, attempt 2 = 200 OK) so a
    // brand-new cold-started Supervisor process delivers ONLY chunk 1 with zero
    // duplicates and zero false ambiguous halt!
    const bindingIdC = "imc_r9_p1_2c";
    const dbC = createStrictCasDb();
    const first503C = deferred();
    let chunk0IntentIdC: string | undefined;
    let remaining503sC = 2; // 1 live + 1 during stop() flush; 2nd stop() flush retry succeeds!
    const sentContentsC: string[] = [];

    const makeTeamHubC = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdC, dbC)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(dbC, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !chunk0IntentIdC) {
          chunk0IntentIdC = incomingProg.inFlightIntent.intentId;
          return applyStrictIntentCas(dbC, report);
        }
        if (
          incomingProg &&
          incomingProg.sentChunks === 1 &&
          !incomingProg.inFlightIntent &&
          remaining503sC > 0
        ) {
          remaining503sC -= 1;
          first503C.resolve();
          return { ok: false, reason: "uncertain", status: 503 };
        }
        return applyStrictIntentCas(dbC, report);
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbC.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [twoChunkEvent] : [],
      }),
    });

    const supC1 = new ChannelSupervisor({
      teamHub: makeTeamHubC(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async (content) => {
          sentContentsC.push(content);
          return Response.json({
            id: `dc_r9_p1_2c_${String(sentContentsC.length)}`,
          });
        }),
    });
    expect(await supC1.reconcile()).toBe(1);
    await first503C.promise;
    expect(sentContentsC).toHaveLength(1);
    // Graceful stop() flushes pending sentChunks=1 checkpoint with original intentId!
    await supC1.stop();
    const dbProgAfterStop = parseOutboundEventProgress(
      dbC.adapterState.outbound_progress,
    );
    expect(dbProgAfterStop?.inFlightIntent).toBeUndefined();
    expect(dbProgAfterStop?.sentChunks).toBe(1);

    // Cold-start brand-new Supervisor instance from DB -> delivers ONLY chunk 1!
    const supC2 = new ChannelSupervisor({
      teamHub: makeTeamHubC(),
      logger: silentLogger(),
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async (content) => {
          sentContentsC.push(content);
          return Response.json({
            id: `dc_r9_p1_2c_${String(sentContentsC.length)}`,
          });
        }),
    });
    expect(await supC2.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(dbC.roomSeq).toBe(1);
      expect(sentContentsC).toHaveLength(2);
    });
    expect(sentContentsC[1]).toContain("b".repeat(100));
    expect(dbC.runtimeErrorCode).toBeUndefined();
    await supC2.stop();

    // Part C2: Graceful shutdown `stop()` ALSO flushes a pending zero-POST
    // revocation that hit 503, so a cold-started new Supervisor delivers the
    // message cleanly without false ambiguous halt!
    const bindingIdC2 = "imc_r9_p1_2c2";
    const dbC2 = createStrictCasDb();
    const armCommittedC2 = deferred();
    const releaseArmC2 = deferred();
    let tok1C2: string | undefined;
    let remainingRevoke503sC2 = 2; // 1 immediate + 1 during stop() flush; 2nd flush retry succeeds!
    let postsC2 = 0;

    const makeTeamHubC2 = (): ChannelsTeamHubClient => ({
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdC2, dbC2)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) =>
        applyStrictIntentCas(dbC2, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tok1C2) {
          const res = applyStrictIntentCas(dbC2, report);
          tok1C2 = incomingProg.inFlightIntent.intentId;
          armCommittedC2.resolve();
          await releaseArmC2.promise;
          return res;
        }
        if (
          tok1C2 &&
          report.expected_outbound_intent_id === tok1C2 &&
          remainingRevoke503sC2 > 0
        ) {
          remainingRevoke503sC2 -= 1;
          return { ok: false, reason: "uncertain", status: 503 };
        }
        return applyStrictIntentCas(dbC2, report);
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbC2.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [singleEvent] : [],
      }),
    });

    const supC2a = new ChannelSupervisor({
      teamHub: makeTeamHubC2(),
      logger: silentLogger(),
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () => {
          postsC2 += 1;
          return Response.json({ id: `dc_r9_p1_2c2_${String(postsC2)}` });
        }),
    });
    expect(await supC2a.reconcile()).toBe(1);
    await armCommittedC2.promise;
    const stopPromiseC2 = supC2a.stop();
    releaseArmC2.resolve();
    await stopPromiseC2;
    expect(postsC2).toBe(0);
    expect(
      parseOutboundEventProgress(dbC2.adapterState.outbound_progress)
        ?.inFlightIntent,
    ).toBeUndefined();

    // Cold-start brand-new Supervisor -> delivers cleanly (1 POST, seq=1)!
    const supC2b = new ChannelSupervisor({
      teamHub: makeTeamHubC2(),
      logger: silentLogger(),
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () => {
          postsC2 += 1;
          return Response.json({ id: `dc_r9_p1_2c2_${String(postsC2)}` });
        }),
    });
    expect(await supC2b.reconcile()).toBe(1);
    await vi.waitFor(() => {
      expect(dbC2.roomSeq).toBe(1);
      expect(postsC2).toBe(1);
    });
    expect(dbC2.runtimeErrorCode).toBeUndefined();
    await supC2b.stop();

    // Part D: Cross-runner ledger retry receiving 409 Conflict (because DB was
    // superseded by newer intent tok_2) MUST stop writing immediately, read back
    // authoritative DB state, and keep tok_2 completely intact!
    const bindingIdD = "imc_r9_p1_2d";
    const dbD = createStrictCasDb();
    const armCommittedD = deferred();
    const releaseArmD = deferred();
    let tok1D: string | undefined;
    let outageD = true;
    const post409OutboundWritesD: InternalIMChannelStatusReport[] = [];
    let saw409D = false;
    let readBackAfter409D = 0;
    const newerIntentD = "intent_newer_tok_2_d";

    const teamHubD: ChannelsTeamHubClient = {
      listEnabledBindings: async () => {
        if (saw409D) readBackAfter409D += 1;
        return [makeBindingFromDb(bindingIdD, dbD)];
      },
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(dbD, report).ok,
      reportStatusDetailed: async (_id, report) => {
        if (
          saw409D &&
          (report.expected_outbound_intent_id !== undefined ||
            report.adapter_state_patch?.outbound_progress !== undefined ||
            report.runtime_error_code !== undefined)
        ) {
          post409OutboundWritesD.push(report);
        }
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tok1D) {
          const res = applyStrictIntentCas(dbD, report);
          tok1D = incomingProg.inFlightIntent.intentId;
          armCommittedD.resolve();
          await releaseArmD.promise;
          return res;
        }
        if (tok1D && report.expected_outbound_intent_id === tok1D) {
          if (outageD) {
            return { ok: false, reason: "uncertain", status: 503 };
          }
          const res = applyStrictIntentCas(dbD, report);
          if (!res.ok && res.reason === "conflict") {
            saw409D = true;
          }
          return res;
        }
        return applyStrictIntentCas(dbD, report);
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbD.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [singleEvent] : [],
      }),
    };

    const supD = new ChannelSupervisor({
      teamHub: teamHubD,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () =>
          Response.json({ id: "dc_unused_d" }),
        ),
    });
    expect(await supD.reconcile()).toBe(1);
    await armCommittedD.promise;
    supD.setPaused(true);
    releaseArmD.resolve();
    await vi.waitFor(() => {
      expect(supD.activeCount()).toBe(0);
    });
    // Wait for retirement flush to finish its 503 retries while paused.
    await new Promise((r) => setTimeout(r, 60));

    // Replace DB intent with newerIntentD BEFORE resume!
    replaceDbIntentId(dbD, newerIntentD);
    outageD = false;

    supD.setPaused(false);
    await vi.waitFor(() => {
      expect(saw409D).toBe(true);
      expect(readBackAfter409D).toBeGreaterThanOrEqual(1);
    });
    expect(post409OutboundWritesD).toEqual([]);
    expect(
      parseOutboundEventProgress(dbD.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(newerIntentD);
    await supD.stop();

    // Part E: Cross-runner ledger retry receiving 409 Conflict when DB ALREADY
    // cleared tok_1 (e.g. an earlier uncertain attempt committed clean progress)
    // MUST stop writing tok_1, read back authoritative clean DB state, and
    // proceed to deliver the message cleanly!
    const bindingIdE = "imc_r9_p1_2e";
    const dbE = createStrictCasDb();
    const armCommittedE = deferred();
    const releaseArmE = deferred();
    let tok1E: string | undefined;
    let outageE = true;
    let saw409E = false;
    let postsE = 0;

    const teamHubE: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [makeBindingFromDb(bindingIdE, dbE)],
      verifyBindingActive: async () => "active",
      reportStatus: async (_id, report) => applyStrictIntentCas(dbE, report).ok,
      reportStatusDetailed: async (_id, report) => {
        const incomingProg = parseOutboundEventProgress(
          report.adapter_state_patch?.outbound_progress,
        );
        if (incomingProg?.inFlightIntent && !tok1E) {
          const res = applyStrictIntentCas(dbE, report);
          tok1E = incomingProg.inFlightIntent.intentId;
          armCommittedE.resolve();
          await releaseArmE.promise;
          return res;
        }
        if (tok1E && report.expected_outbound_intent_id === tok1E) {
          if (outageE) {
            return { ok: false, reason: "uncertain", status: 503 };
          }
          const res = applyStrictIntentCas(dbE, report);
          if (!res.ok && res.reason === "conflict") {
            saw409E = true;
          }
          return res;
        }
        return applyStrictIntentCas(dbE, report);
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message" },
      }),
      listOutbound: async (_id, afterSeq) => ({
        room_id: dbE.roomId,
        another_me_actor_id: "bot_1",
        human_actor_id: "human_1",
        latest_room_seq: 1,
        has_more: false,
        items: afterSeq < 1 ? [singleEvent] : [],
      }),
    };

    const supE = new ChannelSupervisor({
      teamHub: teamHubE,
      logger: silentLogger(),
      reconcileRetryBaseMs: 5,
      intentFlushRetryBaseMs: 5,
      createAdapter: (binding) =>
        makeDiscordAdapterForBinding(binding, async () => {
          postsE += 1;
          return Response.json({ id: `dc_r9_p1_2e_${String(postsE)}` });
        }),
    });
    expect(await supE.reconcile()).toBe(1);
    await armCommittedE.promise;
    supE.setPaused(true);
    releaseArmE.resolve();
    await new Promise((r) => setTimeout(r, 60));

    // Simulate that an earlier uncertain write ALREADY cleared tok1E in DB!
    dbE.adapterState = { dm_channel_id: DM_CHANNEL_ID };
    outageE = false;

    supE.setPaused(false);
    await vi.waitFor(() => {
      expect(saw409E).toBe(true);
      expect(dbE.roomSeq).toBe(1);
      expect(postsE).toBe(1);
    });
    expect(dbE.runtimeErrorCode).toBeUndefined();
    await supE.stop();
  });

  it("R9-P1-3: short 429 disarm 409 conflict never re-throws 429 or overwrites newer intent, and failure/checkpoint retries strictly preserve original expected_outbound_intent_id CAS and stop writing on 409", async () => {
    const event: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r9_p1_3",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: "Short 429 disarm 409 test",
    };

    // Part A: Short 429 disarm receives 409 because DB now holds newer tok_2.
    // MUST NOT re-throw 429 into reportFailureAndPause, MUST NOT stamp local or
    // DB rate-limit cooldown, MUST issue ZERO writes after 409, MUST read back
    // authoritative DB state, and MUST preserve tok_2!
    const bindingIdA = "imc_r9_p1_3a";
    const dbA = createStrictCasDb();
    const newerTokA = "intent_newer_tok_2_short_429";
    let tok1A: string | undefined;
    let sawDisarm409A = false;
    let writesAfter409A = 0;
    let readBacksAfter409A = 0;

    const adapterA = new DiscordBotAdapter({
      bindingId: bindingIdA,
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: dbA.adapterState,
      logger: silentLogger(),
      sleepImpl: async () => undefined,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ message: "rate limited", retry_after: 1 }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
    });
    const runnerA: OutboundRunnerState = {
      bindingId: bindingIdA,
      adapter: adapterA,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };
    const ctxA: OutboundDeliveryContext = {
      teamHub: {
        listEnabledBindings: async () => {
          if (sawDisarm409A) readBacksAfter409A += 1;
          return [makeBindingFromDb(bindingIdA, dbA)];
        },
        verifyBindingActive: async () => "active",
        reportStatus: async (_id, report) => {
          if (sawDisarm409A) writesAfter409A += 1;
          return applyStrictIntentCas(dbA, report).ok;
        },
        reportStatusDetailed: async (_id, report) => {
          if (sawDisarm409A) {
            writesAfter409A += 1;
            return applyStrictIntentCas(dbA, report);
          }
          const incomingProg = parseOutboundEventProgress(
            report.adapter_state_patch?.outbound_progress,
          );
          if (incomingProg?.inFlightIntent && !tok1A) {
            const res = applyStrictIntentCas(dbA, report);
            tok1A = incomingProg.inFlightIntent.intentId;
            return res;
          }
          // Before short-429 disarm applies, replace DB with newerTokA!
          if (tok1A && report.expected_outbound_intent_id === tok1A) {
            replaceDbIntentId(dbA, newerTokA);
            const res = applyStrictIntentCas(dbA, report);
            expect(res).toMatchObject({
              ok: false,
              reason: "conflict",
              status: 409,
            });
            sawDisarm409A = true;
            return res;
          }
          return applyStrictIntentCas(dbA, report);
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

    expect(await deliverChannelEvent(runnerA, event, ctxA, "room_R1")).toBe(
      false,
    );
    expect(tok1A).toBeTruthy();
    expect(sawDisarm409A).toBe(true);
    expect(writesAfter409A).toBe(0);
    expect(readBacksAfter409A).toBe(1);
    expect(adapterA.canSend()).toEqual({ ok: true });
    expect(dbA.runtimeStatus).toBe("connected");
    expect(dbA.runtimeErrorCode).toBeUndefined();
    expect(dbA.cooldownUntil).toBeUndefined();
    expect(
      parseOutboundEventProgress(dbA.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(newerTokA);
    expect(runnerA.outboundProgress?.inFlightIntent).toBeUndefined();
    expect(runnerA.foreignIntentWatch?.intentId).toBe(newerTokA);
    expect(runnerA.outboundProgress?.checkpointPersistPending).toBeUndefined();

    // Part B: Long 429 (30s > inline cap) hits 503 on failure persistence ->
    // pending retry MUST carry original expected_outbound_intent_id CAS, and
    // when DB advances to newerTokB before retry, retry gets 409, stops writing
    // immediately, reads back authoritative DB state, and leaves newerTokB intact!
    const bindingIdB = "imc_r9_p1_3b";
    const dbB = createStrictCasDb();
    const newerTokB = "intent_newer_tok_2_long_429";
    let tok1B: string | undefined;
    let firstFailure503Injected = false;
    let sawRetry409B = false;
    let writesAfter409B = 0;
    let readBacksAfter409B = 0;
    const failureWriteReportsB: InternalIMChannelStatusReport[] = [];

    const adapterB = new DiscordBotAdapter({
      bindingId: bindingIdB,
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: dbB.adapterState,
      logger: silentLogger(),
      sleepImpl: async () => undefined,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ message: "rate limited", retry_after: 30 }),
          { status: 429, headers: { "content-type": "application/json" } },
        ),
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
          if (sawRetry409B) readBacksAfter409B += 1;
          return [makeBindingFromDb(bindingIdB, dbB)];
        },
        verifyBindingActive: async () => "active",
        reportStatus: async (_id, report) => {
          if (sawRetry409B) writesAfter409B += 1;
          return applyStrictIntentCas(dbB, report).ok;
        },
        reportStatusDetailed: async (_id, report) => {
          if (sawRetry409B) {
            writesAfter409B += 1;
            return applyStrictIntentCas(dbB, report);
          }
          const incomingProg = parseOutboundEventProgress(
            report.adapter_state_patch?.outbound_progress,
          );
          if (incomingProg?.inFlightIntent && !tok1B) {
            tok1B = incomingProg.inFlightIntent.intentId;
            return applyStrictIntentCas(dbB, report);
          }
          failureWriteReportsB.push(report);
          if (!firstFailure503Injected) {
            firstFailure503Injected = true;
            return { ok: false, reason: "uncertain", status: 503 };
          }
          const res = applyStrictIntentCas(dbB, report);
          if (!res.ok && res.reason === "conflict") {
            sawRetry409B = true;
          }
          return res;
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

    // Attempt 1: Long 429 -> reportFailureAndPause sends expected_outbound_intent_id=tok1B -> 503!
    expect(await deliverChannelEvent(runnerB, event, ctxB, "room_R1")).toBe(
      false,
    );
    expect(tok1B).toBeTruthy();
    expect(failureWriteReportsB).toHaveLength(1);
    expect(failureWriteReportsB[0]?.expected_outbound_intent_id).toBe(tok1B);
    expect(runnerB.outboundProgress?.checkpointPersistPending).toBe(true);
    expect(runnerB.outboundProgress?.pendingCheckpointIntentId).toBe(tok1B);

    // Replace DB intent with newerTokB before pending checkpoint retry!
    replaceDbIntentId(dbB, newerTokB);

    // Attempt 2: pending checkpoint retry MUST STILL send expected_outbound_intent_id=tok1B,
    // receive 409, stop writing immediately, read back DB, and leave newerTokB untouched!
    expect(await deliverChannelEvent(runnerB, event, ctxB, "room_R1")).toBe(
      false,
    );
    expect(failureWriteReportsB).toHaveLength(2);
    expect(failureWriteReportsB[1]?.expected_outbound_intent_id).toBe(tok1B);
    expect(sawRetry409B).toBe(true);
    expect(writesAfter409B).toBe(0);
    expect(readBacksAfter409B).toBe(1);
    expect(
      parseOutboundEventProgress(dbB.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(newerTokB);
    expect(runnerB.outboundProgress?.inFlightIntent).toBeUndefined();
    expect(runnerB.foreignIntentWatch?.intentId).toBe(newerTokB);
    expect(runnerB.outboundProgress?.checkpointPersistPending).toBeUndefined();

    // Part C: Post-2xx chunk-0 clean checkpoint 503 retry ALSO preserves
    // original expected_outbound_intent_id CAS and stops on 409 without
    // overwriting newerTokC!
    const bindingIdC = "imc_r9_p1_3c";
    const dbC = createStrictCasDb();
    const newerTokC = "intent_newer_tok_2_post2xx";
    const twoChunkEvent: InternalIMChannelOutboundEvent = {
      room_seq: 1,
      event_type: "message_created",
      message_id: "msg_r9_p1_3c",
      author_actor_id: "bot_1",
      author_kind: "agent",
      message_kind: "conversation",
      raw_message: `${"x".repeat(1900)}\n\n${"y".repeat(1900)}`,
    };
    let tok1C: string | undefined;
    let firstCp503C = false;
    let sawCp409C = false;
    let writesAfter409C = 0;
    let readBacksAfter409C = 0;
    const cpReportsC: InternalIMChannelStatusReport[] = [];

    const adapterC = new DiscordBotAdapter({
      bindingId: bindingIdC,
      botToken: VALID_DISCORD_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: dbC.adapterState,
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ id: "dc_r9_p1_3c_chunk0" }),
    });
    const runnerC: OutboundRunnerState = {
      bindingId: bindingIdC,
      adapter: adapterC,
      roomId: "room_R1",
      persistedOutboundRoomId: "room_R1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 0,
      pendingCard: undefined,
    };
    const ctxC: OutboundDeliveryContext = {
      teamHub: {
        listEnabledBindings: async () => {
          if (sawCp409C) readBacksAfter409C += 1;
          return [makeBindingFromDb(bindingIdC, dbC)];
        },
        verifyBindingActive: async () => "active",
        reportStatus: async (_id, report) => {
          if (sawCp409C) writesAfter409C += 1;
          return applyStrictIntentCas(dbC, report).ok;
        },
        reportStatusDetailed: async (_id, report) => {
          if (sawCp409C) {
            writesAfter409C += 1;
            return applyStrictIntentCas(dbC, report);
          }
          const incomingProg = parseOutboundEventProgress(
            report.adapter_state_patch?.outbound_progress,
          );
          if (incomingProg?.inFlightIntent && !tok1C) {
            tok1C = incomingProg.inFlightIntent.intentId;
            return applyStrictIntentCas(dbC, report);
          }
          cpReportsC.push(report);
          if (!firstCp503C) {
            firstCp503C = true;
            return { ok: false, reason: "uncertain", status: 503 };
          }
          const res = applyStrictIntentCas(dbC, report);
          if (!res.ok && res.reason === "conflict") {
            sawCp409C = true;
          }
          return res;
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
      await deliverChannelEvent(runnerC, twoChunkEvent, ctxC, "room_R1"),
    ).toBe(false);
    expect(tok1C).toBeTruthy();
    expect(cpReportsC).toHaveLength(1);
    expect(cpReportsC[0]?.expected_outbound_intent_id).toBe(tok1C);
    expect(runnerC.outboundProgress?.checkpointPersistPending).toBe(true);
    expect(runnerC.outboundProgress?.pendingCheckpointIntentId).toBe(tok1C);

    replaceDbIntentId(dbC, newerTokC);

    expect(
      await deliverChannelEvent(runnerC, twoChunkEvent, ctxC, "room_R1"),
    ).toBe(false);
    expect(cpReportsC).toHaveLength(2);
    expect(cpReportsC[1]?.expected_outbound_intent_id).toBe(tok1C);
    expect(sawCp409C).toBe(true);
    expect(writesAfter409C).toBe(0);
    expect(readBacksAfter409C).toBe(1);
    expect(
      parseOutboundEventProgress(dbC.adapterState.outbound_progress)
        ?.inFlightIntent?.intentId,
    ).toBe(newerTokC);
    expect(runnerC.outboundProgress?.inFlightIntent).toBeUndefined();
    expect(runnerC.foreignIntentWatch?.intentId).toBe(newerTokC);
    expect(runnerC.outboundProgress?.checkpointPersistPending).toBeUndefined();
  });
});
