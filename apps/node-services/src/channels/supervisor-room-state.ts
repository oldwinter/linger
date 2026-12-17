import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import type { ChannelAdapter } from "./adapter.js";
import {
  applyCommittedRoomTransition,
  buildAdapterStatusReport,
  cardRefMatchesPendingCard,
  extractActiveCardRef,
  isRateLimitErrorCode,
  isSamePendingCardStep,
  parseOutboundEventProgress,
  pruneSupersededSameRoomOutboundProgress,
  rememberBoundedSetEntry,
  sameRoomCasFields,
  type OutboundEventProgress,
  type OutboundInFlightIntent,
  type OutboundRunnerState,
} from "./outbound-delivery-helpers.js";
import {
  extractActiveDbIntentFromBinding,
  syncAuthoritativeBindingCooldown,
  type ForeignOutboundIntentWatch,
  type OutboundIntentRecoveryLedger,
  type PendingOutboundIntentSettlement,
} from "./outbound-intent-ledger.js";
import {
  hasAdvancedQuestionDeliveryForCard,
  isPendingCardAlreadyAdvanced,
  parsePendingCardState,
  parsePendingCardTransition,
  parsePendingQuestionDeliveryProgress,
  readPendingCardOriginMeta,
  resolveBindingBotKey,
  resolveInitialBindingRoomState,
  serializePendingQuestionDeliveryProgress,
  type PendingCardTransition,
  type PendingQuestionDeliveryProgress,
} from "./pending-card-codec.js";
import {
  parseAnyMessageId,
  parseChannelPersistedCardRef,
  sameChannelMessageId,
} from "./card-ref.js";
import {
  isPendingCardNewerThanEventSeq,
  isPendingCardSuperseded,
  shouldClearSupersededPendingCardAtWatermark,
  syncRunnerAdapterCardSnapshot,
} from "./supervisor-card-state.js";
import type {
  EnabledBindingsSnapshot,
  InternalIMChannelBinding,
  InternalIMChannelStatusReport,
} from "./teamhub-client.js";

export {
  buildCardActionDeferralProbe,
  buildExpectedCardTarget,
  checkCardActionTargetState,
  detectSupersededCardActionBlock,
  findSupersedingQuestionWalForCard,
  hasMatchingUnhydratedActiveCardRef,
  hasPendingZeroSendWalCleanup,
  hasRecoverableQuestionWal,
  hasRecoverableSentQuestionWal,
  hasResumableDispatchingQuestionWal,
  hasUncommittedQuestionDelivery,
  isPendingCardNewerThanEventSeq,
  isPendingCardSuperseded,
  isPendingCardSupersededByOutboundProgress,
  isRunnerOutboundCardSettled,
  isTipEventCardPersisted,
  parseRunnerPersistedCardRef,
  resolveQuestionDeliveryTargetForRunner,
  shouldClearSupersededPendingCardAtWatermark,
  shouldDeferRunnerCardCallback,
  syncRunnerAdapterCardSnapshot,
  type WatermarkSupersededCardClear,
} from "./supervisor-card-state.js";

export interface HydratedRunnerRoomState {
  readonly roomId: string | undefined;
  readonly outboundSeq: number;
  readonly pendingCard: PendingCardState | undefined;
  readonly outboundProgress: OutboundEventProgress | undefined;
  readonly pendingCardTransition: PendingCardTransition | undefined;
  readonly pendingQuestionDelivery: PendingQuestionDeliveryProgress | undefined;
  readonly initialActiveCardRef: Record<string, unknown> | undefined;
}

/**
 * Hydrates initial per-room outbound state and room-scoped WALs for a runner,
 * preserving WALs tagged with the active room even while DB outbound_room_id
 * has not yet committed a cross-room switch.
 */
export function hydrateInitialRunnerRoomState(
  binding: InternalIMChannelBinding,
): HydratedRunnerRoomState {
  const initialRoomState = resolveInitialBindingRoomState(binding);
  const initialProgress = parseOutboundEventProgress(
    binding.adapter_state?.outbound_progress,
  );
  const initialCardTransition = parsePendingCardTransition(
    binding.adapter_state?.pending_card_transition,
  );
  const switchedFromPersistedOutbound = Boolean(
    binding.another_me_room_id &&
    binding.outbound_room_id &&
    binding.another_me_room_id !== binding.outbound_room_id,
  );
  const pendingCardOrigin = readPendingCardOriginMeta(
    initialRoomState.pendingCard,
  );
  const hydratedCardTransition =
    initialCardTransition &&
    initialCardTransition.roomId === initialRoomState.roomId &&
    (initialCardTransition.roomSeq > initialRoomState.outboundSeq ||
      (initialCardTransition.roomSeq === initialRoomState.outboundSeq &&
        initialRoomState.pendingCard !== undefined &&
        initialRoomState.pendingCard.decisionId !==
          initialCardTransition.decisionId))
      ? initialCardTransition
      : undefined;
  const rawQuestionDelivery = parsePendingQuestionDeliveryProgress(
    binding.adapter_state?.pending_question_delivery,
  );
  const questionDeliveryMatchesRoom = rawQuestionDelivery?.roomId
    ? !initialRoomState.roomId ||
      rawQuestionDelivery.roomId === initialRoomState.roomId
    : !switchedFromPersistedOutbound;
  const questionDeliveryAlreadyCommitted = Boolean(
    rawQuestionDelivery &&
    initialRoomState.pendingCard?.kind === "question" &&
    initialRoomState.pendingCard.decisionId ===
      rawQuestionDelivery.decisionId &&
    initialRoomState.pendingCard.version === rawQuestionDelivery.version &&
    initialRoomState.pendingCard.currentIndex >= rawQuestionDelivery.stepIndex,
  );
  const pendingCardStrictlyNewerThanWal = Boolean(
    initialRoomState.pendingCard &&
    rawQuestionDelivery &&
    initialRoomState.pendingCard.decisionId !==
      rawQuestionDelivery.decisionId &&
    rawQuestionDelivery.roomSeq !== undefined &&
    pendingCardOrigin.roomSeq !== undefined &&
    (!pendingCardOrigin.roomId ||
      pendingCardOrigin.roomId === initialRoomState.roomId) &&
    pendingCardOrigin.roomSeq > rawQuestionDelivery.roomSeq,
  );
  const pendingCardStrictlyOlderThanWal = Boolean(
    initialRoomState.pendingCard &&
    rawQuestionDelivery &&
    initialRoomState.pendingCard.decisionId !==
      rawQuestionDelivery.decisionId &&
    rawQuestionDelivery.roomSeq !== undefined &&
    pendingCardOrigin.roomSeq !== undefined &&
    (!pendingCardOrigin.roomId ||
      pendingCardOrigin.roomId === initialRoomState.roomId) &&
    pendingCardOrigin.roomSeq < rawQuestionDelivery.roomSeq,
  );
  const hasUnpersistedMatchingProgress = Boolean(
    initialProgress &&
    rawQuestionDelivery &&
    initialProgress.roomId === initialRoomState.roomId &&
    rawQuestionDelivery.roomSeq !== undefined &&
    rawQuestionDelivery.roomSeq === initialProgress.roomSeq &&
    (initialProgress.roomSeq > initialRoomState.outboundSeq ||
      !initialProgress.cardPersisted),
  );
  const walAtOrAboveWatermark = Boolean(
    rawQuestionDelivery &&
    rawQuestionDelivery.roomId === initialRoomState.roomId &&
    rawQuestionDelivery.roomSeq !== undefined &&
    rawQuestionDelivery.roomSeq >= initialRoomState.outboundSeq,
  );
  // Cold-start WAL preservation invariant: never drop an equal-watermark
  // (`roomSeq === outboundSeq`) or unpersisted-card (`cardPersisted === false`)
  // question WAL while an earlier pending_card has not been cleared/replaced.
  const questionDeliveryMatchesCardOrTransition = Boolean(
    rawQuestionDelivery &&
    questionDeliveryMatchesRoom &&
    !questionDeliveryAlreadyCommitted &&
    !pendingCardStrictlyNewerThanWal &&
    ((initialRoomState.pendingCard?.kind === "question" &&
      rawQuestionDelivery.decisionId ===
        initialRoomState.pendingCard.decisionId &&
      rawQuestionDelivery.version === initialRoomState.pendingCard.version) ||
      (hydratedCardTransition &&
        rawQuestionDelivery.decisionId === hydratedCardTransition.decisionId &&
        rawQuestionDelivery.version === hydratedCardTransition.version) ||
      hasUnpersistedMatchingProgress ||
      walAtOrAboveWatermark ||
      pendingCardStrictlyOlderThanWal ||
      (!initialRoomState.pendingCard &&
        (rawQuestionDelivery.phase === "dispatching_question" ||
          (rawQuestionDelivery.phase === "sent_question" &&
            rawQuestionDelivery.roomId === initialRoomState.roomId)))),
  );
  const isResumableQuestionWal = Boolean(
    rawQuestionDelivery &&
    rawQuestionDelivery.phase === "dispatching_question" &&
    !rawQuestionDelivery.cardSent &&
    !rawQuestionDelivery.ambiguousDelivery &&
    rawQuestionDelivery.inFlightChunk === undefined &&
    rawQuestionDelivery.sentChunks >= 0 &&
    rawQuestionDelivery.resumePending === true &&
    rawQuestionDelivery.nextState !== undefined &&
    rawQuestionDelivery.nextPrompt !== undefined,
  );
  const hydratedQuestionDelivery =
    rawQuestionDelivery && questionDeliveryMatchesCardOrTransition
      ? rawQuestionDelivery.phase === "dispatching_question" &&
        !rawQuestionDelivery.cardSent &&
        !rawQuestionDelivery.ambiguousDelivery &&
        !isResumableQuestionWal
        ? { ...rawQuestionDelivery, uncertainRestart: true }
        : rawQuestionDelivery
      : undefined;

  const hydratedInitialActiveCardRef =
    !switchedFromPersistedOutbound &&
    parseChannelPersistedCardRef(
      binding.adapter_state?.active_card_ref,
      parseAnyMessageId,
    ) !== undefined
      ? (binding.adapter_state?.active_card_ref as Record<string, unknown>)
      : undefined;

  return {
    roomId: initialRoomState.roomId,
    outboundSeq: initialRoomState.outboundSeq,
    pendingCard: initialRoomState.pendingCard,
    outboundProgress:
      initialProgress && initialProgress.roomId === initialRoomState.roomId
        ? initialProgress
        : undefined,
    pendingCardTransition: hydratedCardTransition,
    pendingQuestionDelivery: hydratedQuestionDelivery,
    initialActiveCardRef: hydratedInitialActiveCardRef,
  };
}

export interface HydratedRunnerStartupState extends HydratedRunnerRoomState {
  readonly initialRoomEpoch: number | undefined;
  readonly foreignIntentWatch: ForeignOutboundIntentWatch | undefined;
  readonly activeOutboundRateLimitErrorCode: string | undefined;
  readonly activeOutboundRateLimitCooldownUntil: string | undefined;
}

/**
 * Hydrates initial room, epoch, cooldown, and foreign-intent watch state for a
 * newly started runner, syncing any authoritative cooldown deadline into the
 * adapter and keeping foreign `inFlightIntent` entries out of `outboundProgress`.
 */
export function hydrateInitialRunnerStartupState(
  binding: InternalIMChannelBinding,
  adapter: Pick<ChannelAdapter, "syncRateLimitUntil">,
  foreignWatchEntry?: PendingOutboundIntentSettlement,
  ownedIntentVerified?: boolean,
): HydratedRunnerStartupState {
  const hydrated = hydrateInitialRunnerRoomState(binding);
  const initialRoomEpoch = normalizeRoomEpoch(binding.outbound_room_epoch);
  const unprovenLiveIntent =
    hydrated.outboundProgress?.inFlightIntent &&
    !hydrated.outboundProgress.ambiguousDelivery &&
    (foreignWatchEntry !== undefined || ownedIntentVerified === false)
      ? hydrated.outboundProgress.inFlightIntent
      : undefined;
  const outboundProgress = unprovenLiveIntent
    ? undefined
    : hydrated.outboundProgress;
  const activeOutboundRateLimitErrorCode =
    binding.runtime_status === "cooldown" &&
    isRateLimitErrorCode(binding.runtime_error_code)
      ? binding.runtime_error_code
      : undefined;
  const activeOutboundRateLimitCooldownUntil =
    activeOutboundRateLimitErrorCode &&
    typeof binding.cooldown_until === "string"
      ? binding.cooldown_until
      : undefined;
  if (activeOutboundRateLimitCooldownUntil) {
    const untilMs = Date.parse(activeOutboundRateLimitCooldownUntil);
    if (Number.isFinite(untilMs)) {
      adapter.syncRateLimitUntil?.(untilMs);
    }
  }
  const foreignIntentWatch: ForeignOutboundIntentWatch | undefined =
    foreignWatchEntry
      ? {
          ...(foreignWatchEntry.state === "foreign_intent_watch" &&
          foreignWatchEntry.foreignIntentId
            ? { intentId: foreignWatchEntry.foreignIntentId }
            : {}),
          ...(foreignWatchEntry.state === "needs_readback"
            ? {
                pendingReadback: true,
                ...(foreignWatchEntry.intentId
                  ? { conflictedIntentId: foreignWatchEntry.intentId }
                  : {}),
              }
            : {}),
          roomId: foreignWatchEntry.roomId,
          roomSeq: foreignWatchEntry.roomSeq,
          ...(foreignWatchEntry.roomEpoch !== undefined
            ? { roomEpoch: foreignWatchEntry.roomEpoch }
            : {}),
        }
      : unprovenLiveIntent
        ? {
            ...(unprovenLiveIntent.intentId
              ? { intentId: unprovenLiveIntent.intentId }
              : {}),
            roomId: unprovenLiveIntent.roomId,
            roomSeq: unprovenLiveIntent.roomSeq,
            ...(initialRoomEpoch !== undefined
              ? { roomEpoch: initialRoomEpoch }
              : unprovenLiveIntent.roomEpoch !== undefined
                ? { roomEpoch: unprovenLiveIntent.roomEpoch }
                : {}),
          }
        : undefined;
  return {
    ...hydrated,
    outboundProgress,
    initialRoomEpoch,
    foreignIntentWatch,
    activeOutboundRateLimitErrorCode,
    activeOutboundRateLimitCooldownUntil,
  };
}

/**
 * Reconciles startup intent ownership against `intentLedger` and hydrates the
 * runner's initial room, epoch, cooldown, and foreign-intent watch state.
 */
export function hydrateInitialRunnerStartupStateWithLedger(
  binding: InternalIMChannelBinding,
  adapter: Pick<ChannelAdapter, "syncRateLimitUntil">,
  intentLedger: Pick<
    OutboundIntentRecoveryLedger,
    "reconcileStartupBindingSnapshot" | "hasOwnedIntentProof"
  >,
): HydratedRunnerStartupState {
  const startupWatch = intentLedger.reconcileStartupBindingSnapshot(binding);
  const { dbEpoch: startupEpoch, activeIntent: startupLiveIntent } =
    extractActiveDbIntentFromBinding(binding);
  const ownedIntentVerified = startupLiveIntent
    ? intentLedger.hasOwnedIntentProof(
        binding.id,
        startupLiveIntent.intentId,
        startupLiveIntent.roomId,
        startupEpoch ?? startupLiveIntent.roomEpoch,
      )
    : undefined;
  return hydrateInitialRunnerStartupState(
    binding,
    adapter,
    startupWatch,
    ownedIntentVerified,
  );
}

export function normalizeRoomEpoch(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0
    ? raw
    : undefined;
}

export function hasConfirmedRoomEpoch(runner: OutboundRunnerState): boolean {
  return (
    runner.outboundRoomEpochConfirmed === true ||
    (typeof runner.outboundRoomEpoch === "number" &&
      Number.isSafeInteger(runner.outboundRoomEpoch) &&
      runner.outboundRoomEpoch > 0)
  );
}

export interface ConfirmedBindingEpoch {
  readonly epoch: number;
  readonly persistedRoomId?: string;
  readonly strictEpochRequired?: boolean;
}

/**
 * Records a monotonic confirmed room epoch for `bindingId` inside a bounded
 * LRU map so subsequent reconcile snapshots with missing or lower epochs can
 * never roll back or replace the binding's confirmed room state.
 */
export function recordConfirmedBindingEpochEntry(
  store: Map<string, ConfirmedBindingEpoch>,
  bindingId: string,
  epoch: number | undefined,
  persistedRoomId: string | undefined,
  maxEntries: number,
  strictEpochRequired = true,
): void {
  const normalizedEpoch = normalizeRoomEpoch(epoch);
  if (normalizedEpoch === undefined) return;
  const prev = store.get(bindingId);
  if (prev && normalizedEpoch < prev.epoch) {
    return;
  }
  const incomingPersistedRoom = persistedRoomId?.trim() || undefined;
  const sameEpochAlreadyRecorded = Boolean(
    prev && normalizedEpoch === prev.epoch && prev.persistedRoomId,
  );
  if (
    sameEpochAlreadyRecorded &&
    (prev!.strictEpochRequired === true || !strictEpochRequired)
  ) {
    return;
  }
  const nextPersistedRoom = sameEpochAlreadyRecorded
    ? prev!.persistedRoomId
    : incomingPersistedRoom;
  const nextStrict = prev?.strictEpochRequired === true || strictEpochRequired;
  store.delete(bindingId);
  store.set(bindingId, {
    epoch: normalizedEpoch,
    ...(nextPersistedRoom ? { persistedRoomId: nextPersistedRoom } : {}),
    strictEpochRequired: nextStrict,
  });
  while (store.size > maxEntries) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/**
 * Snapshot Epoch Gate for bindings without an active in-memory runner (e.g.
 * after a crash/pause): rejects any epoch-less or lower-epoch snapshot once an
 * authoritative room epoch has been confirmed for the same `binding.id`.
 */
export function shouldIgnoreBindingSnapshotForConfirmedEpoch(
  confirmed: ConfirmedBindingEpoch | undefined,
  next: InternalIMChannelBinding,
): boolean {
  if (!confirmed) return false;
  const incomingEpoch = normalizeRoomEpoch(next.outbound_room_epoch);
  const localPersistedRoom = confirmed.persistedRoomId?.trim() ?? "";
  const incomingPersistedRoom = next.outbound_room_id?.trim() ?? "";
  if (incomingEpoch === undefined) {
    if (confirmed.strictEpochRequired !== false) {
      return true;
    }
    const incomingTargetRoom = next.another_me_room_id?.trim() ?? "";
    if (
      localPersistedRoom !== "" &&
      ((incomingPersistedRoom !== "" &&
        incomingPersistedRoom !== localPersistedRoom) ||
        (incomingTargetRoom !== "" &&
          incomingTargetRoom !== localPersistedRoom))
    ) {
      return true;
    }
    return false;
  }
  if (incomingEpoch < confirmed.epoch) {
    return true;
  }
  if (incomingEpoch === confirmed.epoch) {
    if (
      localPersistedRoom !== "" &&
      incomingPersistedRoom !== localPersistedRoom
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when an incoming reconcile binding snapshot is strictly older
 * than (or attempts to roll back) the runner's locally confirmed room/epoch
 * state and must be discarded.
 */
export function shouldIgnoreReconcileBindingSnapshot(
  runner: OutboundRunnerState,
  next: InternalIMChannelBinding,
  confirmed?: ConfirmedBindingEpoch,
): boolean {
  if (
    confirmed &&
    shouldIgnoreBindingSnapshotForConfirmedEpoch(confirmed, next)
  ) {
    return true;
  }
  const incomingEpoch = normalizeRoomEpoch(next.outbound_room_epoch);
  const localEpoch = normalizeRoomEpoch(runner.outboundRoomEpoch);
  const localPersistedRoom = runner.persistedOutboundRoomId?.trim() ?? "";
  const incomingPersistedRoom = next.outbound_room_id?.trim() ?? "";
  const nextRoomId = next.another_me_room_id || next.outbound_room_id;
  if (incomingEpoch === undefined) {
    // Once this runner has confirmed an authoritative room epoch (either
    // observed from TeamHub or committed via a room transition), has a
    // room-switch CAS in flight, or has already moved away from its persisted
    // room, never allow an epoch-less snapshot to roll back or mutate state.
    if (hasConfirmedRoomEpoch(runner)) {
      return true;
    }
    if (runner.inFlightRoomSwitchTarget !== undefined) {
      return true;
    }
    if (
      localPersistedRoom !== "" &&
      runner.roomId &&
      runner.roomId !== localPersistedRoom &&
      nextRoomId === localPersistedRoom
    ) {
      return true;
    }
    return false;
  }
  if (localEpoch === undefined) {
    return false;
  }
  if (incomingEpoch < localEpoch) {
    return true;
  }
  if (incomingEpoch === localEpoch) {
    if (
      localPersistedRoom !== "" &&
      incomingPersistedRoom !== localPersistedRoom
    ) {
      return true;
    }
    if (
      localPersistedRoom !== "" &&
      runner.roomId &&
      runner.roomId !== localPersistedRoom &&
      nextRoomId === localPersistedRoom
    ) {
      return true;
    }
  }
  return false;
}

export function buildStaleBindingSnapshotLogFields(
  bindingId: string,
  localEpoch: number | undefined,
  localRoomId: string | undefined,
  next: InternalIMChannelBinding,
): Record<string, unknown> {
  const incomingRoomId = next.another_me_room_id || next.outbound_room_id;
  return {
    binding_id: bindingId,
    ...(localEpoch !== undefined ? { local_epoch: localEpoch } : {}),
    ...(next.outbound_room_epoch !== undefined
      ? { incoming_epoch: next.outbound_room_epoch }
      : {}),
    ...(localRoomId ? { local_room_id: localRoomId } : {}),
    ...(incomingRoomId ? { incoming_room_id: incomingRoomId } : {}),
  };
}

/**
 * Resets all room-scoped outbound/card/WAL state on a runner when switching
 * to a different Channel Room.
 */
export function resetRunnerRoomState(
  runner: OutboundRunnerState,
  newRoomId: string,
): void {
  runner.roomId = newRoomId;
  runner.outboundSeq = 0;
  runner.outboundProgress = undefined;
  runner.armedCardProgressKey = undefined;
  if (runner.foreignIntentWatch?.roomId !== newRoomId) {
    runner.foreignIntentWatch = undefined;
  }
  runner.pendingCardTransition = undefined;
  runner.pendingQuestionDelivery = undefined;
  runner.initialActiveCardRef = undefined;
  runner.initialOutboundSynced = false;
  runner.pendingCard = undefined;
  runner.adapter.syncPendingCard?.(undefined);
}

function watchMatchesRoomEpoch(
  watch:
    | {
        readonly roomId: string;
        readonly roomEpoch?: number | undefined;
      }
    | undefined,
  roomId: string | undefined,
  roomEpoch: number | undefined,
): boolean {
  return Boolean(
    watch &&
    (!roomId || watch.roomId === roomId) &&
    (roomEpoch === undefined ||
      watch.roomEpoch === undefined ||
      watch.roomEpoch === roomEpoch),
  );
}

/**
 * Merges a non-stale reconciled binding snapshot's room, epoch, watermark, and
 * room-scoped WAL state into an existing active runner while isolating any
 * foreign live `inFlightIntent` into read-only `foreignIntentWatch` and never
 * clearing a watch already scoped to the destination room/epoch.
 */
export function applyReconciledBindingRoomUpdate(
  runner: OutboundRunnerState,
  next: InternalIMChannelBinding,
  confirmed?: ConfirmedBindingEpoch,
  ledgerWatchEntry?: PendingOutboundIntentSettlement,
  isOwnedIntent?: (
    intent: OutboundInFlightIntent,
    roomEpoch: number | undefined,
  ) => boolean,
): {
  readonly roomSwitched: boolean;
  readonly observedServerEpoch: boolean;
  readonly detectedForeignIntent?: OutboundInFlightIntent | undefined;
  readonly detectedForeignRoomEpoch?: number | undefined;
  readonly clearOlderForeignWatch?: boolean | undefined;
} {
  if (shouldIgnoreReconcileBindingSnapshot(runner, next, confirmed)) {
    return { roomSwitched: false, observedServerEpoch: false };
  }
  const nextRoomId = next.another_me_room_id || next.outbound_room_id;
  const roomSwitched =
    Boolean(nextRoomId && runner.roomId) && nextRoomId !== runner.roomId;
  const prevEpoch = runner.outboundRoomEpoch;
  const incomingEpoch = normalizeRoomEpoch(next.outbound_room_epoch);
  const epochAdvanced =
    incomingEpoch !== undefined &&
    prevEpoch !== undefined &&
    incomingEpoch > prevEpoch;
  const snapshotEpochCurrent =
    incomingEpoch !== undefined
      ? runner.outboundRoomEpoch === undefined ||
        incomingEpoch >= runner.outboundRoomEpoch
      : !hasConfirmedRoomEpoch(runner) &&
        (runner.persistedOutboundRoomId === undefined ||
          next.outbound_room_id === runner.persistedOutboundRoomId ||
          roomSwitched);
  let observedServerEpoch = false;
  if (snapshotEpochCurrent) {
    runner.persistedOutboundRoomId = next.outbound_room_id;
    if (incomingEpoch !== undefined) {
      runner.outboundRoomEpoch = incomingEpoch;
      runner.outboundRoomEpochConfirmed = true;
      observedServerEpoch = true;
    }
  }
  if (roomSwitched) {
    const hasMatchingPersistedWatermark = next.outbound_room_id === nextRoomId;
    const nextWatermark = hasMatchingPersistedWatermark
      ? next.outbound_room_seq
      : 0;
    const nextTransition = parsePendingCardTransition(
      next.adapter_state?.pending_card_transition,
    );
    const nextQuestionWal = parsePendingQuestionDeliveryProgress(
      next.adapter_state?.pending_question_delivery,
    );
    const nextProgress = parseOutboundEventProgress(
      next.adapter_state?.outbound_progress,
    );
    const matchingNextProgress =
      nextProgress && nextProgress.roomId === nextRoomId
        ? nextProgress
        : undefined;
    const liveForeignNewRoomIntent =
      matchingNextProgress &&
      matchingNextProgress.roomSeq > nextWatermark &&
      !matchingNextProgress.ambiguousDelivery
        ? matchingNextProgress.inFlightIntent
        : undefined;
    const ledgerWatchMatchesNewRoom = watchMatchesRoomEpoch(
      ledgerWatchEntry,
      nextRoomId,
      incomingEpoch,
    );
    const runnerWatchMatchesNewRoom = watchMatchesRoomEpoch(
      runner.foreignIntentWatch,
      nextRoomId,
      incomingEpoch,
    );
    runner.roomId = nextRoomId;
    runner.outboundSeq = nextWatermark;
    runner.armedCardProgressKey = undefined;
    let detectedForeignIntent: OutboundInFlightIntent | undefined;
    let clearOlderForeignWatch = false;
    if (liveForeignNewRoomIntent) {
      detectedForeignIntent = liveForeignNewRoomIntent;
      runner.outboundProgress = undefined;
      runner.foreignIntentWatch = {
        ...(liveForeignNewRoomIntent.intentId
          ? { intentId: liveForeignNewRoomIntent.intentId }
          : {}),
        roomId: liveForeignNewRoomIntent.roomId,
        roomSeq: liveForeignNewRoomIntent.roomSeq,
        ...(incomingEpoch !== undefined ? { roomEpoch: incomingEpoch } : {}),
      };
    } else if (ledgerWatchMatchesNewRoom && ledgerWatchEntry) {
      runner.outboundProgress =
        matchingNextProgress?.inFlightIntent &&
        !matchingNextProgress.ambiguousDelivery
          ? undefined
          : matchingNextProgress;
      runner.foreignIntentWatch = {
        ...(ledgerWatchEntry.state === "foreign_intent_watch" &&
        ledgerWatchEntry.foreignIntentId
          ? { intentId: ledgerWatchEntry.foreignIntentId }
          : {}),
        ...(ledgerWatchEntry.state === "needs_readback"
          ? { pendingReadback: true }
          : {}),
        roomId: ledgerWatchEntry.roomId,
        roomSeq: ledgerWatchEntry.roomSeq,
        ...(ledgerWatchEntry.roomEpoch !== undefined
          ? { roomEpoch: ledgerWatchEntry.roomEpoch }
          : {}),
      };
    } else if (runnerWatchMatchesNewRoom) {
      runner.outboundProgress =
        matchingNextProgress?.inFlightIntent &&
        !matchingNextProgress.ambiguousDelivery
          ? undefined
          : matchingNextProgress;
    } else {
      runner.outboundProgress = matchingNextProgress;
      runner.foreignIntentWatch = undefined;
      clearOlderForeignWatch = true;
    }
    runner.pendingCardTransition =
      nextTransition && nextTransition.roomId === nextRoomId
        ? nextTransition
        : undefined;
    runner.pendingQuestionDelivery =
      nextQuestionWal && nextQuestionWal.roomId === nextRoomId
        ? nextQuestionWal
        : undefined;
    runner.initialActiveCardRef =
      hasMatchingPersistedWatermark &&
      parseChannelPersistedCardRef(
        next.adapter_state?.active_card_ref,
        parseAnyMessageId,
      ) !== undefined
        ? (next.adapter_state?.active_card_ref as Record<string, unknown>)
        : undefined;
    runner.initialOutboundSynced = false;
    runner.pendingCard = hasMatchingPersistedWatermark
      ? parsePendingCardState(next.pending_card)
      : undefined;
    syncRunnerAdapterCardSnapshot(
      runner,
      next.adapter_state,
      runner.pendingCard,
      runner.initialActiveCardRef,
      { syncAdapterBeforePendingCard: true },
    );
    runner.anotherMeActorId = next.another_me_actor_id;
    runner.humanActorId = next.human_actor_id;
    syncAuthoritativeBindingCooldown(runner, next);
    return {
      roomSwitched: true,
      observedServerEpoch,
      ...(detectedForeignIntent
        ? {
            detectedForeignIntent,
            ...(incomingEpoch !== undefined
              ? { detectedForeignRoomEpoch: incomingEpoch }
              : {}),
          }
        : {}),
      clearOlderForeignWatch,
    };
  }
  runner.roomId = nextRoomId;
  syncAuthoritativeBindingCooldown(runner, next);
  let detectedSameRoomForeignIntent: OutboundInFlightIntent | undefined;
  if (epochAdvanced) {
    const nextProgress = parseOutboundEventProgress(
      next.adapter_state?.outbound_progress,
    );
    const sameRoomWatermark =
      !nextRoomId || next.outbound_room_id === nextRoomId
        ? Math.max(runner.outboundSeq, next.outbound_room_seq)
        : runner.outboundSeq;
    const liveEpochIntent =
      nextProgress &&
      (!nextRoomId || nextProgress.roomId === nextRoomId) &&
      nextProgress.roomSeq > sameRoomWatermark &&
      !nextProgress.ambiguousDelivery &&
      nextProgress.inFlightIntent &&
      nextProgress.inFlightIntent.intentId !==
        runner.outboundProgress?.inFlightIntent?.intentId
        ? nextProgress.inFlightIntent
        : undefined;
    if (liveEpochIntent) {
      detectedSameRoomForeignIntent = liveEpochIntent;
      runner.outboundProgress = undefined;
      runner.armedCardProgressKey = undefined;
      runner.foreignIntentWatch = {
        ...(liveEpochIntent.intentId
          ? { intentId: liveEpochIntent.intentId }
          : {}),
        roomId: liveEpochIntent.roomId,
        roomSeq: liveEpochIntent.roomSeq,
        ...(incomingEpoch !== undefined ? { roomEpoch: incomingEpoch } : {}),
      };
    }
  }
  if (
    snapshotEpochCurrent &&
    (!nextRoomId || next.outbound_room_id === nextRoomId) &&
    next.outbound_room_seq > runner.outboundSeq
  ) {
    const nextSeq = next.outbound_room_seq;
    const nextCard = parsePendingCardState(next.pending_card);
    const nextProgress = parseOutboundEventProgress(
      next.adapter_state?.outbound_progress,
    );
    const nextTransition = parsePendingCardTransition(
      next.adapter_state?.pending_card_transition,
    );
    const nextQuestionWal = parsePendingQuestionDeliveryProgress(
      next.adapter_state?.pending_question_delivery,
    );
    const nextActiveCardRef =
      parseChannelPersistedCardRef(
        next.adapter_state?.active_card_ref,
        parseAnyMessageId,
      ) !== undefined
        ? (next.adapter_state?.active_card_ref as Record<string, unknown>)
        : undefined;

    runner.outboundSeq = nextSeq;
    const effectiveEpoch = incomingEpoch ?? runner.outboundRoomEpoch;
    const unownedLiveIntent =
      nextProgress?.inFlightIntent &&
      !nextProgress.ambiguousDelivery &&
      (runner.foreignIntentWatch !== undefined ||
        ledgerWatchEntry !== undefined ||
        (isOwnedIntent !== undefined &&
          !isOwnedIntent(nextProgress.inFlightIntent, effectiveEpoch)))
        ? nextProgress.inFlightIntent
        : undefined;
    const safeDbProgress = unownedLiveIntent ? undefined : nextProgress;
    if (unownedLiveIntent && nextProgress && nextProgress.roomSeq > nextSeq) {
      detectedSameRoomForeignIntent = unownedLiveIntent;
      runner.foreignIntentWatch = {
        ...(unownedLiveIntent.intentId
          ? { intentId: unownedLiveIntent.intentId }
          : {}),
        roomId: unownedLiveIntent.roomId,
        roomSeq: unownedLiveIntent.roomSeq,
        ...(effectiveEpoch !== undefined ? { roomEpoch: effectiveEpoch } : {}),
      };
    }
    pruneSupersededSameRoomOutboundProgress(runner, {
      roomId: nextRoomId,
      coveredSeq: nextSeq,
      nextCard,
      dbProgress: safeDbProgress,
    });

    const localTransitionNewer = Boolean(
      runner.pendingCardTransition &&
      (!nextRoomId || runner.pendingCardTransition.roomId === nextRoomId) &&
      runner.pendingCardTransition.roomSeq > nextSeq,
    );
    if (!localTransitionNewer) {
      if (
        nextTransition &&
        (!nextRoomId || nextTransition.roomId === nextRoomId) &&
        (nextTransition.roomSeq > nextSeq ||
          (nextTransition.roomSeq === nextSeq &&
            nextCard !== undefined &&
            nextCard.decisionId !== nextTransition.decisionId))
      ) {
        runner.pendingCardTransition = nextTransition;
      } else if (
        runner.pendingCardTransition &&
        (!nextRoomId || runner.pendingCardTransition.roomId === nextRoomId) &&
        runner.pendingCardTransition.roomSeq <= nextSeq
      ) {
        runner.pendingCardTransition = undefined;
      }
    }

    const localWalNewer = Boolean(
      runner.pendingQuestionDelivery &&
      (!nextRoomId ||
        !runner.pendingQuestionDelivery.roomId ||
        runner.pendingQuestionDelivery.roomId === nextRoomId) &&
      ((runner.pendingQuestionDelivery.roomSeq !== undefined &&
        runner.pendingQuestionDelivery.roomSeq > nextSeq) ||
        (nextCard !== undefined &&
          hasAdvancedQuestionDeliveryForCard(
            runner.pendingQuestionDelivery,
            nextCard,
          ))),
    );
    if (!localWalNewer) {
      const dbWalCommitted = Boolean(
        nextQuestionWal &&
        nextCard?.kind === "question" &&
        nextCard.decisionId === nextQuestionWal.decisionId &&
        (nextCard.version > nextQuestionWal.version ||
          (nextCard.version === nextQuestionWal.version &&
            nextCard.currentIndex >= nextQuestionWal.stepIndex)),
      );
      const nextCardOrigin = readPendingCardOriginMeta(nextCard);
      const dbWalOlderThanNextCard = Boolean(
        nextQuestionWal &&
        nextCard &&
        nextCard.decisionId !== nextQuestionWal.decisionId &&
        nextQuestionWal.roomSeq !== undefined &&
        nextCardOrigin.roomSeq !== undefined &&
        (!nextCardOrigin.roomId ||
          !nextRoomId ||
          nextCardOrigin.roomId === nextRoomId) &&
        nextCardOrigin.roomSeq > nextQuestionWal.roomSeq,
      );
      if (
        nextQuestionWal &&
        (!nextRoomId ||
          !nextQuestionWal.roomId ||
          nextQuestionWal.roomId === nextRoomId) &&
        !dbWalCommitted &&
        !dbWalOlderThanNextCard &&
        (nextQuestionWal.roomSeq === undefined ||
          nextQuestionWal.roomSeq >= nextSeq ||
          (nextCard !== undefined &&
            nextQuestionWal.decisionId === nextCard.decisionId))
      ) {
        runner.pendingQuestionDelivery = nextQuestionWal;
      } else if (
        runner.pendingQuestionDelivery &&
        (!nextRoomId ||
          !runner.pendingQuestionDelivery.roomId ||
          runner.pendingQuestionDelivery.roomId === nextRoomId) &&
        (runner.pendingQuestionDelivery.roomSeq === undefined ||
          runner.pendingQuestionDelivery.roomSeq <= nextSeq)
      ) {
        runner.pendingQuestionDelivery = undefined;
      }
    }

    const localCardNewer = Boolean(
      runner.pendingCard &&
      ((nextRoomId &&
        isPendingCardNewerThanEventSeq(runner, nextRoomId, nextSeq)) ||
        (nextCard !== undefined &&
          isPendingCardAlreadyAdvanced(runner.pendingCard, nextCard))),
    );
    if (!localCardNewer) {
      if (nextCard && !isPendingCardSuperseded(runner, nextCard)) {
        const sameActiveCardStep = isSamePendingCardStep(
          runner.pendingCard,
          nextCard,
        );
        const localCardPatch = sameActiveCardStep
          ? runner.adapter.getPendingCardStatePatch?.(runner.pendingCard!)
          : undefined;
        const localRef = extractActiveCardRef(localCardPatch);
        const localMatchesNextRef = Boolean(
          localRef &&
          cardRefMatchesPendingCard(localRef, nextCard) &&
          (nextActiveCardRef === undefined ||
            sameChannelMessageId(
              parseAnyMessageId(localRef.messageId),
              parseAnyMessageId(nextActiveCardRef.messageId),
            )),
        );
        if (!localMatchesNextRef) {
          runner.initialActiveCardRef = nextActiveCardRef;
          runner.adapter.syncAdapterCardState?.(next.adapter_state);
          runner.pendingCard = nextCard;
          runner.adapter.syncPendingCard?.(nextCard);
        } else {
          runner.pendingCard = nextCard;
        }
      } else if (!nextCard && nextActiveCardRef) {
        // R15-P1-5: Clear obsolete old card first, then sync and preserve ref-only Card C.
        const keepMatchingCard = Boolean(
          runner.pendingCard &&
          cardRefMatchesPendingCard(nextActiveCardRef, runner.pendingCard),
        );
        if (!keepMatchingCard) {
          runner.pendingCard = undefined;
          runner.adapter.syncPendingCard?.(undefined);
        }
        runner.initialActiveCardRef = nextActiveCardRef;
        runner.adapter.syncAdapterCardState?.(next.adapter_state);
      } else if (runner.pendingCard) {
        runner.initialActiveCardRef = undefined;
        runner.pendingCard = undefined;
        runner.adapter.syncPendingCard?.(undefined);
      }
    }
  }
  runner.anotherMeActorId = next.another_me_actor_id;
  runner.humanActorId = next.human_actor_id;
  return {
    roomSwitched: false,
    observedServerEpoch,
    ...(detectedSameRoomForeignIntent
      ? {
          detectedForeignIntent: detectedSameRoomForeignIntent,
          ...(incomingEpoch !== undefined
            ? { detectedForeignRoomEpoch: incomingEpoch }
            : {}),
        }
      : {}),
  };
}

/**
 * Applies the in-memory card/WAL/progress cleanup matching a committed
 * watermark advance or room-switch status report.
 */
export function applyCommittedWatermarkCleanup(
  runner: OutboundRunnerState,
  flags: {
    readonly clearTransition: boolean;
    readonly clearCard: boolean;
    readonly clearQuestionDelivery: boolean;
    readonly clearOutboundProgress: boolean;
  },
): void {
  if (flags.clearTransition) {
    runner.pendingCardTransition = undefined;
  }
  if (flags.clearOutboundProgress) {
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
  }
  if (flags.clearQuestionDelivery) {
    runner.pendingQuestionDelivery = undefined;
  }
  if (flags.clearCard) {
    runner.pendingCard = undefined;
    runner.initialActiveCardRef = undefined;
    runner.adapter.syncPendingCard?.(undefined);
  }
}

/**
 * Builds the mandatory dual-field CAS (`expected_outbound_room_id` +
 * `expected_outbound_room_epoch`) status payload used to confirm a room
 * transition before sending any new-room outbound events, along with the exact
 * monotonic `committedEpoch` for idempotent response application.
 */
export function buildRoomSwitchStatusReport(
  runner: OutboundRunnerState,
  targetRoomId: string,
  nextSeq: number,
  clearStaleTransition: boolean,
): {
  readonly report: InternalIMChannelStatusReport;
  readonly expectedEpoch: number;
  readonly committedEpoch: number;
  readonly clearSupersededCard: boolean;
  readonly clearSupersededQuestionDelivery: boolean;
  readonly clearSupersededOutboundProgress: boolean;
} {
  const previousPersistedRoom = runner.persistedOutboundRoomId;
  const isCrossRoomSwitch = Boolean(
    previousPersistedRoom && previousPersistedRoom !== targetRoomId,
  );
  const expectedPrevRoom = previousPersistedRoom ?? "";
  const expectedEpoch = runner.outboundRoomEpoch ?? 0;
  const committedEpoch =
    expectedPrevRoom !== targetRoomId ? expectedEpoch + 1 : expectedEpoch;
  const supersededClear = isCrossRoomSwitch
    ? {
        clearCard: true,
        clearQuestionDelivery: false,
        clearOutboundProgress: false,
      }
    : shouldClearSupersededPendingCardAtWatermark(
        runner,
        targetRoomId,
        nextSeq,
        clearStaleTransition,
      );
  const clearCardOnSwitch =
    isCrossRoomSwitch ||
    supersededClear.clearCard ||
    (!runner.pendingCard && clearStaleTransition);
  const preserveProgress =
    !supersededClear.clearOutboundProgress &&
    runner.outboundProgress?.roomId === targetRoomId
      ? runner.outboundProgress
      : undefined;
  const preserveTransition =
    !clearStaleTransition &&
    runner.pendingCardTransition?.roomId === targetRoomId
      ? runner.pendingCardTransition
      : undefined;
  const preserveQuestionWal =
    !supersededClear.clearQuestionDelivery &&
    runner.pendingQuestionDelivery?.roomId === targetRoomId
      ? runner.pendingQuestionDelivery
      : undefined;
  const switchPatch: Record<string, unknown> = {
    ...(clearCardOnSwitch ? { active_card_ref: null } : {}),
    ...(preserveProgress
      ? { outbound_progress: preserveProgress }
      : isCrossRoomSwitch || supersededClear.clearOutboundProgress
        ? { outbound_progress: null }
        : {}),
    ...(preserveTransition
      ? { pending_card_transition: preserveTransition }
      : isCrossRoomSwitch || clearStaleTransition
        ? { pending_card_transition: null }
        : {}),
    ...(preserveQuestionWal
      ? {
          pending_question_delivery:
            serializePendingQuestionDeliveryProgress(preserveQuestionWal),
        }
      : isCrossRoomSwitch || supersededClear.clearQuestionDelivery
        ? { pending_question_delivery: null }
        : {}),
  };
  return {
    expectedEpoch,
    committedEpoch,
    clearSupersededCard: supersededClear.clearCard && !isCrossRoomSwitch,
    clearSupersededQuestionDelivery: supersededClear.clearQuestionDelivery,
    clearSupersededOutboundProgress: supersededClear.clearOutboundProgress,
    report: {
      expected_outbound_room_id: expectedPrevRoom,
      expected_outbound_room_epoch: expectedEpoch,
      outbound_room_id: targetRoomId,
      outbound_room_seq: nextSeq,
      ...(clearCardOnSwitch ? { clear_pending_card: true } : {}),
      ...(Object.keys(switchPatch).length > 0
        ? { adapter_state_patch: switchPatch }
        : {}),
    },
  };
}

/**
 * Builds a same-room watermark advance payload that atomically clears any
 * stale pending_card_transition and any superseded earlier pending card
 * (including one superseded by a higher-seq question WAL or card progress)
 * while preserving the superseding card's own WAL.
 */
export function buildWatermarkAdvanceReport(
  runner: OutboundRunnerState,
  eventRoomId: string,
  nextSeq: number,
  clearTransition: boolean,
): {
  readonly report: InternalIMChannelStatusReport;
  readonly clearPreTransitionCard: boolean;
  readonly clearPreTransitionQuestionDelivery: boolean;
  readonly clearOutboundProgress: boolean;
} {
  const superseded = shouldClearSupersededPendingCardAtWatermark(
    runner,
    eventRoomId,
    nextSeq,
    clearTransition,
  );
  const clearPreTransitionCard = superseded.clearCard;
  const clearPreTransitionQuestionDelivery = superseded.clearQuestionDelivery;
  const clearOutboundProgress = superseded.clearOutboundProgress;
  const patch: Record<string, unknown> = {
    ...(clearTransition ? { pending_card_transition: null } : {}),
    ...(clearPreTransitionCard ? { active_card_ref: null } : {}),
    ...(clearPreTransitionQuestionDelivery
      ? { pending_question_delivery: null }
      : {}),
    ...(clearOutboundProgress ? { outbound_progress: null } : {}),
  };
  return {
    clearPreTransitionCard,
    clearPreTransitionQuestionDelivery,
    clearOutboundProgress,
    report: {
      ...sameRoomCasFields(runner, eventRoomId),
      outbound_room_seq: nextSeq,
      ...(clearPreTransitionCard ? { clear_pending_card: true } : {}),
      ...(Object.keys(patch).length > 0 ? { adapter_state_patch: patch } : {}),
    },
  };
}

/**
 * Computes the trailing watermark target and whether a due transition or
 * superseded pending card must be cleared at `latestRoomSeq`.
 */
export function resolveTrailingWatermarkCleanup(
  runner: OutboundRunnerState,
  eventRoomId: string,
  latestRoomSeq: number,
): {
  readonly nextSeq: number;
  readonly clearTransition: boolean;
  readonly clearSupersededCard: boolean;
} {
  const nextSeq = Math.max(latestRoomSeq, runner.outboundSeq);
  const clearTransition = Boolean(
    runner.pendingCardTransition &&
    runner.pendingCardTransition.roomId === eventRoomId &&
    nextSeq >= runner.pendingCardTransition.roomSeq,
  );
  const clearSupersededCard = shouldClearSupersededPendingCardAtWatermark(
    runner,
    eventRoomId,
    nextSeq,
    clearTransition,
  ).clearCard;
  return { nextSeq, clearTransition, clearSupersededCard };
}

/**
 * Monotonically records a server-committed room switch `(targetRoomId,
 * committedEpoch)` into both the runner and the global confirmed-epoch cache
 * BEFORE checking whether `runner.roomId` still matches `targetRoomId`.
 */
export function recordCommittedRoomSwitchOnRunner(
  runner: OutboundRunnerState & { strictEpochRequired: boolean },
  confirmedStore: Map<string, ConfirmedBindingEpoch>,
  params: {
    readonly targetRoomId: string;
    readonly previousPersistedRoom: string;
    readonly committedEpoch: number;
    readonly isRevoked: boolean;
    readonly maxEntries: number;
  },
): boolean {
  const transitioned = applyCommittedRoomTransition(
    runner,
    params.targetRoomId,
    params.committedEpoch,
  );
  const strictRequired =
    runner.strictEpochRequired ||
    (params.previousPersistedRoom !== "" &&
      params.previousPersistedRoom !== params.targetRoomId);
  if (transitioned && strictRequired) {
    runner.strictEpochRequired = true;
  }
  if (!params.isRevoked) {
    recordConfirmedBindingEpochEntry(
      confirmedStore,
      runner.bindingId,
      params.committedEpoch,
      params.targetRoomId,
      params.maxEntries,
      strictRequired,
    );
  }
  return transitioned;
}

export interface SnapshotEpochCursor {
  instanceId: string | undefined;
  epoch: number;
  readonly retiredInstanceIds: Set<string>;
}

/**
 * Validates and monotonically advances the supervisor's `(instanceId, epoch)`
 * snapshot cursor, retiring superseded TeamHub boot instance IDs and rejecting
 * stale or rolled-back snapshots.
 */
export function evaluateReconcileSnapshotHeader(
  cursor: SnapshotEpochCursor,
  snapshot: EnabledBindingsSnapshot,
  maxRetiredInstances: number,
  logger: JsonLogger,
): "accept" | "stale_epoch" {
  const incomingInstanceId = snapshot.instanceId?.trim() || undefined;
  if (incomingInstanceId !== undefined) {
    if (cursor.retiredInstanceIds.has(incomingInstanceId)) {
      logger.log("warn", "channels.stale_reconcile_instance_ignored", {
        snapshot_instance_id: incomingInstanceId,
        current_instance_id: cursor.instanceId,
      });
      return "stale_epoch";
    }
    if (
      cursor.instanceId !== undefined &&
      incomingInstanceId !== cursor.instanceId
    ) {
      logger.log("info", "channels.reconcile_instance_changed", {
        previous_instance_id: cursor.instanceId,
        next_instance_id: incomingInstanceId,
        previous_epoch: cursor.epoch,
        next_epoch: snapshot.epoch ?? 0,
      });
      rememberBoundedSetEntry(
        cursor.retiredInstanceIds,
        cursor.instanceId,
        maxRetiredInstances,
      );
      cursor.instanceId = incomingInstanceId;
      cursor.epoch = snapshot.epoch ?? 0;
    } else if (cursor.instanceId === undefined) {
      cursor.instanceId = incomingInstanceId;
    }
  }
  if (snapshot.epoch !== undefined && snapshot.epoch < cursor.epoch) {
    logger.log("warn", "channels.stale_reconcile_snapshot_ignored", {
      snapshot_epoch: snapshot.epoch,
      current_epoch: cursor.epoch,
      ...(incomingInstanceId ? { instance_id: incomingInstanceId } : {}),
    });
    return "stale_epoch";
  }
  if (snapshot.epoch !== undefined && snapshot.epoch > cursor.epoch) {
    cursor.epoch = snapshot.epoch;
  }
  return "accept";
}

/** Filters enabled, non-revoked bindings and deduplicates conflicting bot keys. */
export function collectWantedEnabledBindings(
  bindings: readonly InternalIMChannelBinding[],
  revokedBindings: ReadonlyMap<string, number>,
  logger: JsonLogger,
): Map<string, InternalIMChannelBinding> {
  const wanted = new Map<string, InternalIMChannelBinding>();
  const seenBotKeys = new Set<string>();
  for (const binding of bindings) {
    if (!binding.enabled) continue;
    if (revokedBindings.has(binding.id)) {
      logger.log("warn", "channels.revoked_binding_skipped_in_reconcile", {
        binding_id: binding.id,
        provider: binding.provider,
      });
      continue;
    }
    const botKey = resolveBindingBotKey(binding);
    if (botKey) {
      if (seenBotKeys.has(botKey)) {
        logger.log("warn", "channels.duplicate_active_bot_skipped", {
          binding_id: binding.id,
          provider: binding.provider,
        });
        continue;
      }
      seenBotKeys.add(botKey);
    }
    wanted.set(binding.id, binding);
  }
  return wanted;
}

export type ReconcileRetryReason =
  | "stale_epoch"
  | "revoke_race"
  | "retirement_settled";

export interface ReconcileRetryCounters {
  staleRetries: number;
  revokeRetries: number;
  retirementRetries: number;
}

/**
 * Evaluates retry caps and backoff exponent for `#reconcileLoop`, mutating
 * `counters` in place and returning whether to retry or break.
 */
export function resolveReconcileLoopRetry(
  retryReason: ReconcileRetryReason | undefined,
  counters: ReconcileRetryCounters,
  caps: {
    readonly maxStaleRetries: number;
    readonly maxRevokeRetries: number;
    readonly maxRetirementRetries: number;
  },
  cursor: SnapshotEpochCursor,
  logger: JsonLogger,
):
  | { readonly action: "retry"; readonly backoffStep?: number }
  | { readonly action: "stop" }
  | { readonly action: "settled" } {
  if (retryReason === "stale_epoch") {
    counters.staleRetries += 1;
    if (counters.staleRetries > caps.maxStaleRetries) {
      logger.log("warn", "channels.reconcile_stale_retry_capped", {
        current_epoch: cursor.epoch,
        ...(cursor.instanceId ? { instance_id: cursor.instanceId } : {}),
        attempts: counters.staleRetries,
      });
      return { action: "stop" };
    }
    return { action: "retry", backoffStep: counters.staleRetries - 1 };
  }
  if (retryReason === "revoke_race") {
    counters.revokeRetries += 1;
    if (counters.revokeRetries > caps.maxRevokeRetries) {
      return { action: "stop" };
    }
    return counters.revokeRetries > 1
      ? { action: "retry", backoffStep: counters.revokeRetries - 2 }
      : { action: "retry" };
  }
  if (retryReason === "retirement_settled") {
    counters.retirementRetries += 1;
    if (counters.retirementRetries > caps.maxRetirementRetries) {
      return { action: "stop" };
    }
    return counters.retirementRetries > 1
      ? { action: "retry", backoffStep: counters.retirementRetries - 2 }
      : { action: "retry" };
  }
  counters.staleRetries = 0;
  counters.revokeRetries = 0;
  counters.retirementRetries = 0;
  return { action: "settled" };
}

export { buildAdapterStatusReport, rememberBoundedSetEntry };
