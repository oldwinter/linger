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

/**
 * Performs a room- and epoch-guarded authoritative read-back from TeamHub when
 * local runner state holds only an unhydrated `initialActiveCardRef` (e.g.
 * Card C preserved ref-only after B's settlement) BEFORE any callback may be
 * declared `"stale"` (which would strip valid Discord buttons).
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
  const matchesPreEpochAndLive = (): boolean =>
    deps.isLive(signal) &&
    runner.roomId === preRoomId &&
    runner.persistedOutboundRoomId === prePersistedRoomId &&
    runner.outboundRoomEpoch === preEpoch;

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

  const dbCard = parsePendingCardState(binding.pending_card);
  const dbRefRaw = binding.adapter_state?.active_card_ref;
  const dbRefParsed = parseRunnerPersistedCardRef(dbRefRaw);
  const dbRef =
    dbRefParsed !== undefined
      ? (dbRefRaw as Record<string, unknown>)
      : undefined;

  if (dbCard) {
    if (cardMatchesTarget(dbCard)) {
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
    if (!matchesPreEpochAndLive()) {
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
  // bounded same-room outbound readback to recover full card metadata once
  // cold-start sync has settled.
  if (runner.initialOutboundSynced === true && preRoomId) {
    const effectiveWatermark = Math.max(dbWatermark, runner.outboundSeq);
    const afterSeq = Math.max(0, effectiveWatermark - 20);
    const page = await deps.teamHub
      .listOutbound(runner.bindingId, afterSeq, 50)
      .catch(() => undefined);
    if (!matchesPreEpochAndLive()) {
      return "deferred";
    }
    if (page && page.room_id === preRoomId) {
      for (let i = page.items.length - 1; i >= 0; i -= 1) {
        const item = page.items[i];
        if (!item?.card || item.card.decision_id !== targetDecisionId) {
          continue;
        }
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
          runner.pendingCard = hydratedCard;
          runner.initialActiveCardRef = dbRef;
          runner.adapter.syncAdapterCardState?.(binding.adapter_state);
          runner.adapter.syncPendingCard?.(hydratedCard);
          return "hydrated";
        }
      }
    }
  }

  // Card C is still open and authoritative in this room/epoch, but full card
  // metadata could not be hydrated yet: defer without stripping valid buttons.
  runner.initialActiveCardRef = dbRef;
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
