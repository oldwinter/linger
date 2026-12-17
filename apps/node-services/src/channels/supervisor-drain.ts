import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import { isNodeAirgapBlockingOutbound } from "../airgap-runtime.js";
import type {
  AdapterStateReadResult,
  AdapterStatusUpdate,
  AdapterStatusWriteOutcome,
  CardActionOutcome,
  ChannelAdapter,
  InboundCardAction,
  InboundChannelMessage,
  PairingClaimInput,
  PairingClaimOutcome,
} from "./adapter.js";
import {
  deliverChannelEvent,
  verifyRunnerAuthorized,
  type OutboundRunnerState,
} from "./outbound-delivery.js";
import {
  recordRunnerSendFailureRateLimitState,
  syncRunnerRateLimitFromAdapterStatus,
} from "./outbound-delivery-helpers.js";
import { runConditionalAdapterStatusClear } from "./outbound-delivery-wal.js";
import { reconcileForeignIntentWatchForRunner } from "./outbound-intent-conflict.js";
import {
  captureRunnerCardStateSnapshot,
  hasRunnerCardStateDrifted,
  readAuthoritativeBindingForIntentReconcile,
  reportStatusDetailedOrFallback,
  ShutdownFlushIncompleteError,
  type IntentLedgerFlushDeps,
  type OutboundIntentRecoveryLedger,
} from "./outbound-intent-ledger.js";
import type {
  BoundReactionInboundIntent,
  ExpectedPendingCardTarget,
  PersistedInboundIntentEntry,
} from "./pending-card-codec.js";
import type {
  PendingCardReplyResult,
  QuestionWalRecoveryResult,
} from "./pending-card-reply.js";
import type {
  ChannelReactionApprovalHook,
  ReactionApprovalRunnerView,
} from "./reaction-approval-lingerx.js";
import type { ChannelProviderRegistry } from "./providers/registry.js";
import {
  refreshUnhydratedActiveCardRefFromTeamHub,
  type UnhydratedActiveCardRefRefreshResult,
} from "./supervisor-card-readback.js";
import {
  applyCommittedWatermarkCleanup,
  buildAdapterStatusReport,
  buildCardActionDeferralProbe,
  buildExpectedCardTarget,
  buildRoomSwitchStatusReport,
  buildWatermarkAdvanceReport,
  checkCardActionTargetState,
  detectSupersededCardActionBlock,
  hasMatchingUnhydratedActiveCardRef,
  hasRecoverableQuestionWal,
  isRunnerOutboundCardSettled,
  isTipEventCardPersisted,
  recordCommittedRoomSwitchOnRunner,
  resetRunnerRoomState,
  resolveTrailingWatermarkCleanup,
  type ConfirmedBindingEpoch,
} from "./supervisor-room-state.js";

export {
  refreshUnhydratedActiveCardRefFromTeamHub,
  type UnhydratedActiveCardRefRefreshResult,
};
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelStatusReport,
} from "./teamhub-client.js";

export interface SupervisorDrainRunner extends OutboundRunnerState {
  readonly controller: AbortController;
  persistedOutboundRoomId: string | undefined;
  strictEpochRequired: boolean;
  initialOutboundSynced: boolean;
  drainQueued: boolean;
}

export interface SupervisorDrainDeps {
  readonly teamHub: ChannelsTeamHubClient;
  readonly logger: JsonLogger;
  readonly isStopped: () => boolean;
  readonly isRevoked: (bindingId: string) => boolean;
  readonly confirmedBindingEpochs: Map<string, ConfirmedBindingEpoch>;
  readonly maxConfirmedEpochs: number;
  readonly syncRunnerConfirmedEpoch: (runner: SupervisorDrainRunner) => void;
  readonly reconcileBestEffort: () => void;
  readonly setTypingBestEffort: (
    runner: OutboundRunnerState,
    active: boolean,
  ) => void;
  readonly scheduleRetry: (
    runner: SupervisorDrainRunner,
    delayMs: number,
  ) => void;
  readonly onBindingRevoked: (bindingId: string) => void;
  readonly enqueueQuestionWalRecovery: (runner: SupervisorDrainRunner) => void;
  readonly intentLedger?: OutboundIntentRecoveryLedger;
}

async function confirmRoomSwitch(
  runner: SupervisorDrainRunner,
  deps: SupervisorDrainDeps,
  targetRoomId: string,
  nextSeq: number,
  clearStaleTransition = false,
  pinnedExpected?: {
    readonly persistedRoomId: string | undefined;
    readonly roomEpoch: number | undefined;
  },
): Promise<boolean> {
  if (
    pinnedExpected &&
    (runner.persistedOutboundRoomId !== pinnedExpected.persistedRoomId ||
      runner.outboundRoomEpoch !== pinnedExpected.roomEpoch)
  ) {
    return false;
  }
  if (!targetRoomId || runner.persistedOutboundRoomId === targetRoomId) {
    return true;
  }
  const previousPersistedRoom = runner.persistedOutboundRoomId?.trim() ?? "";
  const {
    report,
    committedEpoch,
    clearSupersededCard,
    clearSupersededQuestionDelivery,
    clearSupersededOutboundProgress,
  } = buildRoomSwitchStatusReport(
    runner,
    targetRoomId,
    nextSeq,
    clearStaleTransition,
  );
  const preSnapshot = captureRunnerCardStateSnapshot(runner);
  runner.inFlightRoomSwitchTarget = targetRoomId;
  let ok: boolean;
  try {
    ok = await deps.teamHub.reportStatus(runner.bindingId, report);
  } finally {
    if (runner.inFlightRoomSwitchTarget === targetRoomId) {
      runner.inFlightRoomSwitchTarget = undefined;
    }
  }
  if (!ok) {
    deps.reconcileBestEffort();
    return false;
  }
  const epochMatchesSwitch =
    runner.outboundRoomEpoch === preSnapshot.roomEpoch ||
    runner.outboundRoomEpoch === committedEpoch;
  const stateDrifted =
    !epochMatchesSwitch ||
    hasRunnerCardStateDrifted(runner, {
      ...preSnapshot,
      roomEpoch: runner.outboundRoomEpoch,
    });
  const transitioned = recordCommittedRoomSwitchOnRunner(
    runner,
    deps.confirmedBindingEpochs,
    {
      targetRoomId,
      previousPersistedRoom,
      committedEpoch,
      isRevoked: deps.isRevoked(runner.bindingId),
      maxEntries: deps.maxConfirmedEpochs,
    },
  );
  deps.syncRunnerConfirmedEpoch(runner);
  if (!transitioned || runner.roomId !== targetRoomId) {
    return false;
  }
  runner.outboundSeq = Math.max(runner.outboundSeq, nextSeq);
  if (stateDrifted) {
    return false;
  }
  applyCommittedWatermarkCleanup(runner, {
    clearTransition: clearStaleTransition,
    clearCard: clearSupersededCard,
    clearQuestionDelivery: clearSupersededQuestionDelivery,
    clearOutboundProgress: clearSupersededOutboundProgress,
  });
  return true;
}

async function advanceWatermarkAndClearTransition(
  runner: SupervisorDrainRunner,
  deps: SupervisorDrainDeps,
  eventRoomId: string,
  nextSeq: number,
  clearTransition: boolean,
): Promise<boolean> {
  const preSnapshot = captureRunnerCardStateSnapshot(runner);
  const {
    report,
    clearPreTransitionCard,
    clearPreTransitionQuestionDelivery,
    clearOutboundProgress,
  } = buildWatermarkAdvanceReport(
    runner,
    eventRoomId,
    nextSeq,
    clearTransition,
  );
  const ok = await deps.teamHub.reportStatus(runner.bindingId, report);
  if (
    !ok ||
    deps.isStopped() ||
    runner.controller.signal.aborted ||
    runner.roomId !== eventRoomId ||
    runner.outboundRoomEpoch !== preSnapshot.roomEpoch
  ) {
    return false;
  }
  const stateDrifted = hasRunnerCardStateDrifted(runner, preSnapshot);
  runner.outboundSeq = Math.max(runner.outboundSeq, nextSeq);
  runner.persistedOutboundRoomId = eventRoomId;
  if (stateDrifted) {
    return false;
  }
  applyCommittedWatermarkCleanup(runner, {
    clearTransition,
    clearCard: clearPreTransitionCard,
    clearQuestionDelivery: clearPreTransitionQuestionDelivery,
    clearOutboundProgress,
  });
  return true;
}

/**
 * Drains TeamHub outbound room events for a single active channel runner,
 * enforcing cross-room dual-field CAS switches, trailing watermark cleanup,
 * cold-start card hydration, and uncommitted `sent_question` WAL recovery.
 */
export async function runSupervisorDrainLoop(
  runner: SupervisorDrainRunner,
  deps: SupervisorDrainDeps,
): Promise<void> {
  const deliveryCtx = {
    teamHub: deps.teamHub,
    logger: deps.logger,
    setTypingBestEffort: (target: OutboundRunnerState, active: boolean) => {
      deps.setTypingBestEffort(target, active);
    },
    scheduleRetry: (target: OutboundRunnerState, delayMs: number) => {
      if (target === runner) {
        deps.scheduleRetry(runner, delayMs);
      }
    },
    onBindingRevoked: deps.onBindingRevoked,
    reconcileBestEffort: deps.reconcileBestEffort,
    ...(deps.intentLedger ? { intentLedger: deps.intentLedger } : {}),
  };
  do {
    runner.drainQueued = false;
    let hasMore = true;
    let drainedToTip = false;
    while (hasMore && !deps.isStopped() && !runner.controller.signal.aborted) {
      if (deps.intentLedger?.hasPendingForBinding(runner.bindingId)) {
        const settled = await deps.intentLedger.settlePendingForRunner(runner, {
          teamHub: deps.teamHub,
          logger: deps.logger,
          isRevoked: deps.isRevoked,
          reconcileBestEffort: deps.reconcileBestEffort,
          scheduleRetry: (delayMs) => {
            deps.scheduleRetry(runner, delayMs);
          },
          onFailureReportCommitted: (failureReport) => {
            recordRunnerSendFailureRateLimitState(runner, failureReport);
          },
        });
        if (!settled || deps.isStopped() || runner.controller.signal.aborted) {
          drainedToTip = false;
          break;
        }
      } else if (runner.foreignIntentWatch) {
        const cleared = await reconcileForeignIntentWatchForRunner(runner, {
          teamHub: deps.teamHub,
          logger: deps.logger,
          reconcileBestEffort: deps.reconcileBestEffort,
          scheduleRetry: (delayMs) => {
            deps.scheduleRetry(runner, delayMs);
          },
        });
        if (!cleared || deps.isStopped() || runner.controller.signal.aborted) {
          drainedToTip = false;
          break;
        }
      }
      const preFetchRoomId = runner.roomId;
      const preFetchPersistedRoomId = runner.persistedOutboundRoomId;
      const preFetchRoomEpoch = runner.outboundRoomEpoch;
      const previousSeq = runner.outboundSeq;
      const page = await deps.teamHub.listOutbound(
        runner.bindingId,
        previousSeq,
        50,
      );
      if (!page || deps.isStopped() || runner.controller.signal.aborted) {
        drainedToTip = false;
        break;
      }
      // Discard any late outbound page if the runner's room or room epoch moved
      // while listOutbound was in flight (including when previousSeq === 0), so
      // an old R1 page can NEVER borrow R2's epoch to switch back or wipe Card B.
      if (
        runner.roomId !== preFetchRoomId ||
        runner.persistedOutboundRoomId !== preFetchPersistedRoomId ||
        runner.outboundRoomEpoch !== preFetchRoomEpoch
      ) {
        drainedToTip = false;
        runner.drainQueued = true;
        break;
      }
      const eventRoomId = page.room_id;
      const switchedDuringFetch = Boolean(
        runner.roomId && eventRoomId !== runner.roomId,
      );
      runner.anotherMeActorId = page.another_me_actor_id;
      runner.humanActorId = page.human_actor_id;
      if (switchedDuringFetch) {
        resetRunnerRoomState(runner, eventRoomId);
        if (previousSeq > 0) {
          // Re-fetch from seq 0 of the new Channel Room so early replies are not skipped.
          continue;
        }
      } else {
        runner.roomId = eventRoomId;
      }

      const roomWatermarkNeedsSync =
        runner.persistedOutboundRoomId !== eventRoomId;
      const pinnedSwitchExpected = {
        persistedRoomId: preFetchPersistedRoomId,
        roomEpoch: preFetchRoomEpoch,
      };

      if (page.items.length === 0) {
        const { nextSeq, clearTransition, clearSupersededCard } =
          resolveTrailingWatermarkCleanup(
            runner,
            eventRoomId,
            page.latest_room_seq,
          );
        if (roomWatermarkNeedsSync) {
          const switched = await confirmRoomSwitch(
            runner,
            deps,
            eventRoomId,
            nextSeq,
            clearTransition,
            pinnedSwitchExpected,
          );
          if (!switched) {
            drainedToTip = false;
            break;
          }
        } else if (
          page.latest_room_seq > runner.outboundSeq ||
          clearTransition ||
          clearSupersededCard
        ) {
          const advanced = await advanceWatermarkAndClearTransition(
            runner,
            deps,
            eventRoomId,
            nextSeq,
            clearTransition,
          );
          if (!advanced) {
            drainedToTip = false;
            break;
          }
        }
        if (!page.has_more || runner.outboundSeq <= previousSeq) {
          drainedToTip = !page.has_more;
          break;
        }
        continue;
      }

      // Pre-delivery CAS room-switch barrier: confirm cross-room switch in
      // TeamHub BEFORE sending any card or writing any WAL in the new room.
      if (roomWatermarkNeedsSync) {
        const switched = await confirmRoomSwitch(
          runner,
          deps,
          eventRoomId,
          runner.outboundSeq,
          false,
          pinnedSwitchExpected,
        );
        if (!switched) {
          drainedToTip = false;
          break;
        }
      }

      const pageEpoch = runner.outboundRoomEpoch;
      let blocked = false;
      let blockedAfterTipCardPersisted = false;
      for (let idx = 0; idx < page.items.length; idx += 1) {
        const event = page.items[idx]!;
        if (
          runner.roomId !== eventRoomId ||
          runner.outboundRoomEpoch !== pageEpoch
        ) {
          blocked = true;
          break;
        }
        const isTipEvent =
          !page.has_more &&
          idx === page.items.length - 1 &&
          event.room_seq >= page.latest_room_seq;
        const ok = await deliverChannelEvent(
          runner,
          event,
          isTipEvent
            ? {
                ...deliveryCtx,
                onTipCardPersisted: () => {
                  if (
                    runner.roomId === eventRoomId &&
                    runner.outboundRoomEpoch === pageEpoch &&
                    isRunnerOutboundCardSettled(runner)
                  ) {
                    runner.initialOutboundSynced = true;
                  }
                },
              }
            : deliveryCtx,
          eventRoomId,
        );
        if (
          !ok ||
          runner.roomId !== eventRoomId ||
          runner.outboundRoomEpoch !== pageEpoch
        ) {
          blocked = true;
          // If this is the tip event in the room and its card was already
          // durably persisted (only trailing media paused, e.g. 429), the
          // active card state is already caught up with TeamHub.
          if (
            isTipEvent &&
            runner.outboundRoomEpoch === pageEpoch &&
            isTipEventCardPersisted(runner, eventRoomId, event.room_seq)
          ) {
            blockedAfterTipCardPersisted = true;
          }
          break;
        }
        runner.persistedOutboundRoomId = eventRoomId;
      }
      if (
        blocked ||
        runner.roomId !== eventRoomId ||
        runner.outboundRoomEpoch !== pageEpoch
      ) {
        drainedToTip = blockedAfterTipCardPersisted;
        break;
      }
      const trailing = resolveTrailingWatermarkCleanup(
        runner,
        eventRoomId,
        page.latest_room_seq,
      );
      if (
        page.latest_room_seq > runner.outboundSeq ||
        runner.persistedOutboundRoomId !== eventRoomId ||
        trailing.clearTransition ||
        trailing.clearSupersededCard
      ) {
        const advanced = await advanceWatermarkAndClearTransition(
          runner,
          deps,
          eventRoomId,
          trailing.nextSeq,
          trailing.clearTransition,
        );
        if (!advanced) {
          drainedToTip = false;
          break;
        }
      }
      if (!page.has_more) {
        drainedToTip = true;
      }
      hasMore = page.has_more && runner.outboundSeq > previousSeq;
    }
    if (drainedToTip && isRunnerOutboundCardSettled(runner)) {
      runner.initialOutboundSynced = true;
    }
    if (hasRecoverableQuestionWal(runner)) {
      deps.enqueueQuestionWalRecovery(runner);
    }
  } while (
    runner.drainQueued &&
    !deps.isStopped() &&
    !runner.controller.signal.aborted
  );
}

/** Redeems a one-time pairing claim code against TeamHub and triggers drain on success. */
export async function executeRunnerPairingClaim(
  runner: {
    readonly bindingId: string;
    ownerExternalId: string | undefined;
  },
  claim: PairingClaimInput,
  deps: {
    readonly teamHub: ChannelsTeamHubClient;
    readonly onClaimed: () => void;
  },
): Promise<PairingClaimOutcome> {
  if (!deps.teamHub.claimPairing) {
    return { claimed: false, reason: "error" };
  }
  const result = await deps.teamHub.claimPairing(runner.bindingId, {
    sender_external_id: claim.senderExternalId,
    code: claim.code,
    ...(claim.remoteDisplayName
      ? { remote_display_name: claim.remoteDisplayName }
      : {}),
    ...(claim.adapterStatePatch
      ? { adapter_state_patch: claim.adapterStatePatch }
      : {}),
  });
  if (!result.ok) {
    if (result.retryable) {
      throw new Error(
        `TeamHub pairing claim failed (HTTP ${String(result.status)})`,
      );
    }
    return { claimed: false, reason: "error" };
  }
  if (result.value.claimed) {
    if (result.value.remote_user_id) {
      runner.ownerExternalId = result.value.remote_user_id;
    }
    deps.onClaimed();
  }
  return {
    claimed: result.value.claimed,
    ...(result.value.remote_user_id
      ? { remoteUserId: result.value.remote_user_id }
      : {}),
    ...(result.value.reason ? { reason: result.value.reason } : {}),
  };
}

/** Sends an authorized short notice through a live channel runner. */
export async function sendAuthorizedRunnerNotice(
  runner: OutboundRunnerState & { readonly controller: AbortController },
  text: string,
  deps: {
    readonly teamHub: ChannelsTeamHubClient;
    readonly isLive: () => boolean;
    readonly onBindingRevoked: (bindingId: string) => void;
  },
): Promise<void> {
  if (!deps.isLive()) return;
  const authCtx = {
    teamHub: deps.teamHub,
    onBindingRevoked: deps.onBindingRevoked,
  };
  const checkNoticeAuth = (sig?: AbortSignal) =>
    verifyRunnerAuthorized(
      sig && sig !== runner.signal
        ? {
            ...runner,
            signal: AbortSignal.any([runner.controller.signal, sig]),
          }
        : runner,
      authCtx,
    );
  if (!(await checkNoticeAuth(runner.controller.signal))) return;
  const notice = await runner.adapter.sendText({
    text,
    roomSeq: runner.outboundSeq,
    signal: runner.controller.signal,
    beforeAttempt: checkNoticeAuth,
  });
  if (notice.ok && notice.adapterStatePatch) {
    await deps.teamHub.reportStatus(runner.bindingId, {
      adapter_state_patch: notice.adapterStatePatch,
    });
  }
}

/** Sends a best-effort typing indicator on a live runner without blocking delivery. */
export function setRunnerTypingBestEffort(
  runner: OutboundRunnerState,
  active: boolean,
): void {
  if (
    !runner.adapter.capabilities.supportsTyping ||
    !runner.adapter.setTyping ||
    runner.signal?.aborted ||
    isNodeAirgapBlockingOutbound()
  ) {
    return;
  }
  try {
    void Promise.resolve(runner.adapter.setTyping(active, runner.signal)).catch(
      () => undefined,
    );
  } catch {
    // Typing indicator is best-effort and must not block delivery.
  }
}

/**
 * Executes a serialized inbound card button/modal action for a live runner,
 * recovering any pending question WAL first, performing epoch-guarded lazy
 * readback for unhydrated ref-only active cards, and checking target dominance.
 */
export async function executeRunnerCardAction(
  runner: OutboundRunnerState & {
    readonly handledCardExternalIds: Set<string>;
    readonly drainPromise: Promise<void> | undefined;
  },
  action: InboundCardAction,
  deps: {
    readonly logger: JsonLogger;
    readonly isLive: (signal?: AbortSignal) => boolean;
    readonly reconcilePendingQuestionDelivery: (
      signal?: AbortSignal,
    ) => Promise<QuestionWalRecoveryResult>;
    readonly refreshUnhydratedActiveCardRef?: (
      action: InboundCardAction,
      signal?: AbortSignal,
    ) => Promise<UnhydratedActiveCardRefRefreshResult>;
    readonly rememberHandledCard: (externalId: string) => void;
    readonly sendNotice: (text: string) => Promise<void>;
    readonly drainOutbound: () => Promise<void>;
    readonly tryHandlePendingCardReply: (
      externalId: string,
      senderExternalId: string,
      answerText: string,
      adapterStatePatch: Record<string, unknown> | undefined,
      allowTextDecisionReply: boolean,
      expectedTarget: ExpectedPendingCardTarget,
      signal?: AbortSignal,
    ) => Promise<PendingCardReplyResult>;
  },
): Promise<CardActionOutcome> {
  if (!deps.isLive(action.signal)) {
    return "error";
  }
  if (hasRecoverableQuestionWal(runner)) {
    const walRecovery = await deps.reconcilePendingQuestionDelivery(
      action.signal,
    );
    if (walRecovery === "deferred") {
      return "error";
    }
    if (walRecovery === "error") {
      return deps.isLive(action.signal) ? "deferred" : "error";
    }
    if (!deps.isLive(action.signal)) {
      return "error";
    }
  }
  if (runner.handledCardExternalIds.has(action.externalId)) {
    return "stale";
  }
  const blockedAction = detectSupersededCardActionBlock(
    runner,
    action.externalId,
    action.decisionId,
  );
  if (blockedAction) {
    deps.logger.log("warn", blockedAction.eventName, blockedAction.logFields);
    deps.rememberHandledCard(action.externalId);
    await deps.sendNotice(
      "That prompt was already answered or changed in Linger.",
    );
    return "stale";
  }
  let mismatchOutcome = checkCardActionTargetState(runner, action);
  if (
    mismatchOutcome &&
    deps.refreshUnhydratedActiveCardRef &&
    runner.initialOutboundSynced === true &&
    hasMatchingUnhydratedActiveCardRef(
      runner,
      buildCardActionDeferralProbe(runner, action),
    )
  ) {
    const refreshOutcome = await deps.refreshUnhydratedActiveCardRef(
      action,
      action.signal,
    );
    if (!deps.isLive(action.signal)) {
      return "error";
    }
    if (refreshOutcome === "stale") {
      return "stale";
    }
    if (refreshOutcome === "deferred") {
      if (!runner.drainPromise) {
        void deps.drainOutbound();
      }
      return "deferred";
    }
    mismatchOutcome = checkCardActionTargetState(runner, action);
  }
  if (mismatchOutcome) {
    if (mismatchOutcome === "deferred" && !runner.drainPromise) {
      void deps.drainOutbound();
    }
    return mismatchOutcome;
  }
  try {
    const result = await deps.tryHandlePendingCardReply(
      action.externalId,
      action.senderExternalId,
      action.answerText,
      action.adapterStatePatch,
      true,
      buildExpectedCardTarget(action),
      action.signal,
    );
    if (!result.handled) {
      return "stale";
    }
    return result.outcomeKind ?? "submitted";
  } catch {
    return "error";
  }
}

/**
 * Evaluates a text-based emoji approval reply through the shared reaction
 * approval hook and maps the result to inbound handler directives.
 */
export async function executeRunnerInboundEmojiReaction(
  reactionApproval: ChannelReactionApprovalHook,
  runnerView: ReactionApprovalRunnerView,
  inboundMsg: InboundChannelMessage,
  trimmedText: string,
  boundIntent: BoundReactionInboundIntent | undefined,
  intentSnapshot: readonly PersistedInboundIntentEntry[] | undefined,
): Promise<{
  readonly handled: boolean;
  readonly patchPersisted: boolean;
  readonly staleTarget: boolean;
  readonly stopProcessing: boolean;
}> {
  const mergedPatch =
    inboundMsg.adapterStatePatch || intentSnapshot
      ? {
          ...inboundMsg.adapterStatePatch,
          ...(intentSnapshot ? { inbound_intents: intentSnapshot } : {}),
        }
      : undefined;
  const reactionResult = await reactionApproval.handleReaction(
    runnerView,
    {
      reactionEventId: inboundMsg.externalId,
      senderExternalId: inboundMsg.senderExternalId,
      emoji: trimmedText,
      ...(boundIntent
        ? {
            targetDecisionId: boundIntent.decisionId,
            expectedVersion: boundIntent.version,
            ...(boundIntent.digest
              ? { expectedPayloadDigest: boundIntent.digest }
              : {}),
          }
        : {}),
      receivedAtMs: inboundMsg.receivedAtMs,
      ...(mergedPatch ? { adapterStatePatch: mergedPatch } : {}),
    },
    { allowShortcodes: false },
  );
  return {
    handled: reactionResult.handled,
    patchPersisted: reactionResult.patchPersisted,
    staleTarget:
      boundIntent !== undefined &&
      (reactionResult.outcome === "rejected_target_mismatch" ||
        reactionResult.outcome === "rejected_digest_mismatch" ||
        reactionResult.outcome === "ignored"),
    stopProcessing:
      reactionResult.outcome === "rejected_owner_mismatch" ||
      reactionResult.outcome === "rejected_missing_digest" ||
      reactionResult.outcome === "rejected_digest_mismatch" ||
      reactionResult.outcome === "rejected_unsupported_card",
  };
}

/**
 * Forwards an adapter status report (or conditional runtime-clear check) to
 * TeamHub while guarding against stopped, aborted, or revoked runners.
 */
export async function handleRunnerAdapterStatus(
  runner: OutboundRunnerState & { readonly controller: AbortController },
  update: AdapterStatusUpdate,
  deps: {
    readonly teamHub: ChannelsTeamHubClient;
    readonly isLive: (signal?: AbortSignal) => boolean;
  },
  callSignal?: AbortSignal,
): Promise<AdapterStatusWriteOutcome> {
  if (!deps.isLive(callSignal)) {
    return { ok: false, reason: "not_found", status: 0 };
  }
  const effectiveSignal =
    callSignal && callSignal !== runner.controller.signal
      ? AbortSignal.any([runner.controller.signal, callSignal])
      : runner.controller.signal;
  const reportDetailed = (
    bindingId: string,
    report: InternalIMChannelStatusReport,
    sig?: AbortSignal,
  ): Promise<AdapterStatusWriteOutcome> => {
    if (sig?.aborted) {
      return Promise.resolve({ ok: false, reason: "conflict", status: 409 });
    }
    return reportStatusDetailedOrFallback(deps.teamHub, bindingId, report, sig);
  };
  if (update.conditionalRuntimeClear) {
    return runConditionalAdapterStatusClear(runner, update, {
      teamHub: deps.teamHub,
      signal: effectiveSignal,
      buildReport: buildAdapterStatusReport,
      reportDetailed: (bindingId, report, sig) =>
        reportDetailed(bindingId, report, sig ?? effectiveSignal),
    });
  }
  syncRunnerRateLimitFromAdapterStatus(runner, update);
  return reportDetailed(
    runner.bindingId,
    buildAdapterStatusReport(update),
    effectiveSignal,
  );
}

/**
 * Reads the authoritative TeamHub `adapter_state` for a live runner.
 */
export async function readRunnerAdapterStateFromTeamHub(
  runner: OutboundRunnerState & { readonly controller: AbortController },
  deps: {
    readonly teamHub: ChannelsTeamHubClient;
    readonly isLive: (signal?: AbortSignal) => boolean;
  },
  signal?: AbortSignal,
): Promise<AdapterStateReadResult> {
  if (!deps.isLive(signal)) {
    return { status: "not_found" };
  }
  const effectiveSig =
    signal && signal !== runner.controller.signal
      ? AbortSignal.any([runner.controller.signal, signal])
      : runner.controller.signal;
  const res = await readAuthoritativeBindingForIntentReconcile(
    deps.teamHub,
    runner.bindingId,
    effectiveSig,
  );
  if (res.status === "error") return { status: "error" };
  if (res.status === "missing") return { status: "not_found" };
  return { status: "ok", adapterState: res.binding.adapter_state };
}

/**
 * Runs bounded shutdown intent flush + disk snapshot persistence after all
 * runners have stopped. On dual failure (TeamHub 503 + disk persist failure)
 * leaving unpersisted confirmed settlements in memory (R16-P1-4), preserves
 * the ledger WITHOUT disposing it and throws `ShutdownFlushIncompleteError`
 * so callers can retry `stop()` or flush safely without silent loss.
 */
export async function finalizeSupervisorShutdownFlush(params: {
  readonly pending: readonly Promise<unknown>[];
  readonly intentLedger: OutboundIntentRecoveryLedger;
  readonly flushDeps: IntentLedgerFlushDeps;
  readonly logger: JsonLogger;
  readonly onIncomplete: () => void;
}): Promise<void> {
  await Promise.allSettled(params.pending);
  try {
    await params.intentLedger.flushAll(params.flushDeps);
  } catch {
    // Bounded flush errors are reflected by remaining unpersisted ledger entries.
  }
  params.intentLedger.persistSnapshot();
  const unpersistedCount = params.intentLedger.getUnpersistedPendingCount();
  if (unpersistedCount > 0) {
    params.logger.log("error", "channels.shutdown_flush_incomplete", {
      unpersisted_pending_count: unpersistedCount,
    });
    params.onIncomplete();
    throw new ShutdownFlushIncompleteError(unpersistedCount);
  }
  params.intentLedger.dispose();
}

/** Builds the default provider-registry adapter factory for `ChannelSupervisor`. */
export function createDefaultSupervisorAdapterFactory(
  logger: JsonLogger,
  registry: ChannelProviderRegistry,
  fetchImpl?: typeof fetch,
): (binding: InternalIMChannelBinding) => ChannelAdapter | undefined {
  return (binding: InternalIMChannelBinding): ChannelAdapter | undefined =>
    registry.createAdapter(binding, {
      logger,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
}

/** Wraps a live runner in a `ReactionApprovalRunnerView` for inbound reaction hooks. */
export function buildReactionApprovalRunnerView(
  runner: OutboundRunnerState & { ownerExternalId: string | undefined },
  sendNotice: (text: string) => Promise<void>,
): ReactionApprovalRunnerView {
  return {
    bindingId: runner.bindingId,
    provider: runner.adapter.provider,
    get ownerExternalId() {
      return runner.ownerExternalId;
    },
    get pendingCard() {
      return runner.pendingCard;
    },
    set pendingCard(next: PendingCardState | undefined) {
      runner.pendingCard = next;
      runner.adapter.syncPendingCard?.(next);
    },
    sendNotice,
    setTypingBestEffort: (active: boolean) => {
      setRunnerTypingBestEffort(runner, active);
    },
  };
}
