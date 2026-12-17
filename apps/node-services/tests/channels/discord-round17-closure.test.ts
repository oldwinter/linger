import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import { afterEach, describe, expect, it, vi } from "vitest";

import { channelCardDecisionTag } from "../../src/channels/card-ref.js";
import {
  deliverChannelEvent,
  type OutboundRunnerState,
} from "../../src/channels/outbound-delivery.js";
import { OutboundIntentRecoveryLedger } from "../../src/channels/outbound-intent-ledger.js";
import {
  runSupervisorDrainLoop,
  type SupervisorDrainRunner,
} from "../../src/channels/supervisor-drain.js";
import {
  applyReconciledBindingRoomUpdate,
  type ConfirmedBindingEpoch,
} from "../../src/channels/supervisor-room-state.js";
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
  const dir = mkdtempSync(path.join(os.tmpdir(), "linger-r17-ledger-"));
  tempDirs.push(dir);
  return { dir, filePath: path.join(dir, filename) };
}

function createLedger(persistPath: string): OutboundIntentRecoveryLedger {
  const ledger = new OutboundIntentRecoveryLedger({
    persistPath,
    retryBaseMs: 5,
    logger: silentLogger(),
  });
  activeLedgers.push(ledger);
  return ledger;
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

function makeQuestionCardEvent(
  roomSeq: number,
  decisionId: string,
): InternalIMChannelOutboundEvent {
  return {
    room_seq: roomSeq,
    event_type: "message_created",
    message_id: `msg_${decisionId}`,
    author_actor_id: "bot_1",
    author_kind: "agent",
    message_kind: "conversation",
    card: {
      decision_id: decisionId,
      version: 1,
      kind: "question",
      title: "Release options",
      status: "pending",
      decision_owner: { id: "human_1", kind: "human", display_name: "U" },
      question: {
        questions: [
          {
            id: "q1",
            prompt: "Choose target",
            input: "radio",
            options: [
              { id: "staging", label: "Staging" },
              { id: "prod", label: "Prod" },
            ],
          },
          {
            id: "q2",
            prompt: "Run smoke check?",
            input: "radio",
            options: [
              { id: "yes", label: "Yes" },
              { id: "no", label: "No" },
            ],
          },
        ],
      },
    },
  };
}

function makeQuestionCardStepAndRef(
  decisionId: string,
  stepIndex: number,
  messageId: string,
): {
  readonly card: PendingCardState;
  readonly ref: Record<string, unknown>;
} {
  return {
    card: {
      kind: "question",
      decisionId,
      version: 1,
      title: "Release options",
      currentIndex: stepIndex,
      answers: stepIndex > 0 ? { q1: "staging" } : {},
      questions: [
        {
          id: "q1",
          prompt: "Choose target",
          input: "radio",
          options: [
            { id: "staging", label: "Staging" },
            { id: "prod", label: "Prod" },
          ],
        },
        {
          id: "q2",
          prompt: "Run smoke check?",
          input: "radio",
          options: [
            { id: "yes", label: "Yes" },
            { id: "no", label: "No" },
          ],
        },
      ],
    },
    ref: {
      tag: channelCardDecisionTag(decisionId),
      decisionId,
      kind: "question",
      version: 1,
      stepIndex,
      messageId,
    },
  };
}

async function startDiscordRunnerForCardInteractionCheck(params: {
  readonly bindingId: string;
  readonly dbInitial: StrictCardCasDb;
  readonly onPost?: Parameters<
    typeof makeDiscordAdapterForBinding
  >[1]["onPost"];
  readonly runnerOverrides?: Partial<OutboundRunnerState>;
}) {
  let sock: ControlledSocket | undefined;
  const strippedUrls: string[] = [];
  const cardActions: Array<{ decisionId?: string }> = [];
  const adapter = makeDiscordAdapterForBinding(
    makeBindingFromDb(params.bindingId, params.dbInitial),
    {
      onSocket: (s) => {
        sock = s;
      },
      ...(params.onPost ? { onPost: params.onPost } : {}),
      onPatch: async (url, body) => {
        if (Array.isArray(body.components) && body.components.length === 0) {
          strippedUrls.push(url);
        }
        return Response.json({ id: "patched" });
      },
      onFollowup: async () => Response.json({ id: "fu" }),
    },
  );
  const controller = new AbortController();
  const runner: OutboundRunnerState = {
    bindingId: params.bindingId,
    adapter,
    roomId: params.dbInitial.roomId,
    persistedOutboundRoomId: params.dbInitial.roomId,
    outboundRoomEpoch: params.dbInitial.roomEpoch,
    outboundRoomEpochConfirmed: true,
    anotherMeActorId: "bot_1",
    humanActorId: "human_1",
    outboundSeq: params.dbInitial.roomSeq,
    pendingCard: undefined,
    initialOutboundSynced: false,
    ...params.runnerOverrides,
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
  await vi.waitFor(() => expect(sock).toBeDefined());
  sock!.emit({ op: 10, d: { heartbeat_interval: 60_000 } });
  sock!.emit({
    op: 0,
    s: 1,
    t: "READY",
    d: { session_id: `sess_${params.bindingId}`, user: { id: BOT_ID } },
  });
  await new Promise((r) => setTimeout(r, 20));
  return {
    runner,
    controller,
    sock: sock!,
    strippedUrls,
    cardActions,
    stop: async () => {
      controller.abort();
      await startPromise.catch(() => undefined);
    },
  };
}

function emitDiscordApprovalClick(
  sock: ControlledSocket,
  seq: number,
  interactionId: string,
  messageId: string,
  decisionId: string,
): void {
  sock.emit({
    op: 0,
    s: seq,
    t: "INTERACTION_CREATE",
    d: {
      id: interactionId,
      application_id: BOT_ID,
      token: `tok_${interactionId}`,
      type: 3,
      channel_id: DM_CHANNEL_ID,
      channel: { id: DM_CHANNEL_ID, type: 1 },
      user: { id: OWNER_ID, username: "owner" },
      message: { id: messageId, channel_id: DM_CHANNEL_ID },
      data: {
        custom_id: `ap:${channelCardDecisionTag(decisionId)}:1:1`,
        component_type: 2,
      },
    },
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const ledger of activeLedgers.splice(0)) {
    ledger.dispose();
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup errors
    }
  }
});

describe("Wave 1B-1 Discord Codex Round 17 P1 Closure", () => {
  it("R17-P1-1a: delayed seq 5 card_changed clear-card 200 OK arriving after same-room same-epoch seq 8 Card D reconcile preserves Card D, Discord active_card_ref, and monotonic seq 8 watermark", async () => {
    const decB = "dec_r17_p1_1a_old_b";
    const msgB = "dc_msg_r17_p1_1a_b";
    const decD = "dec_r17_p1_1a_new_d";
    const msgD = "dc_msg_r17_p1_1a_d";
    const { card: cardB, ref: refB } = makeApprovalCardAndRef(
      decB,
      "Old Card B",
      msgB,
    );
    const { card: cardD, ref: refD } = makeApprovalCardAndRef(
      decD,
      "Newer Card D",
      msgD,
    );

    for (const mode of ["full_card_d", "ref_only_d"] as const) {
      const bindingId = `imc_r17_p1_1a_${mode}`;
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
          mode === "full_card_d"
            ? structuredClone(cardD as unknown as Record<string, unknown>)
            : undefined,
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refD },
      });

      const harness = await startDiscordRunnerForCardInteractionCheck({
        bindingId,
        dbInitial,
        runnerOverrides: {
          pendingCard: structuredClone(cardB),
          initialActiveCardRef: structuredClone(refB),
        },
      });
      try {
        const clearEntered = deferred();
        const releaseClear = deferred();
        const cardChangedEvent: InternalIMChannelOutboundEvent = {
          room_seq: 5,
          event_type: "card_changed",
          message_id: "msg_card_changed_5",
          author_actor_id: "human_1",
          author_kind: "human",
          message_kind: "system",
          card: {
            decision_id: decB,
            version: 1,
            kind: "runtime_permission",
            status: "approved",
          },
        };
        const clearPromise = deliverChannelEvent(
          harness.runner,
          cardChangedEvent,
          {
            teamHub: makeStrictTeamHub(bindingId, dbWithD, {
              reportStatus: async () => {
                clearEntered.resolve();
                await releaseClear.promise;
                return true;
              },
            }),
            logger: silentLogger(),
            setTypingBestEffort: () => {},
          },
          "room_R1",
        );

        await clearEntered.promise;
        applyReconciledBindingRoomUpdate(
          harness.runner,
          makeBindingFromDb(bindingId, dbWithD),
        );
        expect(harness.runner.outboundSeq).toBe(8);
        expect(harness.runner.initialActiveCardRef).toEqual(refD);

        releaseClear.resolve();
        await clearPromise;

        expect(harness.runner.outboundSeq).toBe(8);
        if (mode === "full_card_d") {
          expect(harness.runner.pendingCard?.decisionId).toBe(decD);
        } else {
          expect(harness.runner.pendingCard).toBeUndefined();
        }
        expect(harness.runner.initialActiveCardRef).toEqual(refD);

        emitDiscordApprovalClick(
          harness.sock,
          2,
          `ix_card_changed_${mode}`,
          msgD,
          decD,
        );
        await vi.waitFor(() => {
          expect(harness.cardActions.length).toBeGreaterThanOrEqual(1);
        });
        expect(harness.cardActions.every((a) => a.decisionId === decD)).toBe(
          true,
        );
        expect(harness.strippedUrls.some((u) => u.includes(msgD))).toBe(false);
      } finally {
        await harness.stop();
      }
    }
  });

  it("R17-P1-1b: delayed seq 5 permanent-rejection clear-card 200 OK arriving after same-room same-epoch seq 8 Card D reconcile preserves Card D, Discord active_card_ref, and monotonic seq 8 watermark", async () => {
    const decB = "dec_r17_p1_1b_old_b";
    const msgB = "dc_msg_r17_p1_1b_b";
    const decSeq5 = "dec_r17_p1_1b_rejected_5";
    const decD = "dec_r17_p1_1b_new_d";
    const msgD = "dc_msg_r17_p1_1b_d";
    const { card: cardB, ref: refB } = makeApprovalCardAndRef(
      decB,
      "Old Card B",
      msgB,
    );
    const { card: cardD, ref: refD } = makeApprovalCardAndRef(
      decD,
      "Newer Card D",
      msgD,
    );

    for (const mode of ["full_card_d", "ref_only_d"] as const) {
      const bindingId = `imc_r17_p1_1b_${mode}`;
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
          mode === "full_card_d"
            ? structuredClone(cardD as unknown as Record<string, unknown>)
            : undefined,
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refD },
      });

      const harness = await startDiscordRunnerForCardInteractionCheck({
        bindingId,
        dbInitial,
        onPost: async () =>
          new Response(
            JSON.stringify({
              code: 50007,
              message: "Cannot send messages to this user",
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          ),
        runnerOverrides: {
          pendingCard: structuredClone(cardB),
          initialActiveCardRef: structuredClone(refB),
        },
      });
      try {
        const clearEntered = deferred();
        const releaseClear = deferred();
        const clearPromise = deliverChannelEvent(
          harness.runner,
          makeApprovalCardEvent(5, decSeq5),
          {
            teamHub: makeStrictTeamHub(bindingId, dbInitial, {
              reportStatusDetailed: async (_id, report) => {
                if (report.clear_pending_card) {
                  clearEntered.resolve();
                  await releaseClear.promise;
                  return {
                    ok: true,
                    cardStateAuthoritative: true,
                    pendingCard: undefined,
                    activeCardRef: undefined,
                  };
                }
                return applyStrictCardIntentCas(dbInitial, report);
              },
            }),
            logger: silentLogger(),
            setTypingBestEffort: () => {},
          },
          "room_R1",
        );

        await clearEntered.promise;
        applyReconciledBindingRoomUpdate(
          harness.runner,
          makeBindingFromDb(bindingId, dbWithD),
        );
        expect(harness.runner.outboundSeq).toBe(8);
        expect(harness.runner.initialActiveCardRef).toEqual(refD);

        releaseClear.resolve();
        await clearPromise;

        expect(harness.runner.outboundSeq).toBe(8);
        if (mode === "full_card_d") {
          expect(harness.runner.pendingCard?.decisionId).toBe(decD);
        } else {
          expect(harness.runner.pendingCard).toBeUndefined();
        }
        expect(harness.runner.initialActiveCardRef).toEqual(refD);

        emitDiscordApprovalClick(
          harness.sock,
          2,
          `ix_perm_reject_${mode}`,
          msgD,
          decD,
        );
        await vi.waitFor(() => {
          expect(harness.cardActions.length).toBeGreaterThanOrEqual(1);
        });
        expect(harness.cardActions.every((a) => a.decisionId === decD)).toBe(
          true,
        );
        expect(harness.strippedUrls.some((u) => u.includes(msgD))).toBe(false);
      } finally {
        await harness.stop();
      }
    }
  });

  it("R17-P1-1c: delayed seq 5 trailing watermark clear (supervisor-drain) and empty-event clear arriving after same-room same-epoch seq 8 Card D reconcile preserve Card D, Discord active_card_ref, and seq 8 watermark", async () => {
    const decB = "dec_r17_p1_1c_old_b";
    const msgB = "dc_msg_r17_p1_1c_b";
    const decD = "dec_r17_p1_1c_new_d";
    const msgD = "dc_msg_r17_p1_1c_d";
    const { card: cardB, ref: refB } = makeApprovalCardAndRef(
      decB,
      "Old Card B",
      msgB,
    );
    const { card: cardD, ref: refD } = makeApprovalCardAndRef(
      decD,
      "Newer Card D",
      msgD,
    );

    // Path 1: supervisor-drain advanceWatermarkAndClearTransition
    {
      const bindingId = "imc_r17_p1_1c_drain";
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
        pendingCard: structuredClone(
          cardD as unknown as Record<string, unknown>,
        ),
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refD },
      });

      const harness = await startDiscordRunnerForCardInteractionCheck({
        bindingId,
        dbInitial,
        runnerOverrides: {
          pendingCard: structuredClone(cardB),
          initialActiveCardRef: structuredClone(refB),
          pendingCardTransition: {
            roomId: "room_R1",
            roomSeq: 5,
            decisionId: "dec_r17_p1_1c_transition_target",
            version: 1,
            cardKind: "approval",
            supersededCardId: decB,
          },
        },
      });
      try {
        const drainRunner: SupervisorDrainRunner = {
          ...harness.runner,
          controller: harness.controller,
          persistedOutboundRoomId: "room_R1",
          strictEpochRequired: true,
          initialOutboundSynced: false,
          drainQueued: false,
        };
        const clearEntered = deferred();
        const releaseClear = deferred();
        const confirmedEpochs = new Map<string, ConfirmedBindingEpoch>();
        const drainPromise = runSupervisorDrainLoop(drainRunner, {
          teamHub: makeStrictTeamHub(bindingId, dbInitial, {
            listOutbound: async () => ({
              room_id: "room_R1",
              another_me_actor_id: "bot_1",
              human_actor_id: "human_1",
              latest_room_seq: 5,
              has_more: false,
              items: [],
            }),
            reportStatus: async (_id, report) => {
              if (report.outbound_room_seq === 5 && report.clear_pending_card) {
                clearEntered.resolve();
                await releaseClear.promise;
                return true;
              }
              return true;
            },
          }),
          logger: silentLogger(),
          isStopped: () => false,
          isRevoked: () => false,
          confirmedBindingEpochs: confirmedEpochs,
          maxConfirmedEpochs: 16,
          syncRunnerConfirmedEpoch: () => {},
          reconcileBestEffort: () => {},
          setTypingBestEffort: () => {},
          scheduleRetry: () => {},
          onBindingRevoked: () => {},
          enqueueQuestionWalRecovery: () => {},
        });

        await clearEntered.promise;
        applyReconciledBindingRoomUpdate(
          drainRunner,
          makeBindingFromDb(bindingId, dbWithD),
        );
        expect(drainRunner.outboundSeq).toBe(8);
        expect(drainRunner.pendingCard?.decisionId).toBe(decD);

        releaseClear.resolve();
        await drainPromise;

        expect(drainRunner.outboundSeq).toBe(8);
        expect(drainRunner.pendingCard?.decisionId).toBe(decD);
        expect(drainRunner.initialActiveCardRef).toEqual(refD);

        emitDiscordApprovalClick(
          harness.sock,
          2,
          "ix_drain_trailing_d",
          msgD,
          decD,
        );
        await vi.waitFor(() => {
          expect(harness.cardActions.length).toBeGreaterThanOrEqual(1);
        });
        expect(harness.cardActions.every((a) => a.decisionId === decD)).toBe(
          true,
        );
        expect(harness.strippedUrls.some((u) => u.includes(msgD))).toBe(false);
      } finally {
        await harness.stop();
      }
    }

    // Path 2: advanceEmptyOutboundEvent (non-Another-Me seq 5 event clearing superseded card)
    {
      const bindingId = "imc_r17_p1_1c_empty";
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
        pendingCard: structuredClone(
          cardD as unknown as Record<string, unknown>,
        ),
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refD },
      });
      const harness = await startDiscordRunnerForCardInteractionCheck({
        bindingId,
        dbInitial,
        runnerOverrides: {
          pendingCard: structuredClone(cardB),
          initialActiveCardRef: structuredClone(refB),
          pendingCardTransition: {
            roomId: "room_R1",
            roomSeq: 5,
            decisionId: "dec_r17_p1_1c_empty_target",
            version: 1,
            cardKind: "approval",
            supersededCardId: decB,
          },
        },
      });
      try {
        const clearEntered = deferred();
        const releaseClear = deferred();
        const humanEvent: InternalIMChannelOutboundEvent = {
          room_seq: 5,
          event_type: "message_created",
          message_id: "msg_human_5",
          author_actor_id: "human_1",
          author_kind: "human",
          message_kind: "conversation",
          raw_message: "human ack",
        };
        const clearPromise = deliverChannelEvent(
          harness.runner,
          humanEvent,
          {
            teamHub: makeStrictTeamHub(bindingId, dbWithD, {
              reportStatus: async () => {
                clearEntered.resolve();
                await releaseClear.promise;
                return true;
              },
            }),
            logger: silentLogger(),
            setTypingBestEffort: () => {},
          },
          "room_R1",
        );

        await clearEntered.promise;
        applyReconciledBindingRoomUpdate(
          harness.runner,
          makeBindingFromDb(bindingId, dbWithD),
        );
        expect(harness.runner.outboundSeq).toBe(8);

        releaseClear.resolve();
        await clearPromise;

        expect(harness.runner.outboundSeq).toBe(8);
        expect(harness.runner.pendingCard?.decisionId).toBe(decD);
        expect(harness.runner.initialActiveCardRef).toEqual(refD);

        emitDiscordApprovalClick(
          harness.sock,
          2,
          "ix_empty_event_d",
          msgD,
          decD,
        );
        await vi.waitFor(() => {
          expect(harness.cardActions.length).toBeGreaterThanOrEqual(1);
        });
        expect(harness.cardActions.every((a) => a.decisionId === decD)).toBe(
          true,
        );
        expect(harness.strippedUrls.some((u) => u.includes(msgD))).toBe(false);
      } finally {
        await harness.stop();
      }
    }
  });

  it("R17-P1-2a: old Card A in TeamHub + Card B 2xx + two pre-commit PUT failures + same-process post_2xx_checkpoint replay atomically persists Card B and Discord active_card_ref with ZERO duplicate sends", async () => {
    const decA = "dec_r17_p1_2a_old_a";
    const msgA = "dc_msg_r17_p1_2a_a";
    const decB = "dec_r17_p1_2a_new_b";
    const msgB = "dc_msg_r17_p1_2a_b";
    const { card: cardA, ref: refA } = makeApprovalCardAndRef(
      decA,
      "Old Card A",
      msgA,
    );

    // Path 1: End-to-end same-process ledger replay (old Card A in DB, B 2xx,
    // two pre-commit PUT failures -> post_2xx_checkpoint replay -> final commit).
    {
      const bindingId = "imc_r17_p1_2a_e2e";
      const { filePath } = makeTempLedgerPath("r17-p1-2a-e2e.json");
      const ledger = createLedger(filePath);
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 4,
        roomEpoch: 1,
        pendingCard: structuredClone(
          cardA as unknown as Record<string, unknown>,
        ),
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refA },
      });

      let discordPostCount = 0;
      const harness = await startDiscordRunnerForCardInteractionCheck({
        bindingId,
        dbInitial: db,
        onPost: async () => {
          discordPostCount += 1;
          return Response.json({ id: msgB });
        },
        runnerOverrides: {
          pendingCard: structuredClone(cardA),
          initialActiveCardRef: structuredClone(refA),
          initialOutboundSynced: true,
        },
      });

      try {
        let remainingFinalPutFailures = 2;
        const teamHub = makeStrictTeamHub(bindingId, db, {
          reportStatusDetailed: async (
            _id: string,
            report: InternalIMChannelStatusReport,
          ) => {
            if (
              report.outbound_room_seq === 5 &&
              report.pending_card &&
              remainingFinalPutFailures > 0
            ) {
              remainingFinalPutFailures -= 1;
              return { ok: false, reason: "uncertain", status: 503 };
            }
            return applyStrictCardIntentCas(db, report);
          },
        });
        const deliveryCtx = {
          teamHub,
          logger: silentLogger(),
          setTypingBestEffort: () => {},
          intentLedger: ledger,
        };
        const eventB = makeApprovalCardEvent(5, decB);

        // Attempt 1: Discord returns 2xx for Card B, then both final PUT attempts fail pre-commit.
        const firstOk = await deliverChannelEvent(
          harness.runner,
          eventB,
          deliveryCtx,
          "room_R1",
        );
        expect(firstOk).toBe(false);
        expect(discordPostCount).toBe(1);
        expect(remainingFinalPutFailures).toBe(0);
        expect(db.roomSeq).toBe(4);
        expect(db.pendingCard?.decisionId).toBe(decA);
        expect(ledger.hasPendingForBinding(bindingId)).toBe(true);
        expect(harness.runner.armedCardProgressKey).toBe(`room_R1:5:${decB}:1`);

        // Attempt 2 (same process, same runner): settles post_2xx_checkpoint (DB
        // returns authoritative old Card A), then finishes persisting Card B + refB.
        const secondOk = await deliverChannelEvent(
          harness.runner,
          eventB,
          deliveryCtx,
          "room_R1",
        );
        expect(secondOk).toBe(true);
        expect(discordPostCount).toBe(1);
        expect(db.roomSeq).toBe(5);
        expect(db.pendingCard?.decisionId).toBe(decB);
        const persistedRef = db.adapterState.active_card_ref as
          | Record<string, unknown>
          | undefined;
        expect(persistedRef?.decisionId).toBe(decB);
        expect(persistedRef?.messageId).toBe(msgB);
        expect(db.adapterState.outbound_progress).toBeUndefined();
        expect(db.adapterState.pending_card_transition).toBeUndefined();
        expect(harness.runner.outboundSeq).toBe(5);
        expect(harness.runner.pendingCard?.decisionId).toBe(decB);
        const liveAdapterRef =
          harness.runner.adapter.getPendingCardStatePatch?.(
            harness.runner.pendingCard!,
          )?.active_card_ref as Record<string, unknown> | undefined;
        expect(liveAdapterRef?.decisionId).toBe(decB);
        expect(liveAdapterRef?.messageId).toBe(msgB);

        emitDiscordApprovalClick(harness.sock, 2, "ix_r17_p1_2a_b", msgB, decB);
        await vi.waitFor(() => {
          expect(harness.cardActions.length).toBeGreaterThanOrEqual(1);
        });
        expect(harness.cardActions.every((a) => a.decisionId === decB)).toBe(
          true,
        );
        expect(harness.strippedUrls.some((u) => u.includes(msgB))).toBe(false);
      } finally {
        await harness.stop();
      }
    }

    // Path 2: Direct same-armed-key recovery when runner.pendingCard was ALREADY
    // overwritten by proven-superseded old Card A (e.g. external readback/reconcile).
    {
      const bindingId = "imc_r17_p1_2a_direct";
      const refB = {
        tag: channelCardDecisionTag(decB),
        decisionId: decB,
        kind: "approval",
        version: 1,
        messageId: msgB,
      };
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 4,
        roomEpoch: 1,
        pendingCard: structuredClone(
          cardA as unknown as Record<string, unknown>,
        ),
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refA },
      });
      let discordPostCount = 0;
      const harness = await startDiscordRunnerForCardInteractionCheck({
        bindingId,
        dbInitial: db,
        onPost: async () => {
          discordPostCount += 1;
          return Response.json({ id: "dc_dup_must_not_happen" });
        },
        runnerOverrides: {
          pendingCard: structuredClone(cardA),
          initialActiveCardRef: structuredClone(refA),
          armedCardProgressKey: `room_R1:5:${decB}:1`,
          pendingCardTransition: {
            roomId: "room_R1",
            roomSeq: 5,
            decisionId: decB,
            version: 1,
            cardKind: "approval",
            supersededCardId: decA,
          },
          outboundProgress: {
            roomId: "room_R1",
            roomSeq: 5,
            sentChunks: 0,
            cardSent: true,
            cardPersisted: false,
            cardStatePatch: { active_card_ref: refB },
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
        },
      });
      try {
        const ok = await deliverChannelEvent(
          harness.runner,
          makeApprovalCardEvent(5, decB),
          {
            teamHub: makeStrictTeamHub(bindingId, db),
            logger: silentLogger(),
            setTypingBestEffort: () => {},
          },
          "room_R1",
        );
        expect(ok).toBe(true);
        expect(discordPostCount).toBe(0);
        expect(db.roomSeq).toBe(5);
        expect(db.pendingCard?.decisionId).toBe(decB);
        const persistedRef = db.adapterState.active_card_ref as
          | Record<string, unknown>
          | undefined;
        expect(persistedRef?.decisionId).toBe(decB);
        expect(persistedRef?.messageId).toBe(msgB);
        expect(harness.runner.pendingCard?.decisionId).toBe(decB);
        const liveDirectRef = harness.runner.adapter.getPendingCardStatePatch?.(
          harness.runner.pendingCard!,
        )?.active_card_ref as Record<string, unknown> | undefined;
        expect(liveDirectRef?.decisionId).toBe(decB);
        expect(liveDirectRef?.messageId).toBe(msgB);

        emitDiscordApprovalClick(
          harness.sock,
          2,
          "ix_r17_p1_2a_direct_b",
          msgB,
          decB,
        );
        await vi.waitFor(() => {
          expect(harness.cardActions.length).toBeGreaterThanOrEqual(1);
        });
        expect(harness.cardActions.every((a) => a.decisionId === decB)).toBe(
          true,
        );
        expect(harness.strippedUrls.some((u) => u.includes(msgB))).toBe(false);
      } finally {
        await harness.stop();
      }
    }
  });

  it("R17-P1-2b: same-process post_2xx_checkpoint replay NEVER overwrites a genuinely newer Card C (full or ref-only) or an advanced question step Q2 with stale Card B", async () => {
    const decA = "dec_r17_p1_2b_old_a";
    const msgA = "dc_msg_r17_p1_2b_a";
    const decB = "dec_r17_p1_2b_b";
    const msgB = "dc_msg_r17_p1_2b_b";
    const decC = "dec_r17_p1_2b_newer_c";
    const msgC = "dc_msg_r17_p1_2b_c";
    const { card: cardA, ref: refA } = makeApprovalCardAndRef(
      decA,
      "Old Card A",
      msgA,
    );
    const { card: cardC, ref: refC } = makeApprovalCardAndRef(
      decC,
      "Genuinely Newer Card C",
      msgC,
    );

    // Path 1: Genuinely newer Card C (full and ref-only) written before checkpoint replay
    for (const mode of ["full_card_c", "ref_only_c"] as const) {
      const bindingId = `imc_r17_p1_2b_${mode}`;
      const { filePath } = makeTempLedgerPath(`r17-p1-2b-${mode}.json`);
      const ledger = createLedger(filePath);
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 4,
        roomEpoch: 1,
        pendingCard: structuredClone(
          cardA as unknown as Record<string, unknown>,
        ),
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refA },
      });

      let discordPostCount = 0;
      const harness = await startDiscordRunnerForCardInteractionCheck({
        bindingId,
        dbInitial: db,
        onPost: async () => {
          discordPostCount += 1;
          return Response.json({ id: msgB });
        },
        runnerOverrides: {
          pendingCard: structuredClone(cardA),
          initialActiveCardRef: structuredClone(refA),
          initialOutboundSynced: true,
        },
      });
      try {
        let remainingFinalPutFailures = 2;
        const teamHub = makeStrictTeamHub(bindingId, db, {
          reportStatusDetailed: async (_id, report) => {
            if (
              report.outbound_room_seq === 5 &&
              report.pending_card &&
              remainingFinalPutFailures > 0
            ) {
              remainingFinalPutFailures -= 1;
              return { ok: false, reason: "uncertain", status: 503 };
            }
            return applyStrictCardIntentCas(db, report);
          },
        });
        const deliveryCtx = {
          teamHub,
          logger: silentLogger(),
          setTypingBestEffort: () => {},
          intentLedger: ledger,
        };
        const eventB = makeApprovalCardEvent(5, decB);

        const firstOk = await deliverChannelEvent(
          harness.runner,
          eventB,
          deliveryCtx,
          "room_R1",
        );
        expect(firstOk).toBe(false);
        expect(discordPostCount).toBe(1);
        expect(ledger.hasPendingForBinding(bindingId)).toBe(true);

        // Concurrently, TeamHub DB now holds genuinely newer Card C (full or ref-only).
        db.pendingCard =
          mode === "full_card_c"
            ? structuredClone(cardC as unknown as Record<string, unknown>)
            : undefined;
        db.adapterState = {
          ...db.adapterState,
          active_card_ref: structuredClone(refC),
        };

        const secondOk = await deliverChannelEvent(
          harness.runner,
          eventB,
          deliveryCtx,
          "room_R1",
        );
        expect(secondOk).toBe(true);
        expect(discordPostCount).toBe(1);
        expect(db.roomSeq).toBe(5);
        if (mode === "full_card_c") {
          expect(db.pendingCard?.decisionId).toBe(decC);
          expect(harness.runner.pendingCard?.decisionId).toBe(decC);
        } else {
          expect(db.pendingCard).toBeUndefined();
          expect(harness.runner.pendingCard).toBeUndefined();
        }
        expect(db.adapterState.active_card_ref).toEqual(refC);
        expect(harness.runner.initialActiveCardRef).toEqual(refC);

        emitDiscordApprovalClick(
          harness.sock,
          2,
          `ix_r17_p1_2b_${mode}`,
          msgC,
          decC,
        );
        await vi.waitFor(() => {
          expect(harness.cardActions.length).toBeGreaterThanOrEqual(1);
        });
        expect(harness.cardActions.every((a) => a.decisionId === decC)).toBe(
          true,
        );
        expect(harness.strippedUrls.some((u) => u.includes(msgC))).toBe(false);
      } finally {
        await harness.stop();
      }
    }

    // Path 2: Multi-question Card B advanced to Q2 in DB before Q1 checkpoint replay
    {
      const bindingId = "imc_r17_p1_2b_q2";
      const decQ = "dec_r17_p1_2b_question";
      const msgQ1 = "dc_msg_r17_p1_2b_q1";
      const msgQ2 = "dc_msg_r17_p1_2b_q2";
      const { card: cardQ2, ref: refQ2 } = makeQuestionCardStepAndRef(
        decQ,
        1,
        msgQ2,
      );
      const { filePath } = makeTempLedgerPath("r17-p1-2b-q2.json");
      const ledger = createLedger(filePath);
      const db = createStrictDb({
        roomId: "room_R1",
        roomSeq: 4,
        roomEpoch: 1,
        pendingCard: structuredClone(
          cardA as unknown as Record<string, unknown>,
        ),
        adapterState: { dm_channel_id: DM_CHANNEL_ID, active_card_ref: refA },
      });

      let discordPostCount = 0;
      const harness = await startDiscordRunnerForCardInteractionCheck({
        bindingId,
        dbInitial: db,
        onPost: async () => {
          discordPostCount += 1;
          return Response.json({ id: msgQ1 });
        },
        runnerOverrides: {
          pendingCard: structuredClone(cardA),
          initialActiveCardRef: structuredClone(refA),
          initialOutboundSynced: true,
        },
      });
      try {
        let remainingFinalPutFailures = 2;
        const teamHub = makeStrictTeamHub(bindingId, db, {
          reportStatusDetailed: async (_id, report) => {
            if (
              report.outbound_room_seq === 5 &&
              report.pending_card &&
              remainingFinalPutFailures > 0
            ) {
              remainingFinalPutFailures -= 1;
              return { ok: false, reason: "uncertain", status: 503 };
            }
            return applyStrictCardIntentCas(db, report);
          },
        });
        const deliveryCtx = {
          teamHub,
          logger: silentLogger(),
          setTypingBestEffort: () => {},
          intentLedger: ledger,
        };
        const eventQ1 = makeQuestionCardEvent(5, decQ);

        const firstOk = await deliverChannelEvent(
          harness.runner,
          eventQ1,
          deliveryCtx,
          "room_R1",
        );
        expect(firstOk).toBe(false);
        expect(discordPostCount).toBe(1);
        expect(ledger.hasPendingForBinding(bindingId)).toBe(true);

        // Question card advanced to Q2 in TeamHub DB before checkpoint replay.
        db.pendingCard = structuredClone(
          cardQ2 as unknown as Record<string, unknown>,
        );
        db.adapterState = {
          ...db.adapterState,
          active_card_ref: structuredClone(refQ2),
        };

        const secondOk = await deliverChannelEvent(
          harness.runner,
          eventQ1,
          deliveryCtx,
          "room_R1",
        );
        expect(secondOk).toBe(true);
        expect(discordPostCount).toBe(1);
        expect(db.roomSeq).toBe(5);
        expect(db.pendingCard?.decisionId).toBe(decQ);
        expect(db.pendingCard?.currentIndex).toBe(1);
        const persistedRef = db.adapterState.active_card_ref as
          | Record<string, unknown>
          | undefined;
        expect(persistedRef?.decisionId).toBe(decQ);
        expect(persistedRef?.stepIndex).toBe(1);
        expect(persistedRef?.messageId).toBe(msgQ2);
        expect(harness.runner.pendingCard?.kind).toBe("question");
        if (harness.runner.pendingCard?.kind === "question") {
          expect(harness.runner.pendingCard.currentIndex).toBe(1);
        }
        expect(harness.runner.initialActiveCardRef?.messageId).toBe(msgQ2);
      } finally {
        await harness.stop();
      }
    }
  });
});
