import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import { parseAnyMessageId, parseChannelPersistedCardRef } from "./card-ref.js";
import {
  applyCommittedRoomTransition,
  cardRefMatchesPendingCard,
  extractActiveCardRef,
  isRunnerActive,
  parseOutboundEventProgress,
  pruneSupersededSameRoomOutboundProgress,
  type OutboundEventProgress,
  type OutboundRunnerState,
} from "./outbound-delivery-helpers.js";
import {
  findSupersedingQuestionDeliveryWal,
  parsePendingCardState,
  parsePendingCardTransition,
  parsePendingQuestionDeliveryProgress,
  readPendingCardOriginMeta,
  type PendingQuestionDeliveryProgress,
  type QuestionDeliveryWalTarget,
} from "./pending-card-codec.js";
import {
  isPendingCardSuperseded,
  isPendingCardSupersededByOutboundProgress,
  normalizeRoomEpoch,
} from "./supervisor-room-state.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelStatusReport,
  StatusReportOutcome,
} from "./teamhub-client.js";

export type QuestionWalReconcileResult =
  | "noop"
  | "committed"
  | "closed"
  | "error";

export interface QuestionCommitReconcileRunner extends OutboundRunnerState {
  pendingQuestionDelivery: PendingQuestionDeliveryProgress | undefined;
}

export interface QuestionCommitReconcileContext {
  readonly teamHub: ChannelsTeamHubClient;
  readonly logger: JsonLogger;
  readonly rememberHandledCard: (externalId: string) => void;
  readonly scheduleRetry?: (delayMs: number) => void;
}

export function resolveEffectiveSignal(
  runnerSignal: AbortSignal | undefined,
  callSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (runnerSignal && callSignal && runnerSignal !== callSignal) {
    return AbortSignal.any([runnerSignal, callSignal]);
  }
  return callSignal ?? runnerSignal;
}

export function resolveMatchingOutboundProgressForCard(
  runner: QuestionCommitReconcileRunner,
  card: PendingCardState,
): OutboundEventProgress | undefined {
  const progress = runner.outboundProgress;
  if (!progress) return undefined;
  const transitionMatches =
    runner.pendingCardTransition !== undefined &&
    runner.pendingCardTransition.decisionId === card.decisionId &&
    runner.pendingCardTransition.version === card.version &&
    runner.pendingCardTransition.roomId === progress.roomId &&
    runner.pendingCardTransition.roomSeq === progress.roomSeq;
  const armedKey = `${progress.roomId}:${String(progress.roomSeq)}:${card.decisionId}:${String(card.version)}`;
  if (transitionMatches || runner.armedCardProgressKey === armedKey) {
    return progress;
  }
  return undefined;
}

export function resolveCurrentCardRefPatch(
  runner: QuestionCommitReconcileRunner,
  card: PendingCardState,
): Record<string, unknown> | undefined {
  const livePatch = runner.adapter.getPendingCardStatePatch?.(card);
  if (
    livePatch &&
    cardRefMatchesPendingCard(extractActiveCardRef(livePatch), card)
  ) {
    return livePatch;
  }
  const progressRef = extractActiveCardRef(
    runner.outboundProgress?.cardStatePatch,
  );
  if (progressRef && cardRefMatchesPendingCard(progressRef, card)) {
    return { active_card_ref: progressRef };
  }
  return undefined;
}

export function buildRoomCasFields(
  runner: OutboundRunnerState,
  targetRoomId: string | undefined,
): {
  readonly fields: {
    readonly outbound_room_id?: string;
    readonly expected_outbound_room_id?: string;
    readonly expected_outbound_room_epoch?: number;
  };
  readonly switchingRoom: boolean;
  readonly committedEpoch: number | undefined;
} {
  const expectedEpoch = runner.outboundRoomEpoch;
  if (!targetRoomId) {
    return {
      fields:
        expectedEpoch !== undefined
          ? { expected_outbound_room_epoch: expectedEpoch }
          : {},
      switchingRoom: false,
      committedEpoch: expectedEpoch,
    };
  }
  const currentPersisted = runner.persistedOutboundRoomId ?? "";
  const switchingRoom =
    currentPersisted !== targetRoomId &&
    (!runner.roomId || runner.roomId === targetRoomId);
  const casEpoch = switchingRoom ? (expectedEpoch ?? 0) : expectedEpoch;
  const committedEpoch =
    casEpoch !== undefined
      ? switchingRoom
        ? casEpoch + 1
        : casEpoch
      : undefined;
  return {
    fields: {
      outbound_room_id: targetRoomId,
      expected_outbound_room_id: switchingRoom
        ? currentPersisted
        : targetRoomId,
      ...(casEpoch !== undefined
        ? { expected_outbound_room_epoch: casEpoch }
        : {}),
    },
    switchingRoom,
    committedEpoch,
  };
}

/**
 * Builds strict same-room CAS fields pinned to the originating room and epoch
 * captured before an async decision check or submit. Never synthesizes a
 * cross-room switch; returns `undefined` when the captured origin room already
 * differs from the captured persisted room.
 */
export function buildPinnedSameRoomCardClearCasFields(
  originRoomId: string | undefined,
  originPersistedRoomId: string | undefined,
  originRoomEpoch: number | undefined,
):
  | {
      readonly outbound_room_id?: string;
      readonly expected_outbound_room_id?: string;
      readonly expected_outbound_room_epoch?: number;
    }
  | undefined {
  const cleanOriginRoom = originRoomId?.trim() || undefined;
  const cleanPersistedRoom =
    originPersistedRoomId !== undefined
      ? originPersistedRoomId.trim()
      : undefined;
  if (
    cleanOriginRoom &&
    cleanPersistedRoom &&
    cleanOriginRoom !== cleanPersistedRoom
  ) {
    return undefined;
  }
  const pinnedRoom = cleanOriginRoom ?? (cleanPersistedRoom || undefined);
  return {
    ...(pinnedRoom
      ? cleanPersistedRoom === ""
        ? { expected_outbound_room_id: "" }
        : {
            outbound_room_id: pinnedRoom,
            expected_outbound_room_id: pinnedRoom,
          }
      : cleanPersistedRoom === ""
        ? { expected_outbound_room_id: "" }
        : {}),
    ...(originRoomEpoch !== undefined
      ? { expected_outbound_room_epoch: originRoomEpoch }
      : {}),
  };
}

export function buildQuestionWalCasFields(
  wal: Pick<
    PendingQuestionDeliveryProgress,
    "decisionId" | "sourceExternalId" | "stepIndex"
  >,
): {
  readonly expected_question_wal_decision_id: string;
  readonly expected_question_wal_source_external_id: string;
  readonly expected_question_wal_step_index: number;
} {
  return {
    expected_question_wal_decision_id: wal.decisionId,
    expected_question_wal_source_external_id: wal.sourceExternalId,
    expected_question_wal_step_index: wal.stepIndex,
  };
}

export function isOwnQuestionWalActive(
  runner: QuestionCommitReconcileRunner,
  wal: Pick<
    PendingQuestionDeliveryProgress,
    "decisionId" | "sourceExternalId" | "stepIndex"
  >,
): boolean {
  const cur = runner.pendingQuestionDelivery;
  return Boolean(
    cur &&
    cur.decisionId === wal.decisionId &&
    cur.sourceExternalId === wal.sourceExternalId &&
    cur.stepIndex === wal.stepIndex,
  );
}

export async function reportQuestionWalStatus(
  teamHub: ChannelsTeamHubClient,
  bindingId: string,
  report: InternalIMChannelStatusReport,
): Promise<StatusReportOutcome> {
  if (teamHub.reportStatusDetailed) {
    return teamHub.reportStatusDetailed(bindingId, report);
  }
  const ok = await teamHub.reportStatus(bindingId, report);
  return ok ? { ok: true } : { ok: false, reason: "uncertain", status: 0 };
}

export function isQuestionWalBlocked(
  runner: QuestionCommitReconcileRunner,
  target: QuestionDeliveryWalTarget,
): boolean {
  return (
    findSupersedingQuestionDeliveryWal(runner.pendingQuestionDelivery, target, {
      initialOutboundSynced: runner.initialOutboundSynced,
    }) !== undefined
  );
}

export function canMutateOwnQuestionWal(
  runner: QuestionCommitReconcileRunner,
  target: QuestionDeliveryWalTarget,
  allowUnset = false,
): boolean {
  if (isQuestionWalBlocked(runner, target)) return false;
  if (!runner.pendingQuestionDelivery) return allowUnset;
  return runner.pendingQuestionDelivery.decisionId === target.decisionId;
}

export function recordRoomCasSuccess(
  runner: OutboundRunnerState,
  targetRoomId: string | undefined,
  cas: {
    readonly switchingRoom: boolean;
    readonly committedEpoch: number | undefined;
  },
): void {
  if (!targetRoomId) return;
  if (cas.switchingRoom) {
    if (
      !applyCommittedRoomTransition(runner, targetRoomId, cas.committedEpoch)
    ) {
      return;
    }
  } else if (runner.persistedOutboundRoomId === undefined) {
    runner.persistedOutboundRoomId = targetRoomId;
  }
  if (cas.switchingRoom || !runner.roomId) {
    runner.roomId = targetRoomId;
  }
}

export function isWalSupersededByNewerState(
  runner: QuestionCommitReconcileRunner,
  wal: PendingQuestionDeliveryProgress,
  walRoomId: string | undefined,
): boolean {
  if (
    runner.pendingCardTransition &&
    runner.pendingCardTransition.decisionId !== wal.decisionId &&
    (!walRoomId || runner.pendingCardTransition.roomId === walRoomId)
  ) {
    if (
      wal.roomSeq === undefined ||
      runner.pendingCardTransition.roomSeq > wal.roomSeq
    ) {
      return true;
    }
  }
  const current = runner.pendingCard;
  if (current && current.decisionId !== wal.decisionId) {
    const currentOrigin = readPendingCardOriginMeta(current);
    if (
      wal.roomSeq === undefined &&
      currentOrigin.roomSeq !== undefined &&
      (!currentOrigin.roomId ||
        !walRoomId ||
        currentOrigin.roomId === walRoomId)
    ) {
      return true;
    }
    if (
      currentOrigin.roomSeq !== undefined &&
      wal.roomSeq !== undefined &&
      (!currentOrigin.roomId ||
        !walRoomId ||
        currentOrigin.roomId === walRoomId) &&
      currentOrigin.roomSeq > wal.roomSeq
    ) {
      return true;
    }
  }
  if (
    wal.nextState &&
    isPendingCardSupersededByOutboundProgress(runner, wal.nextState)
  ) {
    return true;
  }
  return false;
}

type AuthoritativeBindingReadResult =
  | { readonly status: "ok"; readonly binding: InternalIMChannelBinding }
  | { readonly status: "not_found" }
  | { readonly status: "error" };

async function readAuthoritativeBindingSnapshot(
  teamHub: ChannelsTeamHubClient,
  bindingId: string,
  signal?: AbortSignal,
): Promise<AuthoritativeBindingReadResult> {
  if (signal?.aborted) {
    return { status: "error" };
  }
  const snapshot = teamHub.listEnabledBindingsSnapshot
    ? await teamHub.listEnabledBindingsSnapshot(signal).catch(() => undefined)
    : await teamHub
        .listEnabledBindings(signal)
        .then((bindings) => (bindings ? { bindings } : undefined))
        .catch(() => undefined);
  if (!snapshot) {
    return { status: "error" };
  }
  const current = snapshot.bindings.find(
    (entry) => entry.id === bindingId && entry.enabled,
  );
  if (!current) {
    return { status: "not_found" };
  }
  return { status: "ok", binding: current };
}

function isSameWalIdentity(
  a: PendingQuestionDeliveryProgress | undefined,
  b: Pick<
    PendingQuestionDeliveryProgress,
    "decisionId" | "sourceExternalId" | "stepIndex"
  >,
): boolean {
  return Boolean(
    a &&
    a.decisionId === b.decisionId &&
    a.sourceExternalId === b.sourceExternalId &&
    a.stepIndex === b.stepIndex,
  );
}

/**
 * Reconciles a final question-step commit or WAL-CAS discrepancy (409 conflict
 * or uncertain transport/timeout failure where DB may already have committed)
 * by reading back the authoritative binding snapshot from TeamHub:
 * - If DB already committed Q2+ (WAL cleared & active card advanced), advances
 *   local `runner.pendingCard` and adapter card cache immediately so local state
 *   never deadlocks on Q1.
 * - If DB switched the room to a newer Card B, syncs local state to Card B
 *   without touching DB.
 * - If DB still holds our own WAL or read-back itself transiently failed,
 *   keeps reconciliation pending and schedules a retry.
 */
export async function reconcileQuestionCommitDiscrepancy(
  runner: QuestionCommitReconcileRunner,
  ctx: QuestionCommitReconcileContext,
  wal: PendingQuestionDeliveryProgress,
  walRoomId: string | undefined,
  failedOutcome: Extract<StatusReportOutcome, { readonly ok: false }>,
  effectiveSignal: AbortSignal | undefined,
): Promise<QuestionWalReconcileResult> {
  if (
    effectiveSignal?.aborted ||
    !isRunnerActive(runner, runner.roomId ? walRoomId : undefined)
  ) {
    return "error";
  }
  if (
    failedOutcome.reason === "not_found" ||
    failedOutcome.reason === "invalid"
  ) {
    return "noop";
  }

  const readRes = await readAuthoritativeBindingSnapshot(
    ctx.teamHub,
    runner.bindingId,
    effectiveSignal,
  );
  if (
    effectiveSignal?.aborted ||
    !isRunnerActive(runner, runner.roomId ? walRoomId : undefined)
  ) {
    return "error";
  }
  if (readRes.status === "error") {
    ctx.scheduleRetry?.(250);
    return "error";
  }
  if (readRes.status === "not_found") {
    if (failedOutcome.reason === "conflict") {
      return "noop";
    }
    ctx.scheduleRetry?.(250);
    return "error";
  }

  const binding = readRes.binding;
  const dbEpoch = normalizeRoomEpoch(binding.outbound_room_epoch);
  if (
    dbEpoch !== undefined &&
    runner.outboundRoomEpoch !== undefined &&
    dbEpoch < runner.outboundRoomEpoch
  ) {
    ctx.scheduleRetry?.(250);
    return "error";
  }

  // If local runner already moved off this WAL while the read-back was in
  // flight, never clobber the newer local state with an older snapshot.
  if (!isSameWalIdentity(runner.pendingQuestionDelivery, wal)) {
    if (
      runner.pendingCard?.kind === "question" &&
      runner.pendingCard.decisionId === wal.decisionId &&
      (runner.pendingCard.version > wal.version ||
        (runner.pendingCard.version === wal.version &&
          runner.pendingCard.currentIndex >= wal.stepIndex))
    ) {
      return "committed";
    }
    return "noop";
  }

  const dbRoomId =
    binding.another_me_room_id?.trim() ||
    binding.outbound_room_id?.trim() ||
    undefined;
  const dbPersistedRoomId = binding.outbound_room_id?.trim() || undefined;
  const prevEpoch = runner.outboundRoomEpoch;
  if (dbPersistedRoomId && dbEpoch !== undefined) {
    if (!applyCommittedRoomTransition(runner, dbPersistedRoomId, dbEpoch)) {
      ctx.scheduleRetry?.(250);
      return "error";
    }
  }

  const dbPendingCard = parsePendingCardState(binding.pending_card);
  const dbWal = parsePendingQuestionDeliveryProgress(
    binding.adapter_state?.pending_question_delivery,
  );
  const dbTransition = parsePendingCardTransition(
    binding.adapter_state?.pending_card_transition,
  );
  const dbProgress = parseOutboundEventProgress(
    binding.adapter_state?.outbound_progress,
  );
  const dbActiveCardRef =
    parseChannelPersistedCardRef(
      binding.adapter_state?.active_card_ref,
      parseAnyMessageId,
    ) !== undefined
      ? (binding.adapter_state?.active_card_ref as Record<string, unknown>)
      : undefined;

  const effectiveWalRoomId = walRoomId ?? runner.roomId;
  const switchedToOtherRoom = Boolean(
    (dbRoomId && effectiveWalRoomId && dbRoomId !== effectiveWalRoomId) ||
    (dbEpoch !== undefined &&
      prevEpoch !== undefined &&
      dbEpoch > prevEpoch &&
      dbPersistedRoomId &&
      effectiveWalRoomId &&
      dbPersistedRoomId !== effectiveWalRoomId),
  );
  if (switchedToOtherRoom) {
    const nextRoomId = dbRoomId ?? dbPersistedRoomId;
    const hasMatchingPersistedWatermark =
      Boolean(nextRoomId) && dbPersistedRoomId === nextRoomId;
    runner.roomId = nextRoomId;
    runner.outboundSeq = hasMatchingPersistedWatermark
      ? binding.outbound_room_seq
      : 0;
    runner.outboundProgress =
      dbProgress && nextRoomId && dbProgress.roomId === nextRoomId
        ? dbProgress
        : undefined;
    runner.armedCardProgressKey = undefined;
    runner.pendingCardTransition =
      dbTransition && nextRoomId && dbTransition.roomId === nextRoomId
        ? dbTransition
        : undefined;
    runner.pendingQuestionDelivery =
      dbWal && nextRoomId && dbWal.roomId === nextRoomId ? dbWal : undefined;
    runner.initialActiveCardRef = hasMatchingPersistedWatermark
      ? dbActiveCardRef
      : undefined;
    runner.initialOutboundSynced = false;
    runner.pendingCard = hasMatchingPersistedWatermark
      ? dbPendingCard
      : undefined;
    runner.anotherMeActorId = binding.another_me_actor_id;
    runner.humanActorId = binding.human_actor_id;
    const activeNewCard =
      runner.pendingCard && !isPendingCardSuperseded(runner, runner.pendingCard)
        ? runner.pendingCard
        : undefined;
    if (activeNewCard) {
      runner.adapter.syncAdapterCardState?.(binding.adapter_state);
      runner.adapter.syncPendingCard?.(activeNewCard);
    } else {
      runner.adapter.syncPendingCard?.(undefined);
    }
    return "noop";
  }

  if (
    typeof binding.outbound_room_seq === "number" &&
    binding.outbound_room_seq > runner.outboundSeq &&
    (!runner.roomId || !dbRoomId || dbRoomId === runner.roomId)
  ) {
    runner.outboundSeq = binding.outbound_room_seq;
  }

  const dbWalMatchesOwn = isSameWalIdentity(dbWal, wal);
  const dbCommittedQuestionCard =
    dbPendingCard?.kind === "question" &&
    dbPendingCard.decisionId === wal.decisionId &&
    (dbPendingCard.version > wal.version ||
      (dbPendingCard.version === wal.version &&
        dbPendingCard.currentIndex >= wal.stepIndex))
      ? dbPendingCard
      : undefined;
  if (dbCommittedQuestionCard) {
    const localMovedToOtherCard = Boolean(
      runner.pendingCard && runner.pendingCard.decisionId !== wal.decisionId,
    );
    if (!localMovedToOtherCard) {
      pruneSupersededSameRoomOutboundProgress(runner, {
        roomId: effectiveWalRoomId,
        coveredSeq: Math.max(
          runner.outboundSeq,
          binding.outbound_room_seq ?? 0,
        ),
        nextCard: dbCommittedQuestionCard,
        dbProgress,
      });
      runner.initialActiveCardRef = dbActiveCardRef;
      runner.adapter.syncAdapterCardState?.(binding.adapter_state);
      runner.pendingCard = dbCommittedQuestionCard;
      runner.adapter.syncPendingCard?.(dbCommittedQuestionCard);
    }
    if (!dbWalMatchesOwn) {
      runner.pendingQuestionDelivery =
        dbWal && (!dbWal.roomId || !walRoomId || dbWal.roomId === walRoomId)
          ? dbWal
          : undefined;
      ctx.rememberHandledCard(wal.sourceExternalId);
      ctx.logger.log("info", "channels.question_commit_synced_from_snapshot", {
        binding_id: runner.bindingId,
        decision_id: wal.decisionId,
        step_index: dbCommittedQuestionCard.currentIndex,
        trigger: failedOutcome.reason,
      });
      return "committed";
    }
    ctx.scheduleRetry?.(250);
    return "error";
  }

  const dbSwitchedToOtherCard = Boolean(
    !dbWalMatchesOwn &&
    ((dbPendingCard && dbPendingCard.decisionId !== wal.decisionId) ||
      (dbWal && dbWal.decisionId !== wal.decisionId)),
  );
  if (dbSwitchedToOtherCard) {
    const dbCardOrigin = readPendingCardOriginMeta(dbPendingCard);
    const coveredSeq = Math.max(
      runner.outboundSeq,
      typeof binding.outbound_room_seq === "number"
        ? binding.outbound_room_seq
        : 0,
      dbCardOrigin.roomSeq !== undefined &&
        (!dbCardOrigin.roomId ||
          !effectiveWalRoomId ||
          dbCardOrigin.roomId === effectiveWalRoomId)
        ? dbCardOrigin.roomSeq
        : 0,
      dbWal?.roomSeq !== undefined &&
        (!dbWal.roomId ||
          !effectiveWalRoomId ||
          dbWal.roomId === effectiveWalRoomId)
        ? dbWal.roomSeq
        : 0,
    );
    // Clear Card A's proven-superseded local WAL, transition, cardSent progress,
    // and armed key BEFORE checking whether dbPendingCard is superseded so
    // stale local A state can never block syncing DB's authoritative Card B.
    runner.pendingQuestionDelivery =
      dbWal &&
      dbWal.decisionId !== wal.decisionId &&
      (!dbWal.roomId || !walRoomId || dbWal.roomId === walRoomId)
        ? dbWal
        : undefined;
    if (dbTransition && (!walRoomId || dbTransition.roomId === walRoomId)) {
      runner.pendingCardTransition = dbTransition;
    } else if (
      runner.pendingCardTransition &&
      (runner.pendingCardTransition.decisionId === wal.decisionId ||
        ((!effectiveWalRoomId ||
          runner.pendingCardTransition.roomId === effectiveWalRoomId) &&
          runner.pendingCardTransition.roomSeq <= coveredSeq &&
          runner.pendingCardTransition.decisionId !==
            dbPendingCard?.decisionId))
    ) {
      runner.pendingCardTransition = undefined;
    }
    pruneSupersededSameRoomOutboundProgress(runner, {
      roomId: effectiveWalRoomId,
      coveredSeq,
      supersededDecisionId: wal.decisionId,
      supersededRoomSeq: wal.roomSeq,
      nextCard: dbPendingCard,
      dbProgress,
    });
    if (dbPendingCard && !isPendingCardSuperseded(runner, dbPendingCard)) {
      runner.initialActiveCardRef = dbActiveCardRef;
      runner.adapter.syncAdapterCardState?.(binding.adapter_state);
      runner.pendingCard = dbPendingCard;
      runner.adapter.syncPendingCard?.(dbPendingCard);
    } else if (
      !dbPendingCard &&
      runner.pendingCard?.decisionId === wal.decisionId
    ) {
      runner.initialActiveCardRef = undefined;
      runner.pendingCard = undefined;
      runner.adapter.syncPendingCard?.(undefined);
    }
    return "noop";
  }

  if (dbWalMatchesOwn) {
    ctx.scheduleRetry?.(250);
    return "error";
  }

  // On an uncertain transport/5xx failure (not an authoritative 409 CAS
  // rejection), ONLY an authoritative DB proof of Q2+ or a newer Card B above
  // may settle our in-memory `sent_question` WAL; otherwise keep the WAL and
  // retry so a lagging snapshot or transient 5xx never drops a delivered Q2.
  if (failedOutcome.reason !== "conflict") {
    ctx.scheduleRetry?.(250);
    return "error";
  }

  if (!dbPendingCard) {
    runner.pendingQuestionDelivery = undefined;
    if (runner.pendingCard?.decisionId === wal.decisionId) {
      runner.initialActiveCardRef = undefined;
      runner.pendingCard = undefined;
      runner.adapter.syncPendingCard?.(undefined);
    }
    if (dbTransition && (!walRoomId || dbTransition.roomId === walRoomId)) {
      runner.pendingCardTransition = dbTransition;
    } else if (runner.pendingCardTransition?.decisionId === wal.decisionId) {
      runner.pendingCardTransition = undefined;
    }
    pruneSupersededSameRoomOutboundProgress(runner, {
      roomId: effectiveWalRoomId,
      coveredSeq: Math.max(runner.outboundSeq, binding.outbound_room_seq ?? 0),
      supersededDecisionId: wal.decisionId,
      supersededRoomSeq: wal.roomSeq,
      dbProgress,
    });
    return "closed";
  }

  runner.pendingQuestionDelivery =
    dbWal && (!dbWal.roomId || !walRoomId || dbWal.roomId === walRoomId)
      ? dbWal
      : undefined;
  return "noop";
}
