import type {
  PendingApprovalCardState,
  PendingCardState,
  PendingQuestionCardState,
} from "@linger/service-kit/channel-bridge";
import { createJsonLogger } from "@linger/service-kit/node";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  resetNodeAirgapForTest,
  syncNodeAirgapState,
} from "../../src/airgap-runtime.js";
import type { AdapterStatusWriteOutcome } from "../../src/channels/adapter.js";
import { handleInboundChannelMessage } from "../../src/channels/inbound-delivery.js";
import type { OutboundRunnerState } from "../../src/channels/outbound-delivery-helpers.js";
import { runConditionalAdapterStatusClear } from "../../src/channels/outbound-delivery-wal.js";
import {
  parsePendingQuestionDeliveryProgress,
  type BoundInboundIntent,
  type PendingQuestionDeliveryProgress,
} from "../../src/channels/pending-card-codec.js";
import { handlePendingCardReply } from "../../src/channels/pending-card-reply.js";
import {
  reconcilePendingQuestionDeliveryCommit,
  resumePendingQuestionDelivery,
  type PendingCardReplyContext,
  type PendingCardReplyRunner,
} from "../../src/channels/pending-question-wal.js";
import {
  DISCORD_MAX_TEXT_CHARS,
  DiscordBotAdapter,
  splitDiscordText,
  type DiscordWebSocketLike,
} from "../../src/channels/providers/discord/index.js";
import {
  buildAdapterStatusReport,
  hasResumableDispatchingQuestionWal,
  hydrateInitialRunnerRoomState,
} from "../../src/channels/supervisor-room-state.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelStatusReport,
  StatusReportOutcome,
} from "../../src/channels/teamhub-client.js";

const VALID_TOKEN = [
  Buffer.from("123456789012345678", "utf8").toString("base64url"),
  "TestTs",
  "SyntheticDiscordTokenFixtureR5",
].join(".");
const BOT_ID = "123456789012345678";
const OWNER_ID = "222333444555666777";
const DM_CHANNEL_ID = "888777666555444333";

function silentLogger() {
  return createJsonLogger({
    service: "discord-round5-test",
    write: () => {},
  });
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

class ControlledSocket implements DiscordWebSocketLike {
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { readonly data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose:
    | ((event: { readonly code?: number; readonly reason?: string }) => void)
    | null = null;
  readonly sent: Array<Record<string, unknown>> = [];

  send(data: string): void {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }

  emit(payload: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  bootReady(sessionId = "sess_r5"): void {
    this.onopen?.();
    this.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
    this.emit({
      op: 0,
      s: 1,
      t: "READY",
      d: {
        session_id: sessionId,
        resume_gateway_url: "wss://gateway.discord.gg",
        user: { id: BOT_ID },
      },
    });
  }

  bootResumed(): void {
    this.onopen?.();
    this.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
    this.emit({
      op: 0,
      s: 2,
      t: "RESUMED",
      d: {},
    });
  }
}

function makeTwoStepQuestionCard(
  decisionId: string,
  q2Prompt = "Pick region",
): PendingQuestionCardState {
  return {
    kind: "question",
    decisionId,
    messageId: `msg_${decisionId}`,
    version: 1,
    title: "Deploy Options",
    currentIndex: 0,
    answers: {},
    questions: [
      {
        id: "q1",
        prompt: "Pick environment",
        input: "radio",
        options: [
          { id: "staging", label: "Staging" },
          { id: "prod", label: "Production" },
        ],
      },
      {
        id: "q2",
        prompt: q2Prompt,
        input: "radio",
        options: [
          { id: "us", label: "US" },
          { id: "eu", label: "EU" },
        ],
      },
    ],
  };
}

function assertStrictDiscordMarkdownChunks(chunks: readonly string[]): void {
  expect(chunks.length).toBeGreaterThanOrEqual(1);
  for (const chunk of chunks) {
    expect(chunk.length).toBeGreaterThan(0);
    expect(chunk.length).toBeLessThanOrEqual(DISCORD_MAX_TEXT_CHARS);
    const lines = chunk.split("\n");
    let openChar: "`" | "~" | undefined;
    let openLen = 0;
    let bodyHasNonWs = false;
    for (const line of lines) {
      if (openChar !== undefined) {
        const closeRe =
          openChar === "~"
            ? /^[ \t]{0,3}(~{3,})[ \t]*$/
            : /^[ \t]{0,3}(`{3,})[ \t]*$/;
        const close = closeRe.exec(line)?.[1];
        if (close && close.length >= openLen) {
          expect(bodyHasNonWs).toBe(true);
          openChar = undefined;
          openLen = 0;
          bodyHasNonWs = false;
        } else if (line.trim().length > 0) {
          bodyHasNonWs = true;
        }
      } else {
        const open = /^[ \t]{0,3}(?:(`{3,})([^`\n]*)|(~{3,})([^\n]*))$/.exec(
          line,
        );
        const marker = open?.[1] ?? open?.[3];
        if (marker) {
          openChar = marker.startsWith("~") ? "~" : "`";
          openLen = marker.length;
          bodyHasNonWs = false;
        }
      }
    }
    expect(openChar).toBeUndefined();
  }
}

describe("PR #1603 Codex Round 5 — Complete 6-item invariant closure (3 P1 + 3 P2)", () => {
  afterEach(() => {
    vi.useRealTimers();
    resetNodeAirgapForTest();
  });

  it("R5-P1-1: defers final-card inFlightChunk CAS until AFTER final authorization GET passes, so failure or cold restart during GET keeps clean resumable checkpoint", async () => {
    const longQ2 = `Header\n${"a".repeat(1900)}\n${"b".repeat(600)}`;
    const card = makeTwoStepQuestionCard("dec_r5_p1_1", longQ2);
    const dbAdapterState: Record<string, unknown> = {
      dm_channel_id: DM_CHANNEL_ID,
    };
    let dbPendingCard: Record<string, unknown> | undefined = structuredClone(
      card,
    ) as unknown as Record<string, unknown>;

    const trace: string[] = [];
    let verifyCalls = 0;
    let postedDiscordMessages = 0;
    let failOnFinalCardAuthGet = true;
    let walAtFinalCardAuthGet: Record<string, unknown> | undefined;

    const makeAdapter = () =>
      new DiscordBotAdapter({
        bindingId: "imc_r5_p1_1",
        botToken: VALID_TOKEN,
        botId: BOT_ID,
        remoteUserId: OWNER_ID,
        initialState: { dm_channel_id: DM_CHANNEL_ID },
        logger: silentLogger(),
        fetchImpl: async (input) => {
          const url = requestUrl(input);
          if (url.includes(`/channels/${DM_CHANNEL_ID}/messages`)) {
            postedDiscordMessages += 1;
            trace.push(`POST_DISCORD_${String(postedDiscordMessages)}`);
            return Response.json({
              id: `90000000000000000${String(postedDiscordMessages)}`,
              channel_id: DM_CHANNEL_ID,
              timestamp: "2026-12-16T08:00:00.000Z",
            });
          }
          return Response.json({});
        },
      });

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => [],
      checkDecisionOpen: async () => "open",
      verifyBindingActive: async () => {
        verifyCalls += 1;
        const currentWal = parsePendingQuestionDeliveryProgress(
          dbAdapterState.pending_question_delivery,
        );
        trace.push(
          `GET_ACTIVE_sent=${String(currentWal?.sentChunks ?? "none")}_inflight=${String(currentWal?.inFlightChunk ?? "none")}`,
        );
        // After chunk 0 succeeds and persists clean checkpoint (sentChunks=1),
        // simulate preflight GET failing / cold crash BEFORE final card POST!
        if (failOnFinalCardAuthGet && currentWal?.sentChunks === 1) {
          walAtFinalCardAuthGet = structuredClone(
            dbAdapterState.pending_question_delivery as Record<string, unknown>,
          );
          failOnFinalCardAuthGet = false;
          return "error";
        }
        return "active";
      },
      reportStatus: async (id, report) =>
        (await teamHub.reportStatusDetailed!(id, report)).ok,
      reportStatusDetailed: async (
        _id,
        report,
      ): Promise<StatusReportOutcome> => {
        const rawWal = report.adapter_state_patch?.pending_question_delivery;
        if (rawWal && typeof rawWal === "object") {
          const parsed = parsePendingQuestionDeliveryProgress(rawWal);
          if (parsed) {
            trace.push(
              `PUT_WAL_phase=${parsed.phase}_sent=${String(parsed.sentChunks)}_inflight=${String(parsed.inFlightChunk ?? "none")}_resume=${String(parsed.resumePending ?? false)}`,
            );
          }
        }
        if (report.adapter_state_patch) {
          for (const [k, v] of Object.entries(report.adapter_state_patch)) {
            if (v === null) delete dbAdapterState[k];
            else dbAdapterState[k] = structuredClone(v);
          }
        }
        if (report.pending_card) {
          dbPendingCard = structuredClone(report.pending_card);
        }
        return { ok: true };
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message", room_id: "room_r5_p1_1" },
      }),
      listOutbound: async () => undefined,
    };

    const runner1: PendingCardReplyRunner = {
      bindingId: "imc_r5_p1_1",
      adapter: makeAdapter(),
      roomId: "room_r5_p1_1",
      persistedOutboundRoomId: "room_r5_p1_1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: card,
      pendingQuestionDelivery: undefined,
      ownerExternalId: OWNER_ID,
    };
    const ctx: PendingCardReplyContext = {
      teamHub,
      logger: silentLogger(),
      enforceOwnerMatch: true,
      rememberHandledCard: () => {},
      sendNotice: async () => {},
      setTypingBestEffort: () => {},
      onBindingRevoked: () => {},
    };

    // Process 1 sends chunk 0, saves clean checkpoint (sentChunks=1, inFlightChunk=undefined, resumePending=true),
    // then hits transient /active GET failure before final card POST.
    await expect(
      handlePendingCardReply(
        runner1,
        ctx,
        "ix:r5:p1_1",
        OWNER_ID,
        "1",
        undefined,
        true,
      ),
    ).rejects.toThrow(/no longer authorized/i);

    expect(verifyCalls).toBeGreaterThanOrEqual(2);
    expect(postedDiscordMessages).toBe(1);
    // CRITICAL: At the exact instant final-card GET /active ran, WAL was STILL
    // clean (`inFlightChunk === undefined`, `resumePending === true`)!
    expect(walAtFinalCardAuthGet).toMatchObject({
      phase: "dispatching_question",
      sentChunks: 1,
      resumePending: true,
      cardSent: false,
    });
    expect(walAtFinalCardAuthGet?.inFlightChunk).toBeUndefined();
    expect(
      (dbAdapterState.pending_question_delivery as Record<string, unknown>)
        .inFlightChunk,
    ).toBeUndefined();

    // Process 2 cold-restarts from DB snapshot captured during GET:
    // MUST hydrate as cleanly resumable (NOT uncertainRestart) and send ONLY final card!
    const restartedBinding: InternalIMChannelBinding = {
      id: "imc_r5_p1_1",
      tenant_id: "ten_1",
      account_id: "acc_1",
      human_actor_id: "human_1",
      provider: "discord",
      enabled: true,
      credentials: {},
      config: {},
      adapter_state: structuredClone(dbAdapterState),
      another_me_actor_id: "bot_1",
      another_me_room_id: "room_r5_p1_1",
      outbound_room_id: "room_r5_p1_1",
      outbound_room_seq: 1,
      outbound_room_epoch: 1,
      pending_card: structuredClone(dbPendingCard),
      runtime_status: "connected",
    };
    const hydrated = hydrateInitialRunnerRoomState(restartedBinding);
    expect(hydrated.pendingQuestionDelivery?.uncertainRestart).toBeUndefined();
    expect(hydrated.pendingQuestionDelivery?.inFlightChunk).toBeUndefined();
    expect(hydrated.pendingQuestionDelivery?.resumePending).toBe(true);

    const runner2: PendingCardReplyRunner = {
      bindingId: "imc_r5_p1_1",
      adapter: makeAdapter(),
      roomId: hydrated.roomId,
      persistedOutboundRoomId: "room_r5_p1_1",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: hydrated.outboundSeq,
      pendingCard: hydrated.pendingCard,
      pendingQuestionDelivery: hydrated.pendingQuestionDelivery,
      ownerExternalId: OWNER_ID,
    };
    expect(hasResumableDispatchingQuestionWal(runner2)).toBe(true);

    trace.length = 0;
    const resumed = await resumePendingQuestionDelivery(runner2, ctx);
    expect(resumed).toBe("committed");
    expect(postedDiscordMessages).toBe(2);
    expect((dbPendingCard as { currentIndex?: number })?.currentIndex).toBe(1);
    expect(dbAdapterState.pending_question_delivery).toBeUndefined();

    // Verify strict post-GET ordering on final card:
    // Every GET /active runs BEFORE PUT_WAL(...inflight=1...), and POST_DISCORD_2 runs IMMEDIATELY after PUT_WAL(...inflight=1...) with ZERO intervening GET_ACTIVE!
    const armIdx = trace.findIndex((e) =>
      e.startsWith("PUT_WAL_phase=dispatching_question_sent=1_inflight=1"),
    );
    const postIdx = trace.indexOf("POST_DISCORD_2");
    expect(armIdx).toBeGreaterThan(0);
    expect(postIdx).toBe(armIdx + 1);
    expect(
      trace.slice(0, armIdx).every((e) => e.startsWith("GET_ACTIVE_")),
    ).toBe(true);
    expect(
      trace.slice(0, armIdx).every((e) => e.includes("inflight=none")),
    ).toBe(true);
  });

  it("R5-P1-2: immediately updates in-memory WAL to sent_question after Q2 delivery so dual receipt+commit transient failure never duplicates Q2 on Discord or Telegram same-source text retry", async () => {
    for (const provider of ["discord", "telegram"] as const) {
      const card = makeTwoStepQuestionCard(`dec_r5_p1_2_${provider}`);
      const dbAdapterState: Record<string, unknown> = {};
      let dbPendingCard: Record<string, unknown> | undefined = structuredClone(
        card,
      ) as unknown as Record<string, unknown>;
      let failPostSendWrites = true;
      let sendCardCalls = 0;

      const teamHub: ChannelsTeamHubClient = {
        listEnabledBindings: async () => [],
        checkDecisionOpen: async () => "open",
        verifyBindingActive: async () => "active",
        reportStatus: async (id, report) =>
          (await teamHub.reportStatusDetailed!(id, report)).ok,
        reportStatusDetailed: async (
          _id,
          report,
        ): Promise<StatusReportOutcome> => {
          const rawWal = report.adapter_state_patch?.pending_question_delivery;
          const isSentReceipt =
            rawWal &&
            typeof rawWal === "object" &&
            (rawWal as { phase?: unknown }).phase === "sent_question";
          const isFinalCommit =
            report.pending_card !== undefined &&
            (report.pending_card as { currentIndex?: unknown }).currentIndex ===
              1;
          // Fail BOTH sent_question receipt write AND final Q2 commit transiently!
          if (failPostSendWrites && (isSentReceipt || isFinalCommit)) {
            return { ok: false, reason: "uncertain", status: 503 };
          }
          // Enforce WAL-identity CAS just like TeamHub SQL.
          if (report.expected_question_wal_decision_id !== undefined) {
            const curWal = dbAdapterState.pending_question_delivery as
              | Record<string, unknown>
              | undefined;
            if (
              !curWal ||
              curWal.decisionId !== report.expected_question_wal_decision_id ||
              curWal.sourceExternalId !==
                report.expected_question_wal_source_external_id ||
              curWal.stepIndex !== report.expected_question_wal_step_index
            ) {
              return { ok: false, reason: "conflict", status: 409 };
            }
          }
          if (report.adapter_state_patch) {
            for (const [k, v] of Object.entries(report.adapter_state_patch)) {
              if (v === null) delete dbAdapterState[k];
              else dbAdapterState[k] = structuredClone(v);
            }
          }
          if (report.pending_card) {
            dbPendingCard = structuredClone(report.pending_card);
          }
          return { ok: true };
        },
        ingestInbound: async () => ({
          ok: true,
          value: { accepted: true, kind: "message", room_id: "room_r5_p1_2" },
        }),
        listOutbound: async () => undefined,
      };

      const syncedCards: Array<PendingCardState | undefined> = [];
      const runner: PendingCardReplyRunner & {
        readonly controller: AbortController;
        readonly handledCardExternalIds: Set<string>;
        readonly inboundIntents: Map<string, BoundInboundIntent>;
        readonly persistedInboundIntentIds: Set<string>;
        initialOutboundSynced: boolean;
      } = {
        bindingId: `imc_r5_p1_2_${provider}`,
        controller: new AbortController(),
        handledCardExternalIds: new Set<string>(),
        inboundIntents: new Map<string, BoundInboundIntent>(),
        persistedInboundIntentIds: new Set<string>(),
        initialOutboundSynced: true,
        adapter: {
          provider,
          capabilities: {
            maxTextChars: 2000,
            supportsTyping: false,
            commitWatermarkAfterDelivery: true,
          },
          start: async () => {},
          sendText: async () => ({ ok: true, sentMessageId: "txt_1" }),
          sendCard: async () => {
            sendCardCalls += 1;
            return {
              ok: true,
              sentMessageId: `q2_msg_${provider}_${String(sendCardCalls)}`,
              sentAtMs: 1735008100000,
              adapterStatePatch: {
                active_card_ref: {
                  tag: "tag123",
                  decisionId: card.decisionId,
                  kind: "question",
                  version: 1,
                  stepIndex: 1,
                  messageId: `q2_msg_${provider}_${String(sendCardCalls)}`,
                },
              },
            };
          },
          syncPendingCard: (c) => {
            syncedCards.push(c);
          },
        },
        roomId: "room_r5_p1_2",
        persistedOutboundRoomId: "room_r5_p1_2",
        outboundRoomEpoch: 1,
        outboundRoomEpochConfirmed: true,
        anotherMeActorId: "bot_1",
        humanActorId: "human_1",
        outboundSeq: 1,
        pendingCard: card,
        pendingQuestionDelivery: undefined,
        ownerExternalId: OWNER_ID,
      };

      const replyCtx: PendingCardReplyContext = {
        teamHub,
        logger: silentLogger(),
        enforceOwnerMatch: true,
        rememberHandledCard: (id) => {
          runner.handledCardExternalIds.add(id);
        },
        sendNotice: async () => {},
        setTypingBestEffort: () => {},
        onBindingRevoked: () => {},
      };

      const inboundMsg = {
        externalId: `same_source_text_${provider}`,
        senderExternalId: OWNER_ID,
        text: "1",
        receivedAtMs: 1735008090000,
      };

      const runInboundOnce = () =>
        handleInboundChannelMessage(runner, inboundMsg, {
          teamHub,
          logger: silentLogger(),
          drainOutbound: async () => {},
          resetRunnerForRoomSwitch: () => {},
          rememberHandledCard: (id) => {
            runner.handledCardExternalIds.add(id);
          },
          sendNotice: async () => {},
          setTypingBestEffort: () => {},
          reconcilePendingQuestionDelivery: () =>
            reconcilePendingQuestionDeliveryCommit(runner, replyCtx),
          tryHandlePendingCardReply: (
            extId,
            sender,
            text,
            patch,
            allowText,
            expectedTarget,
          ) =>
            handlePendingCardReply(
              runner,
              replyCtx,
              extId,
              sender,
              text,
              patch,
              allowText,
              expectedTarget,
            ),
        });

      // Attempt 1: Q2 card delivered (2xx + sentMessageId), then BOTH receipt & final commit fail transiently!
      await expect(runInboundOnce()).rejects.toThrow(
        /Could not persist pending question card progress/,
      );
      expect(sendCardCalls).toBe(1);
      // In-memory WAL MUST already reflect delivered `sent_question` state!
      expect(runner.pendingQuestionDelivery).toMatchObject({
        phase: "sent_question",
        cardSent: true,
        sentMessageId: `q2_msg_${provider}_1`,
        sourceExternalId: `same_source_text_${provider}`,
      });
      // DB still holds `dispatching_question` because receipt+commit both failed.
      expect(
        (dbAdapterState.pending_question_delivery as { phase?: string })?.phase,
      ).toBe("dispatching_question");

      // Attempt 2: TeamHub recovers; Discord/Telegram retries the EXACT SAME text message!
      // MUST commit Q2 via TeamHub ONLY and NEVER re-POST Q2 card!
      failPostSendWrites = false;
      await runInboundOnce();
      expect(sendCardCalls).toBe(1);
      expect(runner.pendingQuestionDelivery).toBeUndefined();
      expect(runner.pendingCard?.kind).toBe("question");
      expect(
        runner.pendingCard?.kind === "question"
          ? runner.pendingCard.currentIndex
          : -1,
      ).toBe(1);
      expect((dbPendingCard as { currentIndex?: number })?.currentIndex).toBe(
        1,
      );
      expect(dbAdapterState.pending_question_delivery).toBeUndefined();
      expect(syncedCards.at(-1)?.kind).toBe("question");
    }
  });

  it("R5-P1-3: reconciles lost-response final commit 409 via authoritative TeamHub snapshot (syncs Q2 to unblock Q1, syncs newer Card B without DB write, retries on read-back failure)", async () => {
    const cardA = makeTwoStepQuestionCard("dec_r5_p1_3_A");
    const q2State: PendingQuestionCardState = {
      ...cardA,
      currentIndex: 1,
      answers: { q1: "staging" },
      lastExternalId: "ix_q1_commit_lost",
      handledExternalIds: ["ix_q1_commit_lost"],
    };
    const walA: PendingQuestionDeliveryProgress = {
      phase: "sent_question",
      decisionId: cardA.decisionId,
      version: 1,
      stepIndex: 1,
      questionIndex: 1,
      sourceExternalId: "ix_q1_commit_lost",
      sentChunks: 0,
      cardSent: true,
      roomId: "room_r5_p1_3",
      roomSeq: 1,
      sentMessageId: "q2_discord_msg_1",
      sentAtMs: 1735008200000,
      nextState: q2State,
      nextPrompt: cardA.questions[1]!.prompt,
    };

    // Part A: Final commit succeeds in DB (clears WAL + writes Q2) but HTTP response is lost;
    // retry hits 409 from SQL WAL-identity CAS -> reads back authoritative snapshot -> advances local runner to Q2!
    let dbPendingCard: Record<string, unknown> | undefined = structuredClone(
      cardA,
    ) as unknown as Record<string, unknown>;
    const dbAdapterState: Record<string, unknown> = {
      pending_question_delivery: structuredClone(walA),
    };
    let dropFirstCommitResponse = true;
    let failNextReadBack = true;
    let cas409Count = 0;
    let scheduledRetries = 0;

    const makeSnapshotBinding = (): InternalIMChannelBinding => ({
      id: "imc_r5_p1_3",
      tenant_id: "ten_1",
      account_id: "acc_1",
      human_actor_id: "human_1",
      provider: "discord",
      enabled: true,
      credentials: {},
      config: {},
      adapter_state: structuredClone(dbAdapterState),
      another_me_actor_id: "bot_1",
      another_me_room_id: "room_r5_p1_3",
      outbound_room_id: "room_r5_p1_3",
      outbound_room_seq: 1,
      outbound_room_epoch: 1,
      ...(dbPendingCard
        ? { pending_card: structuredClone(dbPendingCard) }
        : {}),
      runtime_status: "connected",
    });

    const teamHub: ChannelsTeamHubClient = {
      listEnabledBindings: async () => {
        if (failNextReadBack) {
          failNextReadBack = false;
          return undefined;
        }
        return [makeSnapshotBinding()];
      },
      checkDecisionOpen: async () => "open",
      reportStatus: async (id, report) =>
        (await teamHub.reportStatusDetailed!(id, report)).ok,
      reportStatusDetailed: async (
        _id,
        report,
      ): Promise<StatusReportOutcome> => {
        if (report.expected_question_wal_decision_id !== undefined) {
          const curWal = dbAdapterState.pending_question_delivery as
            | Record<string, unknown>
            | undefined;
          if (
            !curWal ||
            curWal.decisionId !== report.expected_question_wal_decision_id ||
            curWal.sourceExternalId !==
              report.expected_question_wal_source_external_id ||
            curWal.stepIndex !== report.expected_question_wal_step_index
          ) {
            cas409Count += 1;
            return { ok: false, reason: "conflict", status: 409 };
          }
        }
        if (report.adapter_state_patch) {
          for (const [k, v] of Object.entries(report.adapter_state_patch)) {
            if (v === null) delete dbAdapterState[k];
            else dbAdapterState[k] = structuredClone(v);
          }
        }
        if (report.pending_card) {
          dbPendingCard = structuredClone(report.pending_card);
        }
        if (dropFirstCommitResponse) {
          dropFirstCommitResponse = false;
          return { ok: false, reason: "uncertain", status: 0 };
        }
        return { ok: true };
      },
      ingestInbound: async () => ({
        ok: true,
        value: { accepted: true, kind: "message", room_id: "room_r5_p1_3" },
      }),
      listOutbound: async () => undefined,
    };

    const synced: Array<PendingCardState | undefined> = [];
    const handled = new Set<string>();
    const runner: PendingCardReplyRunner = {
      bindingId: "imc_r5_p1_3",
      adapter: {
        provider: "discord",
        capabilities: { maxTextChars: 2000, supportsTyping: false },
        start: async () => {},
        sendText: async () => ({ ok: true }),
        syncPendingCard: (c) => {
          synced.push(c);
        },
      },
      roomId: "room_r5_p1_3",
      persistedOutboundRoomId: "room_r5_p1_3",
      outboundRoomEpoch: 1,
      outboundRoomEpochConfirmed: true,
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: cardA,
      pendingQuestionDelivery: structuredClone(walA),
      ownerExternalId: OWNER_ID,
    };
    const ctx: PendingCardReplyContext = {
      teamHub,
      logger: silentLogger(),
      rememberHandledCard: (id) => {
        handled.add(id);
      },
      sendNotice: async () => {},
      setTypingBestEffort: () => {},
      onBindingRevoked: () => {},
      scheduleRetry: () => {
        scheduledRetries += 1;
      },
    };

    // Call 1: DB commits Q2 + clears WAL, response lost (uncertain), AND immediate read-back fails transiently -> stays pending retry.
    const firstRes = await reconcilePendingQuestionDeliveryCommit(runner, ctx);
    expect(firstRes).toBe("error");
    expect(scheduledRetries).toBe(1);
    expect((dbPendingCard as { currentIndex?: number })?.currentIndex).toBe(1);
    expect(dbAdapterState.pending_question_delivery).toBeUndefined();
    expect(
      runner.pendingCard?.kind === "question"
        ? runner.pendingCard.currentIndex
        : -1,
    ).toBe(0);

    // Call 2: Retry hits 409 because DB WAL is already cleared, AND read-back fails transiently once -> MUST stay pending ("error"), NOT no-op!
    failNextReadBack = true;
    const secondRes = await reconcilePendingQuestionDeliveryCommit(runner, ctx);
    expect(cas409Count).toBe(1);
    expect(secondRes).toBe("error");
    expect(scheduledRetries).toBe(2);
    expect(runner.pendingQuestionDelivery).toBeDefined();

    // Call 3: Retry hits 409 -> read-back succeeds with committed Q2 -> advances local runner to Q2!
    const thirdRes = await reconcilePendingQuestionDeliveryCommit(runner, ctx);
    expect(cas409Count).toBe(2);
    expect(thirdRes).toBe("committed");
    expect(runner.pendingQuestionDelivery).toBeUndefined();
    expect(runner.pendingCard?.kind).toBe("question");
    expect(
      runner.pendingCard?.kind === "question"
        ? runner.pendingCard.currentIndex
        : -1,
    ).toBe(1);
    expect(synced.at(-1)).toMatchObject({
      decisionId: cardA.decisionId,
      currentIndex: 1,
    });
    expect(handled.has("ix_q1_commit_lost")).toBe(true);

    // Part B: Same-room switch to Card B in DB -> 409 read-back syncs local runner to Card B WITHOUT touching DB!
    const cardB: PendingApprovalCardState = {
      kind: "approval",
      decisionId: "dec_r5_p1_3_B",
      messageId: "msg_B",
      version: 1,
      title: "Approve Card B",
      decisionKind: "approval",
    };
    dbPendingCard = structuredClone(cardB) as unknown as Record<
      string,
      unknown
    >;
    delete dbAdapterState.pending_question_delivery;
    const runnerBTest: PendingCardReplyRunner = {
      ...runner,
      pendingCard: cardA,
      pendingQuestionDelivery: structuredClone(walA),
    };
    let dbWriteCallsDuringB = 0;
    const bRes = await reconcilePendingQuestionDeliveryCommit(runnerBTest, {
      ...ctx,
      teamHub: {
        ...teamHub,
        reportStatusDetailed: async (id, report) => {
          dbWriteCallsDuringB += 1;
          return teamHub.reportStatusDetailed!(id, report);
        },
      },
    });
    expect(bRes).toBe("noop");
    expect(dbWriteCallsDuringB).toBe(1); // Only the rejected 409 attempt; zero follow-up writes!
    expect(runnerBTest.pendingQuestionDelivery).toBeUndefined();
    expect(runnerBTest.pendingCard?.decisionId).toBe("dec_r5_p1_3_B");
    expect(dbPendingCard?.decisionId).toBe("dec_r5_p1_3_B");
    expect(synced.at(-1)?.decisionId).toBe("dec_r5_p1_3_B");
  });

  it("R5-P2-1: late network error never clears or overwrites a newer active 429 cooldown T3, while absent or expired cooldowns normalize cleanly", async () => {
    const t3 = new Date(Date.now() + 120_000).toISOString();
    let dbStatus: "connected" | "cooldown" | "error" = "cooldown";
    let dbErrorCode: string | undefined = "DISCORD_RATE_LIMITED";
    let dbCooldownUntil: string | undefined = t3;

    const runner: OutboundRunnerState = {
      bindingId: "imc_r5_p2_1",
      adapter: {
        provider: "discord",
        capabilities: { maxTextChars: 2000, supportsTyping: false },
        start: async () => {},
        sendText: async () => ({ ok: true }),
        canSend: () => ({ ok: true }),
        getRateLimitGeneration: () => 0,
      },
      roomId: "room_1",
      anotherMeActorId: "bot_1",
      humanActorId: "human_1",
      outboundSeq: 1,
      pendingCard: undefined,
      outboundRateLimitGeneration: 0,
    };

    const reports: InternalIMChannelStatusReport[] = [];
    const strictDbReport = async (
      _id: string,
      report: InternalIMChannelStatusReport,
    ): Promise<AdapterStatusWriteOutcome> => {
      reports.push(report);
      if (report.conditional_runtime_clear) {
        const statusOk =
          report.expected_runtime_status === undefined ||
          report.expected_runtime_status === dbStatus;
        const errOk =
          report.expected_runtime_error_code === undefined ||
          report.expected_runtime_error_code === (dbErrorCode ?? "");
        const cdOk = report.expected_cooldown_absent
          ? dbCooldownUntil === undefined && dbStatus !== "cooldown"
          : report.expected_cooldown_until !== undefined
            ? dbCooldownUntil === report.expected_cooldown_until
            : true;
        if (statusOk && errOk && cdOk) {
          if (report.runtime_status) {
            dbStatus = report.runtime_status as
              | "connected"
              | "cooldown"
              | "error";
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

    // Part A: Late DISCORD_NETWORK_ERROR arrives after newer active 429 T3 landed in DB.
    let gatewayFails = 0;
    const ac = new AbortController();
    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r5_p2_1",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      logger: silentLogger(),
      sleepImpl: async () => {
        ac.abort();
      },
      fetchImpl: async () => {
        gatewayFails += 1;
        throw new Error("ECONNRESET");
      },
    });
    const runPromise = adapter.start({
      signal: ac.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: (update) =>
        runConditionalAdapterStatusClear(runner, update, {
          teamHub: { reportStatus: async () => true },
          buildReport: buildAdapterStatusReport,
          reportDetailed: strictDbReport,
        }),
    });
    await runPromise;

    expect(gatewayFails).toBe(1);
    // Network error MUST have used conditional_runtime_clear CAS and preserved active T3!
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      runtime_status: "error",
      runtime_error_code: "DISCORD_NETWORK_ERROR",
      clear_cooldown: true,
      conditional_runtime_clear: true,
      expected_cooldown_absent: true,
    });
    expect(dbStatus).toBe("cooldown");
    expect(dbErrorCode).toBe("DISCORD_RATE_LIMITED");
    expect(dbCooldownUntil).toBe(t3);
    // Both runner and adapter adopted the newer T3 cooldown!
    expect(runner.activeOutboundRateLimitCooldownUntil).toBe(t3);
    expect(adapter.canSend()).toMatchObject({
      ok: false,
      errorCode: "DISCORD_RATE_LIMITED",
      cooldownUntil: t3,
    });

    // Part B: Once DB holds an EXPIRED cooldown T1 <= now(), network error normalizes cooldown_until to NULL cleanly!
    const expiredT1 = new Date(Date.now() - 30_000).toISOString();
    dbStatus = "cooldown";
    dbErrorCode = "DISCORD_RATE_LIMITED";
    dbCooldownUntil = expiredT1;
    runner.activeOutboundRateLimitErrorCode = undefined;
    runner.activeOutboundRateLimitCooldownUntil = undefined;
    const expiredRes = await runConditionalAdapterStatusClear(
      runner,
      {
        runtimeStatus: "error",
        errorCode: "DISCORD_NETWORK_ERROR",
        cooldownUntil: null,
        conditionalRuntimeClear: true,
        expectedCooldownAbsent: true,
      },
      {
        teamHub: { reportStatus: async () => true },
        buildReport: buildAdapterStatusReport,
        reportDetailed: strictDbReport,
      },
    );
    expect(expiredRes).toMatchObject({ ok: true, runtimeCleared: true });
    expect(dbStatus).toBe("error");
    expect(dbErrorCode).toBe("DISCORD_NETWORK_ERROR");
    expect(dbCooldownUntil).toBeUndefined();
  });

  it("R5-P2-2: RESUMED/READY during cooldown arms a generation-bound recovery timer that clears idle error/cooldown at T and leaks zero timers on disconnect, abort, or AirGap", async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-16T08:30:00.000Z");
    vi.setSystemTime(baseMs);

    // Part A: Binding starts in `error` while active 429 cooldown expires at T = now + 5_000ms.
    // Gateway emits READY (then reconnects & emits RESUMED) during cooldown ->
    // stays idle -> timer fires at T + 50ms -> recovers cleanly to `connected`!
    const t1Ms = baseMs + 5_000;
    const t1Iso = new Date(t1Ms).toISOString();
    let dbStatus: "error" | "cooldown" | "connected" = "error";
    let dbErrorCode: string | undefined = "DISCORD_NETWORK_ERROR";
    let dbCooldownUntil: string | undefined;

    let socketCount = 0;
    const sockets: ControlledSocket[] = [];
    const adapter = new DiscordBotAdapter({
      bindingId: "imc_r5_p2_2a",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialCooldownUntilMs: t1Ms,
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ url: "wss://gateway.discord.gg" }),
      webSocketFactory: () => {
        socketCount += 1;
        const sock = new ControlledSocket();
        sockets.push(sock);
        if (socketCount === 1) {
          queueMicrotask(() => sock.bootReady("sess_r5_p2_2"));
        } else {
          queueMicrotask(() => sock.bootResumed());
        }
        return sock;
      },
    });

    const ac = new AbortController();
    const statusCalls: Array<Record<string, unknown>> = [];
    const runPromise = adapter.start({
      signal: ac.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: async (u): Promise<AdapterStatusWriteOutcome> => {
        statusCalls.push(
          structuredClone(u) as unknown as Record<string, unknown>,
        );
        if (u.conditionalRuntimeClear) {
          const statusOk =
            u.expectedRuntimeStatus === undefined ||
            u.expectedRuntimeStatus === dbStatus;
          const errOk =
            u.expectedRuntimeErrorCode === undefined ||
            u.expectedRuntimeErrorCode === (dbErrorCode ?? "");
          const cdOk = u.expectedCooldownAbsent
            ? dbCooldownUntil === undefined && dbStatus !== "cooldown"
            : u.expectedCooldownUntil !== undefined
              ? dbCooldownUntil === u.expectedCooldownUntil
              : true;
          if (statusOk && errOk && cdOk) {
            dbStatus = u.runtimeStatus as "error" | "cooldown" | "connected";
            if (u.errorCode === null) dbErrorCode = undefined;
            else if (u.errorCode !== undefined) dbErrorCode = u.errorCode;
            if (u.cooldownUntil === null) dbCooldownUntil = undefined;
            else if (u.cooldownUntil !== undefined) {
              dbCooldownUntil = u.cooldownUntil;
            }
            return {
              ok: true,
              runtimeCleared: true,
              runtimeState: { runtimeStatus: dbStatus },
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
      },
    });

    // Wait for initial READY during cooldown (must skip immediate clear and arm timer).
    await vi.advanceTimersByTimeAsync(10);
    expect(statusCalls).toHaveLength(0);
    expect(dbStatus).toBe("error");

    // Trigger planned RECONNECT -> RESUMED while still inside cooldown (at +1_000ms).
    await vi.advanceTimersByTimeAsync(1_000);
    sockets[0]!.emit({ op: 7, d: null });
    await vi.advanceTimersByTimeAsync(10);
    expect(socketCount).toBe(2);
    expect(statusCalls).toHaveLength(0);
    expect(dbStatus).toBe("error");

    // Advance past T1 + 50ms margin while idle -> recovery timer fires and clears stale `error` to `connected`!
    await vi.advanceTimersByTimeAsync(4_100);
    expect(dbStatus).toBe("connected");
    expect(dbErrorCode).toBeUndefined();
    expect(dbCooldownUntil).toBeUndefined();
    expect(statusCalls.length).toBeGreaterThanOrEqual(1);
    expect(statusCalls.some((c) => c.expectedCooldownUntil === t1Iso)).toBe(
      true,
    );

    ac.abort();
    await runPromise;
    expect(vi.getTimerCount()).toBe(0);

    // Part B: Disconnect / new 429 / AirGap immediately cancels recovery timer with ZERO leaked timers and ZERO late writes!
    const t2Ms = Date.now() + 8_000;
    const sockB = new ControlledSocket();
    let lateWritesAfterStop = 0;
    const adapterB = new DiscordBotAdapter({
      bindingId: "imc_r5_p2_2b",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialCooldownUntilMs: t2Ms,
      logger: silentLogger(),
      fetchImpl: async () => Response.json({ url: "wss://gateway.discord.gg" }),
      webSocketFactory: () => {
        queueMicrotask(() => sockB.bootReady("sess_r5_p2_2b"));
        return sockB;
      },
    });
    const acB = new AbortController();
    const runB = adapterB.start({
      signal: acB.signal,
      onInbound: async () => true,
      onStatus: async () => {
        lateWritesAfterStop += 1;
        return true;
      },
      onStatusDetailed: async () => {
        lateWritesAfterStop += 1;
        return { ok: true, runtimeCleared: true };
      },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(lateWritesAfterStop).toBe(0);
    // Activate Air-Gapped Mode BEFORE cooldown expires -> MUST cancel timer cleanly with zero leaks!
    syncNodeAirgapState({ enabled: true, source: "test" });
    await runB;
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(lateWritesAfterStop).toBe(0);
    resetNodeAirgapForTest();

    // Part C: Disconnect while recovery timer is armed cancels the timer immediately (no connected clear after drop).
    const tC1Ms = Date.now() + 4_000;
    const sockC = new ControlledSocket();
    let clearsInC = 0;
    let gatewayDiscoveriesInC = 0;
    const adapterC = new DiscordBotAdapter({
      bindingId: "imc_r5_p2_2c",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      initialCooldownUntilMs: tC1Ms,
      logger: silentLogger(),
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("/gateway/bot")) {
          gatewayDiscoveriesInC += 1;
          if (gatewayDiscoveriesInC === 1) {
            return Response.json({ url: "wss://gateway.discord.gg" });
          }
          throw new Error("still offline");
        }
        return Response.json({});
      },
      webSocketFactory: () => {
        if (gatewayDiscoveriesInC === 1) {
          queueMicrotask(() => sockC.bootReady("sess_r5_p2_2c"));
          return sockC;
        }
        throw new Error("socket offline");
      },
    });
    const acC = new AbortController();
    const runC = adapterC.start({
      signal: acC.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: async (u) => {
        if (u.runtimeStatus === "connected") clearsInC += 1;
        return { ok: true, runtimeCleared: true };
      },
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(clearsInC).toBe(0);
    sockC.close(1006, "network drop");
    await vi.advanceTimersByTimeAsync(4_500);
    expect(clearsInC).toBe(0);
    acC.abort();
    await runC;
    expect(vi.getTimerCount()).toBe(0);

    // Part D: Newer 429 (T3) landing while recovery timer for T1 is armed cancels old timer so T1 expiry never clears T3!
    const tD1Ms = Date.now() + 2_000;
    const sockD = new ControlledSocket();
    let clearsInD = 0;
    const adapterD = new DiscordBotAdapter({
      bindingId: "imc_r5_p2_2d",
      botToken: VALID_TOKEN,
      botId: BOT_ID,
      remoteUserId: OWNER_ID,
      initialState: { dm_channel_id: DM_CHANNEL_ID },
      initialCooldownUntilMs: tD1Ms,
      logger: silentLogger(),
      fetchImpl: async (input) => {
        const url = requestUrl(input);
        if (url.endsWith("/gateway/bot")) {
          return Response.json({ url: "wss://gateway.discord.gg" });
        }
        return Response.json(
          { message: "rate limited", retry_after: 30 },
          { status: 429 },
        );
      },
      webSocketFactory: () => {
        queueMicrotask(() => sockD.bootReady("sess_r5_p2_2d"));
        return sockD;
      },
    });
    const acD = new AbortController();
    const runD = adapterD.start({
      signal: acD.signal,
      onInbound: async () => true,
      onStatus: async () => true,
      onStatusDetailed: async (u) => {
        if (u.runtimeStatus === "connected") clearsInD += 1;
        return { ok: true, runtimeCleared: true };
      },
    });
    await vi.advanceTimersByTimeAsync(10);
    // Advance right to T1 expiry boundary (before +50ms margin fires) and trigger a NEW 429 T3 = +30s!
    await vi.advanceTimersByTimeAsync(2_000);
    const rateLimitedOutcome = await adapterD.sendText({
      text: "trigger new 429",
      roomSeq: 1,
    });
    expect(rateLimitedOutcome.ok).toBe(false);
    expect(!rateLimitedOutcome.ok ? rateLimitedOutcome.errorCode : "").toBe(
      "DISCORD_RATE_LIMITED",
    );
    // Advance past old T1 + 50ms margin -> old T1 timer MUST have been cancelled so zero connected clears happen!
    await vi.advanceTimersByTimeAsync(1_000);
    expect(clearsInD).toBe(0);
    expect(adapterD.canSend()).toMatchObject({
      ok: false,
      errorCode: "DISCORD_RATE_LIMITED",
    });
    acD.abort();
    await runD;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("R5-P2-3: splitDiscordText never promotes indented ``` or ~~~ body lines to columns 0-3 as pseudo-closing fences", () => {
    // Exact Codex Round 5 reproduction case:
    const exactRepro = `\`\`\`ts\n${" ".repeat(1990)}\`\`\`\n\`\`\``;
    const exactChunks = splitDiscordText(exactRepro, DISCORD_MAX_TEXT_CHARS);
    assertStrictDiscordMarkdownChunks(exactChunks);
    expect(exactChunks).toHaveLength(1);
    expect(exactChunks[0]).toBe("```ts\n    ```\n```");

    const variants: Array<{ readonly name: string; readonly input: string }> = [
      {
        name: "exact repro with backticks",
        input: exactRepro,
      },
      {
        name: "tilde fence with 1990 spaces + indented ~~~",
        input: `~~~ts\n${" ".repeat(1990)}~~~\n~~~`,
      },
      {
        name: "backtick fence with 1990 spaces + indented ~~~",
        input: `\`\`\`ts\n${" ".repeat(1990)}~~~\n\`\`\``,
      },
      {
        name: "blank lines + 1990 spaces + indented ```",
        input: `\`\`\`ts\n\n\n${" ".repeat(1990)}\`\`\`\n\`\`\``,
      },
      {
        name: "1990 tabs + indented ```",
        input: `\`\`\`ts\n${"\t".repeat(1990)}\`\`\`\n\`\`\``,
      },
      {
        name: "4-backtick fence with 2500 spaces + indented 4 backticks",
        input: `\`\`\`\`md\n${" ".repeat(2500)}\`\`\`\`\n\`\`\`\``,
      },
      {
        name: "two consecutive oversized indented ``` lines",
        input: `\`\`\`ts\n${" ".repeat(1990)}\`\`\`\n${" ".repeat(2500)}\`\`\`\n\`\`\``,
      },
      {
        name: "mid-line split right before literal ``` inside fence",
        input: `\`\`\`ts\n${"a".repeat(1990)}\`\`\`\n\`\`\``,
      },
      {
        name: "mid-line split right before two spaces + literal ``` inside fence",
        input: `\`\`\`ts\n${"a".repeat(1988)}  \`\`\`\n\`\`\``,
      },
    ];

    for (const tc of variants) {
      const chunks = splitDiscordText(tc.input, DISCORD_MAX_TEXT_CHARS);
      assertStrictDiscordMarkdownChunks(chunks);
    }

    // Boundary sweep across 1980..2010 leading spaces before indented ``` and ````!
    const extractFenceBodyNonWs = (chunks: readonly string[]): string =>
      chunks
        .map((chunk) => chunk.split("\n").slice(1, -1).join("\n"))
        .join("")
        .replace(/\s+/g, "");

    for (let spaces = 1980; spaces <= 2010; spaces += 1) {
      const input3 = `\`\`\`ts\n${" ".repeat(spaces)}\`\`\`\n\`\`\``;
      const chunks3 = splitDiscordText(input3, DISCORD_MAX_TEXT_CHARS);
      assertStrictDiscordMarkdownChunks(chunks3);
      expect(extractFenceBodyNonWs(chunks3)).toBe("```");
      if (spaces >= 1990) {
        expect(chunks3).toEqual(["```ts\n    ```\n```"]);
      }

      const input4 = `\`\`\`ts\n${" ".repeat(spaces)}\`\`\`\`\n\`\`\``;
      const chunks4 = splitDiscordText(input4, DISCORD_MAX_TEXT_CHARS);
      assertStrictDiscordMarkdownChunks(chunks4);
      expect(extractFenceBodyNonWs(chunks4)).toBe("````");
    }
  });
});
