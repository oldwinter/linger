import {
  formatPendingCard,
  type PendingCardState,
} from "@linger/service-kit/channel-bridge";

import type {
  CardCallbackDeferralProbe,
  InboundCardAction,
} from "./adapter.js";
import type { OutboundRunnerState } from "./outbound-delivery-helpers.js";
import { readAuthoritativeBindingForIntentReconcile } from "./outbound-intent-ledger.js";
import {
  attachPendingCardOriginMeta,
  parsePendingCardState,
} from "./pending-card-codec.js";
import {
  attachPendingApprovalReactionMeta,
  extractPendingApprovalReactionMeta,
} from "./reaction-approval-lingerx.js";
import {
  hasMatchingUnhydratedActiveCardRef,
  isPendingCardSuperseded,
  normalizeRoomEpoch,
  parseRunnerPersistedCardRef,
} from "./supervisor-room-state.js";
import type { ChannelsTeamHubClient } from "./teamhub-client.js";

export type UnhydratedActiveCardRefRefreshResult =
  | "hydrated"
  | "deferred"
  | "stale";

export interface UnhydratedCardRefRefreshDeps {
  readonly teamHub: ChannelsTeamHubClient;
  readonly isLive: (signal?: AbortSignal) => boolean;
  readonly reconcileBestEffort?: () => void;
}

const MAX_READBACK_PAGES = 3;

/**
 * Performs a room-, epoch-, card-identity-, and watermark-guarded authoritative
 * read-back from TeamHub when local runner state holds only an unhydrated
 * `initialActiveCardRef` (e.g. Card C preserved ref-only after B's settlement)
 * BEFORE any callback may be declared `"stale"` (which would strip valid
 * Discord buttons).
 *
 * R15-P1-6 invariant: Samples `(roomId, persistedOutboundRoomId, roomEpoch,
 * targetDecisionId, expectedRef/card identity, preWatermark)` BEFORE the first
 * await and synchronously re-verifies after EVERY async hop AND immediately
 * before hydrating C onto `runner` or `runner.adapter`, guaranteeing a stale C
 * readback can NEVER overwrite a newer Card D committed in the same room/epoch.
 */
export async function refreshUnhydratedActiveCardRefFromTeamHub(
  runner: OutboundRunnerState,
  target: {
    readonly decisionId?: string | undefined;
    readonly tag?: string | undefined;
    readonly kind?: "approval" | "question" | undefined;
    readonly expectedVersion?: number | undefined;
    readonly stepIndex?: number | undefined;
  },
  deps: UnhydratedCardRefRefreshDeps,
  signal?: AbortSignal,
): Promise<UnhydratedActiveCardRefRefreshResult> {
  const initialRefParsed = parseRunnerPersistedCardRef(
    runner.initialActiveCardRef,
  );
  const targetDecisionId =
    target.decisionId?.trim() ||
    (initialRefParsed && (!target.tag || initialRefParsed.tag === target.tag)
      ? initialRefParsed.decisionId
      : undefined);
  if (!targetDecisionId) {
    return "deferred";
  }

  const preRoomId = runner.roomId;
  const prePersistedRoomId = runner.persistedOutboundRoomId;
  const preEpoch = runner.outboundRoomEpoch;
  const preWatermark = runner.outboundSeq;
  const prePendingCardId = runner.pendingCard?.decisionId;
  const prePendingCardVersion = runner.pendingCard?.version;
  const prePendingCardStepIndex =
    runner.pendingCard?.kind === "question"
      ? runner.pendingCard.currentIndex
      : undefined;
  const preRefDecisionId = initialRefParsed?.decisionId;
  const preRefVersion = initialRefParsed?.version;
  const preRefStepIndex = initialRefParsed?.stepIndex;

  const matchesPreEpochAndLive = (): boolean =>
    deps.isLive(signal) &&
    runner.roomId === preRoomId &&
    runner.persistedOutboundRoomId === prePersistedRoomId &&
    runner.outboundRoomEpoch === preEpoch;

  const isReadbackTargetStillCurrent = (opts?: {
    readonly hydratedCard?: PendingCardState | undefined;
    readonly itemRoomSeq?: number | undefined;
    readonly snapshotWatermark?: number | undefined;
  }): boolean => {
    if (!matchesPreEpochAndLive()) {
      return false;
    }
    if (runner.outboundSeq > preWatermark) {
      return false;
    }
    if (
      opts?.snapshotWatermark !== undefined &&
      runner.outboundSeq > opts.snapshotWatermark
    ) {
      return false;
    }
    const curCard = runner.pendingCard;
    if (curCard) {
      if (curCard.decisionId !== targetDecisionId) {
        return false;
      }
      const curStep =
        curCard.kind === "question" ? curCard.currentIndex : undefined;
      if (
        (target.expectedVersion !== undefined &&
          curCard.version > target.expectedVersion) ||
        (prePendingCardId === targetDecisionId &&
          prePendingCardVersion !== undefined &&
          curCard.version > prePendingCardVersion) ||
        (target.stepIndex !== undefined &&
          curStep !== undefined &&
          curStep > target.stepIndex) ||
        (prePendingCardId === targetDecisionId &&
          prePendingCardStepIndex !== undefined &&
          curStep !== undefined &&
          curStep > prePendingCardStepIndex)
      ) {
        return false;
      }
    }
    const curRefParsed = parseRunnerPersistedCardRef(
      runner.initialActiveCardRef,
    );
    if (curRefParsed) {
      if (curRefParsed.decisionId !== targetDecisionId) {
        return false;
      }
      if (
        (target.expectedVersion !== undefined &&
          curRefParsed.version !== undefined &&
          curRefParsed.version > target.expectedVersion) ||
        (preRefDecisionId === targetDecisionId &&
          preRefVersion !== undefined &&
          curRefParsed.version !== undefined &&
          curRefParsed.version > preRefVersion) ||
        (target.stepIndex !== undefined &&
          curRefParsed.stepIndex !== undefined &&
          curRefParsed.stepIndex > target.stepIndex) ||
        (preRefDecisionId === targetDecisionId &&
          preRefStepIndex !== undefined &&
          curRefParsed.stepIndex !== undefined &&
          curRefParsed.stepIndex > preRefStepIndex)
      ) {
        return false;
      }
    } else if (preRefDecisionId === targetDecisionId) {
      return false;
    }
    if (
      runner.pendingCardTransition &&
      (!preRoomId || runner.pendingCardTransition.roomId === preRoomId) &&
      runner.pendingCardTransition.decisionId !== targetDecisionId
    ) {
      return false;
    }
    if (
      runner.pendingQuestionDelivery &&
      (!preRoomId ||
        !runner.pendingQuestionDelivery.roomId ||
        runner.pendingQuestionDelivery.roomId === preRoomId) &&
      runner.pendingQuestionDelivery.decisionId !== targetDecisionId &&
      (opts?.itemRoomSeq === undefined ||
        runner.pendingQuestionDelivery.roomSeq === undefined ||
        runner.pendingQuestionDelivery.roomSeq >= opts.itemRoomSeq)
    ) {
      return false;
    }
    if (
      runner.outboundProgress &&
      (!preRoomId || runner.outboundProgress.roomId === preRoomId)
    ) {
      const progRef = parseRunnerPersistedCardRef(
        runner.outboundProgress.cardStatePatch?.active_card_ref,
      );
      if (progRef && progRef.decisionId !== targetDecisionId) {
        return false;
      }
      if (
        runner.outboundProgress.cardSent &&
        opts?.itemRoomSeq !== undefined &&
        runner.outboundProgress.roomSeq > opts.itemRoomSeq
      ) {
        return false;
      }
    }
    if (
      opts?.hydratedCard &&
      isPendingCardSuperseded(runner, opts.hydratedCard)
    ) {
      return false;
    }
    return true;
  };

  const cardMatchesTarget = (card: PendingCardState): boolean =>
    card.decisionId === targetDecisionId &&
    (target.kind === undefined || card.kind === target.kind) &&
    (target.expectedVersion === undefined ||
      card.version === target.expectedVersion) &&
    (target.stepIndex === undefined ||
      (card.kind === "question" && card.currentIndex === target.stepIndex));

  const readRes = await readAuthoritativeBindingForIntentReconcile(
    deps.teamHub,
    runner.bindingId,
    signal,
  );
  if (!matchesPreEpochAndLive()) {
    return "deferred";
  }
  if (readRes.status === "error") {
    return "deferred";
  }
  if (readRes.status === "missing") {
    deps.reconcileBestEffort?.();
    return "stale";
  }

  const binding = readRes.binding;
  const dbRoomId = binding.another_me_room_id || binding.outbound_room_id;
  const dbEpoch = normalizeRoomEpoch(binding.outbound_room_epoch);
  const dbWatermark =
    !binding.outbound_room_id || binding.outbound_room_id === dbRoomId
      ? binding.outbound_room_seq
      : 0;

  // Reject stale lower-epoch or lower-watermark snapshots without declaring stale.
  if (preEpoch !== undefined && dbEpoch !== undefined && dbEpoch < preEpoch) {
    return "deferred";
  }
  if (
    preRoomId &&
    dbRoomId === preRoomId &&
    (preEpoch === undefined || dbEpoch === undefined || dbEpoch === preEpoch) &&
    dbWatermark < runner.outboundSeq
  ) {
    return "deferred";
  }
  // Authoritative binding moved to another room or newer epoch -> target is stale.
  if (
    (preRoomId && dbRoomId && dbRoomId !== preRoomId) ||
    (preEpoch !== undefined && dbEpoch !== undefined && dbEpoch > preEpoch)
  ) {
    deps.reconcileBestEffort?.();
    return "stale";
  }
  if (!isReadbackTargetStillCurrent({ snapshotWatermark: dbWatermark })) {
    return "deferred";
  }

  const dbCard = parsePendingCardState(binding.pending_card);
  const dbRefRaw = binding.adapter_state?.active_card_ref;
  const dbRefParsed = parseRunnerPersistedCardRef(dbRefRaw);
  const dbRef =
    dbRefParsed !== undefined
      ? (dbRefRaw as Record<string, unknown>)
      : undefined;

  if (dbCard) {
    if (cardMatchesTarget(dbCard)) {
      if (
        !isReadbackTargetStillCurrent({
          hydratedCard: dbCard,
          snapshotWatermark: dbWatermark,
        })
      ) {
        return "deferred";
      }
      runner.pendingCard = dbCard;
      runner.initialActiveCardRef = dbRef;
      runner.adapter.syncAdapterCardState?.(binding.adapter_state);
      runner.adapter.syncPendingCard?.(dbCard);
      return "hydrated";
    }
    if (!isPendingCardSuperseded(runner, dbCard)) {
      runner.pendingCard = dbCard;
      runner.initialActiveCardRef = dbRef;
      runner.adapter.syncAdapterCardState?.(binding.adapter_state);
      runner.adapter.syncPendingCard?.(dbCard);
    }
    return "stale";
  }

  const dbRefMatchesTarget = Boolean(
    dbRefParsed &&
    dbRefParsed.decisionId === targetDecisionId &&
    (target.kind === undefined ||
      dbRefParsed.kind === undefined ||
      dbRefParsed.kind === target.kind) &&
    (target.expectedVersion === undefined ||
      dbRefParsed.version === undefined ||
      dbRefParsed.version === target.expectedVersion) &&
    (target.stepIndex === undefined ||
      dbRefParsed.stepIndex === undefined ||
      dbRefParsed.stepIndex === target.stepIndex),
  );
  if (!dbRefMatchesTarget) {
    runner.pendingCard = undefined;
    runner.adapter.syncPendingCard?.(undefined);
    runner.initialActiveCardRef = dbRef;
    runner.adapter.syncAdapterCardState?.(
      binding.adapter_state ?? { active_card_ref: null },
    );
    return "stale";
  }

  if (deps.teamHub.checkDecisionOpen) {
    const openState = await deps.teamHub
      .checkDecisionOpen(runner.bindingId, targetDecisionId)
      .catch(() => "error" as const);
    if (!isReadbackTargetStillCurrent({ snapshotWatermark: dbWatermark })) {
      return "deferred";
    }
    if (openState === "error") {
      return "deferred";
    }
    if (openState === "closed") {
      const currentRefParsed = parseRunnerPersistedCardRef(
        runner.initialActiveCardRef,
      );
      if (currentRefParsed?.decisionId === targetDecisionId) {
        runner.initialActiveCardRef = undefined;
      }
      return "stale";
    }
  }

  // Confirmed open ref-only Card C in current (roomId, roomEpoch): attempt
  // bounded same-room outbound pagination readback to recover full card
  // metadata once cold-start sync has settled, re-verifying after EVERY await
  // and immediately before hydrating so a newer Card D is NEVER overwritten.
  if (runner.initialOutboundSynced === true && preRoomId) {
    const effectiveWatermark = Math.max(dbWatermark, runner.outboundSeq);
    let cursor = Math.max(0, effectiveWatermark - 20);
    let matchedCard: PendingCardState | undefined;
    let matchedItemSeq: number | undefined;
    let supersededByNewerCardInHistory = false;

    for (let pageIdx = 0; pageIdx < MAX_READBACK_PAGES; pageIdx += 1) {
      if (!isReadbackTargetStillCurrent({ snapshotWatermark: dbWatermark })) {
        return "deferred";
      }
      const page = await deps.teamHub
        .listOutbound(runner.bindingId, cursor, 50)
        .catch(() => undefined);
      if (!isReadbackTargetStillCurrent({ snapshotWatermark: dbWatermark })) {
        return "deferred";
      }
      if (!page || page.room_id !== preRoomId || page.items.length === 0) {
        break;
      }
      let maxSeqInPage = cursor;
      for (const item of page.items) {
        if (item.room_seq > maxSeqInPage) {
          maxSeqInPage = item.room_seq;
        }
        if (!item.card) continue;
        if (item.card.decision_id === targetDecisionId) {
          const formatted = formatPendingCard(item.card, runner.humanActorId);
          if (!formatted) continue;
          const basePending = item.message_id
            ? { ...formatted.state, messageId: item.message_id }
            : formatted.state;
          const hydratedCard = attachPendingCardOriginMeta(
            attachPendingApprovalReactionMeta(
              basePending,
              extractPendingApprovalReactionMeta(item.card),
            ),
            { roomId: page.room_id, roomSeq: item.room_seq },
          );
          if (cardMatchesTarget(hydratedCard)) {
            matchedCard = hydratedCard;
            matchedItemSeq = item.room_seq;
            supersededByNewerCardInHistory = false;
          }
        } else if (
          matchedItemSeq !== undefined &&
          item.room_seq > matchedItemSeq
        ) {
          supersededByNewerCardInHistory = true;
        }
      }
      if (!page.has_more || maxSeqInPage <= cursor) {
        break;
      }
      cursor = maxSeqInPage;
    }

    if (
      matchedCard &&
      matchedItemSeq !== undefined &&
      !supersededByNewerCardInHistory
    ) {
      if (
        !isReadbackTargetStillCurrent({
          hydratedCard: matchedCard,
          itemRoomSeq: matchedItemSeq,
          snapshotWatermark: dbWatermark,
        })
      ) {
        return "deferred";
      }
      runner.pendingCard = matchedCard;
      runner.initialActiveCardRef = dbRef;
      runner.adapter.syncAdapterCardState?.(binding.adapter_state);
      runner.adapter.syncPendingCard?.(matchedCard);
      return "hydrated";
    }
  }

  // Card C is still open and authoritative in this room/epoch, but full card
  // metadata could not be hydrated yet: defer without stripping valid buttons,
  // and ONLY touch `runner.initialActiveCardRef` if target C is still current.
  if (isReadbackTargetStillCurrent({ snapshotWatermark: dbWatermark })) {
    runner.initialActiveCardRef = dbRef;
  }
  return "deferred";
}

/** Creates an action-scoped refresher callback for `executeRunnerCardAction`. */
export function createRunnerCardActionRefresher(
  runner: OutboundRunnerState,
  deps: UnhydratedCardRefRefreshDeps,
): (
  action: InboundCardAction,
  signal?: AbortSignal,
) => Promise<UnhydratedActiveCardRefRefreshResult> {
  return (action, signal) =>
    refreshUnhydratedActiveCardRefFromTeamHub(
      runner,
      {
        decisionId: action.decisionId,
        ...(action.expectedVersion !== undefined
          ? { expectedVersion: action.expectedVersion }
          : {}),
        ...(action.stepIndex !== undefined
          ? { stepIndex: action.stepIndex }
          : {}),
      },
      deps,
      signal,
    );
}

/** Enqueues an epoch-guarded background card-ref readback onto `runner.inboundChain`. */
export function enqueueRunnerUnhydratedCardRefRefresh(
  runner: OutboundRunnerState & { inboundChain: Promise<unknown> },
  probe: CardCallbackDeferralProbe,
  deps: UnhydratedCardRefRefreshDeps,
): void {
  if (!deps.isLive()) return;
  const run = runner.inboundChain.then(async () => {
    if (!deps.isLive() || !hasMatchingUnhydratedActiveCardRef(runner, probe)) {
      return;
    }
    await refreshUnhydratedActiveCardRefFromTeamHub(
      runner,
      {
        ...(probe.decisionId ? { decisionId: probe.decisionId } : {}),
        tag: probe.tag,
        kind: probe.kind,
        expectedVersion: probe.version,
        ...(probe.stepIndex !== undefined
          ? { stepIndex: probe.stepIndex }
          : {}),
      },
      deps,
    );
  });
  runner.inboundChain = run.catch(() => undefined);
}
