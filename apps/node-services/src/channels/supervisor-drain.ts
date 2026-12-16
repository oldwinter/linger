import type { JsonLogger } from "@linger/service-kit/node";

import {
  deliverChannelEvent,
  type OutboundRunnerState,
} from "./outbound-delivery.js";
import {
  applyCommittedWatermarkCleanup,
  buildRoomSwitchStatusReport,
  buildWatermarkAdvanceReport,
  hasRecoverableQuestionWal,
  isRunnerOutboundCardSettled,
  isTipEventCardPersisted,
  recordCommittedRoomSwitchOnRunner,
  resetRunnerRoomState,
  resolveTrailingWatermarkCleanup,
  type ConfirmedBindingEpoch,
} from "./supervisor-room-state.js";
import type { ChannelsTeamHubClient } from "./teamhub-client.js";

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
  const requestedEpoch = runner.outboundRoomEpoch;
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
    runner.roomId !== eventRoomId ||
    (requestedEpoch !== undefined &&
      runner.outboundRoomEpoch !== undefined &&
      runner.outboundRoomEpoch > requestedEpoch)
  ) {
    return false;
  }
  runner.outboundSeq = nextSeq;
  runner.persistedOutboundRoomId = eventRoomId;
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
  };
  do {
    runner.drainQueued = false;
    let hasMore = true;
    let drainedToTip = false;
    while (hasMore && !deps.isStopped() && !runner.controller.signal.aborted) {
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
