import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import { isRateLimitRuntimeErrorCode, type ChannelAdapter } from "./adapter.js";
import { extractPersistedActiveCardRef } from "./card-ref.js";
import type { PersistedOwnConflictFallback } from "./outbound-intent-ledger-store.js";
export type { PersistedOwnConflictFallback };
import {
  parseOutboundEventProgress,
  serializeOutboundEventProgress,
  stripTransientOutboundProgressFields,
  type OutboundEventProgress,
  type OutboundInFlightIntent,
  type PendingOutboundFailureReport,
} from "./outbound-progress.js";
import {
  parsePendingCardState,
  parsePendingCardTransition,
  parsePendingQuestionDeliveryProgress,
  readPendingCardOriginMeta,
  type PendingCardTransition,
  type PendingQuestionDeliveryProgress,
} from "./pending-card-codec.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelStatusReport,
  StatusReportOutcome,
} from "./teamhub-client.js";

const DEFAULT_READBACK_TIMEOUT_MS = 2_500;
export const LEDGER_RETRY_DELAY_MS = 250;
export const CONFLICT_READBACK_KEY = "__conflict_readback__";

/**
 * Thrown by `ChannelSupervisor.stop()` when bounded shutdown flush exhausts
 * while TeamHub and local ledger persistence both fail, leaving unpersisted
 * confirmed settlements in memory that MUST NOT be silently disposed.
 */
export class ShutdownFlushIncompleteError extends Error {
  readonly code = "SHUTDOWN_FLUSH_INCOMPLETE" as const;
  readonly unpersistedPendingCount: number;

  constructor(unpersistedPendingCount: number) {
    super(
      `ChannelSupervisor shutdown flush incomplete: ${String(unpersistedPendingCount)} unpersisted outbound intent settlement(s) remain in memory`,
    );
    this.name = "ShutdownFlushIncompleteError";
    this.unpersistedPendingCount = unpersistedPendingCount;
  }
}

export interface RunnerCardStateSnapshot {
  readonly roomId: string | undefined;
  readonly roomEpoch: number | undefined;
  readonly watermark: number;
  readonly pendingCardKey: string | undefined;
  readonly activeCardRefKey: string | undefined;
  readonly adapterCardRefKey?: string | undefined;
}

function pendingCardIdentityKey(
  card: PendingCardState | undefined,
): string | undefined {
  if (!card) return undefined;
  return `${card.decisionId}\0${card.kind}\0${String(card.version)}\0${
    card.kind === "question" ? String(card.currentIndex) : ""
  }\0${card.messageId ?? ""}`;
}

function activeCardRefIdentityKey(
  ref: Record<string, unknown> | undefined,
): string | undefined {
  if (!ref) return undefined;
  const decisionId =
    typeof ref.decisionId === "string" && ref.decisionId.trim()
      ? ref.decisionId.trim()
      : undefined;
  if (!decisionId) return undefined;
  const kind = typeof ref.kind === "string" ? ref.kind : "";
  const version =
    typeof ref.version === "number" && Number.isSafeInteger(ref.version)
      ? String(ref.version)
      : "";
  const rawStep = ref.stepIndex ?? ref.questionIndex;
  const step =
    typeof rawStep === "number" && Number.isSafeInteger(rawStep)
      ? String(rawStep)
      : "";
  const msgId =
    typeof ref.messageId === "string"
      ? ref.messageId.trim()
      : typeof ref.messageId === "number" && Number.isSafeInteger(ref.messageId)
        ? String(ref.messageId)
        : "";
  return `${decisionId}\0${kind}\0${version}\0${step}\0${msgId}`;
}

function resolveLiveAdapterCardRefKey(
  runner: Pick<IntentLedgerRunnerTarget, "pendingCard" | "adapter">,
): string | undefined {
  if (!runner.pendingCard) return undefined;
  const liveRef = extractPersistedActiveCardRef(
    runner.adapter?.getPendingCardStatePatch?.(runner.pendingCard),
  );
  return activeCardRefIdentityKey(liveRef);
}

/**
 * Samples `(roomId, roomEpoch, watermark, pendingCardIdentity, activeCardRefIdentity,
 * adapterCardRefIdentity)` right before an async card-clear/settlement write so a
 * delayed 200 OK can NEVER clear or overwrite a newer Card D aligned concurrently in
 * the same room/epoch or regress the outbound watermark.
 */
export function captureRunnerCardStateSnapshot(
  runner: Pick<
    IntentLedgerRunnerTarget,
    | "roomId"
    | "outboundRoomEpoch"
    | "outboundSeq"
    | "pendingCard"
    | "initialActiveCardRef"
    | "adapter"
  >,
): RunnerCardStateSnapshot {
  return {
    roomId: runner.roomId,
    roomEpoch: runner.outboundRoomEpoch,
    watermark: runner.outboundSeq,
    pendingCardKey: pendingCardIdentityKey(runner.pendingCard),
    activeCardRefKey: activeCardRefIdentityKey(runner.initialActiveCardRef),
    adapterCardRefKey: resolveLiveAdapterCardRefKey(runner),
  };
}

/**
 * Returns true when `runner` has moved to a different room/epoch, changed its
 * watermark outside `[snapshot.watermark, maxAllowedWatermark]` (or moved from
 * `snapshot.watermark` when `maxAllowedWatermark` is omitted), or changed its
 * aligned `pendingCard`, `initialActiveCardRef`, or live adapter card ref since
 * `snapshot` was sampled.
 */
export function hasRunnerCardStateDrifted(
  runner: Pick<
    IntentLedgerRunnerTarget,
    | "roomId"
    | "outboundRoomEpoch"
    | "outboundSeq"
    | "pendingCard"
    | "initialActiveCardRef"
    | "adapter"
  >,
  snapshot: RunnerCardStateSnapshot,
  maxAllowedWatermark?: number,
): boolean {
  if (
    runner.roomId !== snapshot.roomId ||
    runner.outboundRoomEpoch !== snapshot.roomEpoch
  ) {
    return true;
  }
  if (maxAllowedWatermark === undefined) {
    if (runner.outboundSeq !== snapshot.watermark) {
      return true;
    }
  } else if (
    runner.outboundSeq < snapshot.watermark ||
    runner.outboundSeq > maxAllowedWatermark
  ) {
    return true;
  }
  if (
    pendingCardIdentityKey(runner.pendingCard) !== snapshot.pendingCardKey ||
    activeCardRefIdentityKey(runner.initialActiveCardRef) !==
      snapshot.activeCardRefKey
  ) {
    return true;
  }
  if (
    "adapterCardRefKey" in snapshot &&
    resolveLiveAdapterCardRefKey(runner) !== snapshot.adapterCardRefKey
  ) {
    return true;
  }
  return false;
}

export type PendingOutboundIntentSettlementKind =
  | "zero_post_revoke"
  | "post_2xx_checkpoint";

export type PendingOutboundIntentState =
  | "pending_write"
  | "needs_readback"
  | "foreign_intent_watch";

export interface ForeignOutboundIntentWatch {
  readonly intentId?: string | undefined;
  readonly conflictedIntentId?: string | undefined;
  readonly roomId: string;
  readonly roomSeq: number;
  readonly roomEpoch?: number | undefined;
  readonly pendingReadback?: boolean | undefined;
}

export interface PendingOutboundIntentSettlement {
  readonly entrySeq?: number | undefined;
  readonly kind: PendingOutboundIntentSettlementKind;
  readonly state: PendingOutboundIntentState;
  readonly bindingId: string;
  readonly intentId: string;
  readonly foreignIntentId?: string | undefined;
  readonly roomId: string;
  readonly roomSeq: number;
  readonly roomEpoch: number | undefined;
  readonly confirmedProgress: OutboundEventProgress;
  readonly adapterStatePatch?: Record<string, unknown>;
  readonly advanceWatermarkSeq?: number | undefined;
  readonly clearOutboundProgress?: boolean | undefined;
  readonly closedDecisionId?: string | undefined;
  readonly clearTransition?: boolean | undefined;
  readonly clearStaleQuestionDelivery?: boolean | undefined;
  readonly clearActiveCardRef?: boolean | undefined;
  readonly ownFallback?: PersistedOwnConflictFallback | undefined;
  readonly failureReport?: PendingOutboundFailureReport;
  readonly watchPolls?: number | undefined;
  readonly diskPersisted?: boolean | undefined;
  readonly updatedAt: number;
}

export interface RecordPendingOutboundIntentInput {
  readonly kind: PendingOutboundIntentSettlementKind;
  readonly bindingId: string;
  readonly intentId: string;
  readonly roomId: string;
  readonly roomSeq: number;
  readonly roomEpoch: number | undefined;
  readonly confirmedProgress: OutboundEventProgress;
  readonly adapterStatePatch?: Record<string, unknown>;
  readonly advanceWatermarkSeq?: number | undefined;
  readonly clearOutboundProgress?: boolean | undefined;
  readonly closedDecisionId?: string | undefined;
  readonly clearTransition?: boolean | undefined;
  readonly clearStaleQuestionDelivery?: boolean | undefined;
  readonly clearActiveCardRef?: boolean | undefined;
  readonly failureReport?: PendingOutboundFailureReport;
}

export interface IntentLedgerFlushOptions {
  readonly maxAttempts?: number;
  readonly retryBaseMs?: number;
  readonly maxTotalMs?: number;
  readonly perAttemptTimeoutMs?: number;
}

export interface IntentLedgerFlushDeps {
  readonly teamHub: Pick<
    ChannelsTeamHubClient,
    "reportStatus" | "reportStatusDetailed"
  >;
  readonly logger: JsonLogger;
  readonly isRevoked?: (bindingId: string) => boolean;
}

export interface IntentLedgerRunnerTarget {
  readonly bindingId: string;
  readonly adapter?: Pick<
    ChannelAdapter,
    | "syncRateLimitUntil"
    | "canSend"
    | "syncAdapterCardState"
    | "syncPendingCard"
    | "getPendingCardStatePatch"
  >;
  roomId: string | undefined;
  persistedOutboundRoomId?: string | undefined;
  outboundRoomEpoch?: number | undefined;
  outboundRoomEpochConfirmed?: boolean | undefined;
  outboundSeq: number;
  pendingCard?: PendingCardState | undefined;
  outboundProgress?: OutboundEventProgress | undefined;
  armedCardProgressKey?: string | undefined;
  foreignIntentWatch?: ForeignOutboundIntentWatch | undefined;
  pendingCardTransition?: PendingCardTransition | undefined;
  pendingQuestionDelivery?: PendingQuestionDeliveryProgress | undefined;
  initialActiveCardRef?: Record<string, unknown> | undefined;
  activeOutboundRateLimitErrorCode?: string | undefined;
  activeOutboundRateLimitCooldownUntil?: string | undefined;
  outboundRateLimitGeneration?: number | undefined;
}

export interface SettlePendingIntentsDeps {
  readonly teamHub: Pick<
    ChannelsTeamHubClient,
    | "reportStatus"
    | "reportStatusDetailed"
    | "listEnabledBindings"
    | "listEnabledBindingsSnapshot"
    | "checkDecisionOpen"
  >;
  readonly logger: JsonLogger;
  readonly isRevoked?: (bindingId: string) => boolean;
  readonly scheduleRetry?: (delayMs: number) => void;
  readonly reconcileBestEffort?: () => void;
  readonly onFailureReportCommitted?: (
    failure: PendingOutboundFailureReport,
  ) => void;
}

export type AuthoritativeBindingReadResult =
  | { readonly status: "found"; readonly binding: InternalIMChannelBinding }
  | { readonly status: "missing" }
  | { readonly status: "error" };

export interface AuthoritativeReadbackApplyResult {
  readonly roomChanged: boolean;
  readonly staleSnapshot?: boolean | undefined;
  readonly safeToContinue: boolean;
  readonly foreignIntentDetected: boolean;
  readonly foreignIntent?: OutboundInFlightIntent | undefined;
  readonly foreignRoomEpoch?: number | undefined;
  readonly ownConflictedIntentDetected?: boolean | undefined;
  readonly ownIntent?: OutboundInFlightIntent | undefined;
  readonly syncedCooldownUntilMs?: number | undefined;
}

export interface OwnConflictCardClearDecision {
  readonly clearDecisionId: string | undefined;
  readonly clearActiveCardRef: boolean;
  readonly preserveDbCard: boolean;
}

/**
 * Classifies the currently persisted `pending_card` and `active_card_ref` when
 * settling THIS process's own still-armed `inFlightIntent` (`tok1`) after its
 * card backfill hit HTTP 409 because the target decision (`targetDecisionId`,
 * Card B) closed concurrently. Restricts the clear target set strictly to
 * `targetDecisionId` (Card B) or an explicitly proven older superseded Card A
 * (captured `supersededDecisionId` or explicit older/foreign origin metadata),
 * strictly protecting any uncaptured or newer third-party Card C and its
 * `active_card_ref` even when B's transition is due.
 */
export function classifyDbCardForOwnConflictSettlement(params: {
  readonly dbCard: PendingCardState | undefined;
  readonly dbRef: Record<string, unknown> | undefined;
  readonly dbTransition?: PendingCardTransition | undefined;
  readonly dbWatermark?: number | undefined;
  readonly ownRoomId: string;
  readonly ownRoomSeq: number;
  readonly targetDecisionId: string;
  readonly supersededDecisionId?: string | undefined;
}): OwnConflictCardClearDecision {
  const {
    dbCard,
    dbRef,
    ownRoomId,
    ownRoomSeq,
    targetDecisionId,
    supersededDecisionId,
  } = params;
  const dbRefDecisionId =
    typeof dbRef?.decisionId === "string" && dbRef.decisionId.trim()
      ? dbRef.decisionId.trim()
      : undefined;
  if (dbCard) {
    if (dbCard.decisionId === targetDecisionId) {
      return {
        clearDecisionId: targetDecisionId,
        clearActiveCardRef: dbRefDecisionId === targetDecisionId,
        preserveDbCard: false,
      };
    }
    const origin = readPendingCardOriginMeta(dbCard);
    const isForeignRoom = Boolean(origin.roomId && origin.roomId !== ownRoomId);
    const isStrictlyNewerByOrigin = Boolean(
      !isForeignRoom &&
      origin.roomSeq !== undefined &&
      origin.roomSeq > ownRoomSeq,
    );
    const isOlderOrEqualByOrigin = Boolean(
      !isForeignRoom &&
      origin.roomSeq !== undefined &&
      origin.roomSeq <= ownRoomSeq,
    );
    const matchesCapturedSuperseded = Boolean(
      supersededDecisionId && dbCard.decisionId === supersededDecisionId,
    );
    const isSupersededOldCard =
      !isStrictlyNewerByOrigin &&
      (isForeignRoom || isOlderOrEqualByOrigin || matchesCapturedSuperseded);
    if (isSupersededOldCard) {
      return {
        clearDecisionId: dbCard.decisionId,
        clearActiveCardRef: dbRefDecisionId === dbCard.decisionId,
        preserveDbCard: false,
      };
    }
    // Newer or uncaptured third-party Card C: protect both pending_card and active_card_ref.
    return {
      clearDecisionId: targetDecisionId,
      clearActiveCardRef: false,
      preserveDbCard: true,
    };
  }
  if (dbRefDecisionId === targetDecisionId) {
    return {
      clearDecisionId: targetDecisionId,
      clearActiveCardRef: true,
      preserveDbCard: false,
    };
  }
  if (supersededDecisionId && dbRefDecisionId === supersededDecisionId) {
    return {
      clearDecisionId: supersededDecisionId,
      clearActiveCardRef: true,
      preserveDbCard: false,
    };
  }
  if (dbRefDecisionId) {
    // Uncaptured or newer third-party Card C active_card_ref with NULL pending_card:
    // NEVER put Card C into clearDecisionId and NEVER clear its active_card_ref.
    return {
      clearDecisionId: targetDecisionId,
      clearActiveCardRef: false,
      preserveDbCard: true,
    };
  }
  return {
    clearDecisionId: targetDecisionId,
    clearActiveCardRef: false,
    preserveDbCard: false,
  };
}

function pendingCardMatchesPersistedRef(
  card: PendingCardState,
  ref: Record<string, unknown>,
): boolean {
  const refDecisionId =
    typeof ref.decisionId === "string" && ref.decisionId.trim()
      ? ref.decisionId.trim()
      : undefined;
  if (!refDecisionId || card.decisionId !== refDecisionId) {
    return false;
  }
  if (
    (ref.kind === "approval" || ref.kind === "question") &&
    card.kind !== ref.kind
  ) {
    return false;
  }
  if (
    typeof ref.version === "number" &&
    Number.isSafeInteger(ref.version) &&
    card.version !== ref.version
  ) {
    return false;
  }
  if (card.kind === "question") {
    const rawStep = ref.stepIndex ?? ref.questionIndex;
    if (
      typeof rawStep === "number" &&
      Number.isSafeInteger(rawStep) &&
      card.currentIndex !== rawStep
    ) {
      return false;
    }
  }
  return true;
}

function applyAuthoritativeCardSnapshotToRunner(
  runner: IntentLedgerRunnerTarget,
  authCard: PendingCardState | undefined,
  authRef: Record<string, unknown> | undefined,
  fullAdapterState?: Record<string, unknown>,
): void {
  if (authCard) {
    runner.pendingCard = authCard;
    runner.initialActiveCardRef = authRef;
    runner.adapter?.syncAdapterCardState?.(
      fullAdapterState ?? { active_card_ref: authRef ?? null },
    );
    runner.adapter?.syncPendingCard?.(authCard);
    return;
  }
  if (authRef) {
    // R15-P1-5: Strictly clear obsolete old card A/B FIRST, then sync and
    // preserve authoritative ref-only Card C (NEVER call syncPendingCard(undefined)
    // after syncAdapterCardState, which would wipe Discord's #persistedCardRef!).
    const keepMatchingCard = Boolean(
      runner.pendingCard &&
      pendingCardMatchesPersistedRef(runner.pendingCard, authRef),
    );
    if (!keepMatchingCard) {
      runner.pendingCard = undefined;
      runner.adapter?.syncPendingCard?.(undefined);
    }
    runner.initialActiveCardRef = authRef;
    runner.adapter?.syncAdapterCardState?.(
      fullAdapterState ?? { active_card_ref: authRef },
    );
    return;
  }
  runner.pendingCard = undefined;
  runner.initialActiveCardRef = undefined;
  runner.adapter?.syncPendingCard?.(undefined);
  runner.adapter?.syncAdapterCardState?.(
    fullAdapterState ?? { active_card_ref: null },
  );
}

export interface UnpersistedSentCardGuard {
  readonly roomId: string;
  readonly roomSeq: number;
  readonly decisionId: string;
  readonly supersededDecisionId?: string | undefined;
}

/**
 * Derives an unpersisted sent-card guard for a progress-only
 * `post_2xx_checkpoint` settlement (where only `outbound_progress` is written
 * and TeamHub still holds prior Card A), so authoritative responses carrying
 * proven-superseded old Card A never overwrite live Card B while genuinely
 * newer Card C or advanced step Q2 still sync normally.
 */
export function resolveUnpersistedSentCardGuard(
  runner: Pick<IntentLedgerRunnerTarget, "pendingCardTransition">,
  entry: Pick<
    PendingOutboundIntentSettlement,
    | "kind"
    | "roomId"
    | "roomSeq"
    | "confirmedProgress"
    | "clearOutboundProgress"
    | "closedDecisionId"
    | "clearActiveCardRef"
  >,
): UnpersistedSentCardGuard | undefined {
  if (
    entry.kind !== "post_2xx_checkpoint" ||
    entry.clearOutboundProgress ||
    entry.closedDecisionId ||
    entry.clearActiveCardRef ||
    !entry.confirmedProgress.cardSent ||
    entry.confirmedProgress.cardPersisted
  ) {
    return undefined;
  }
  const progressRef = extractPersistedActiveCardRef(
    entry.confirmedProgress.cardStatePatch,
  );
  const matchingTransition =
    runner.pendingCardTransition &&
    runner.pendingCardTransition.roomId === entry.roomId &&
    runner.pendingCardTransition.roomSeq <= entry.roomSeq
      ? runner.pendingCardTransition
      : undefined;
  const refDecisionId =
    typeof progressRef?.decisionId === "string" && progressRef.decisionId.trim()
      ? progressRef.decisionId.trim()
      : undefined;
  const decisionId =
    refDecisionId ??
    (matchingTransition?.roomSeq === entry.roomSeq
      ? matchingTransition.decisionId
      : undefined);
  if (!decisionId) {
    return undefined;
  }
  const supersededDecisionId =
    matchingTransition?.decisionId === decisionId &&
    matchingTransition.supersededCardId?.trim()
      ? matchingTransition.supersededCardId.trim()
      : undefined;
  return {
    roomId: entry.roomId,
    roomSeq: entry.roomSeq,
    decisionId,
    ...(supersededDecisionId ? { supersededDecisionId } : {}),
  };
}

function isAuthoritativeCardSupersededByUnpersistedSentCard(
  runner: IntentLedgerRunnerTarget,
  authCard: PendingCardState | undefined,
  authRef: Record<string, unknown> | undefined,
  guard: UnpersistedSentCardGuard,
): boolean {
  if (
    !runner.pendingCard ||
    runner.pendingCard.decisionId !== guard.decisionId
  ) {
    return false;
  }
  const authRefDecisionId =
    typeof authRef?.decisionId === "string" && authRef.decisionId.trim()
      ? authRef.decisionId.trim()
      : undefined;
  if (authCard) {
    if (authCard.decisionId === guard.decisionId) {
      return false;
    }
    const origin = readPendingCardOriginMeta(authCard);
    const isForeignRoom = Boolean(
      origin.roomId && origin.roomId !== guard.roomId,
    );
    const isStrictlyNewerByOrigin = Boolean(
      !isForeignRoom &&
      origin.roomSeq !== undefined &&
      origin.roomSeq > guard.roomSeq,
    );
    const isOlderOrEqualByOrigin = Boolean(
      !isForeignRoom &&
      origin.roomSeq !== undefined &&
      origin.roomSeq <= guard.roomSeq,
    );
    const matchesCapturedSuperseded = Boolean(
      guard.supersededDecisionId &&
      authCard.decisionId === guard.supersededDecisionId,
    );
    const authCardProvenSuperseded =
      !isStrictlyNewerByOrigin &&
      (isForeignRoom || isOlderOrEqualByOrigin || matchesCapturedSuperseded);
    if (!authCardProvenSuperseded) {
      return false;
    }
    return (
      !authRefDecisionId ||
      authRefDecisionId === authCard.decisionId ||
      authRefDecisionId === guard.decisionId
    );
  }
  if (authRefDecisionId) {
    return Boolean(
      guard.supersededDecisionId &&
      authRefDecisionId === guard.supersededDecisionId,
    );
  }
  return false;
}

/**
 * Synchronizes local runner and adapter card caches with TeamHub's authoritative
 * post-settlement `pending_card` and `active_card_ref` state so a SQL CAS that
 * protected a newer Card C NEVER leaves local/adapter state blindly cleared at
 * the same watermark. Uses the authoritative status report response directly
 * when available, falling back to an epoch-guarded binding read-back on legacy
 * servers without `card_state_authoritative`.
 */
export async function syncAuthoritativePostSettlementCardState(
  runner: IntentLedgerRunnerTarget,
  outcome: Extract<StatusReportOutcome, { readonly ok: true }>,
  options: {
    readonly expectedRoomId: string | undefined;
    readonly expectedRoomEpoch: number | undefined;
    readonly preRequestSnapshot?: RunnerCardStateSnapshot | undefined;
    readonly postSettlementWatermark?: number | undefined;
    readonly isStillValid?: () => boolean;
    readonly attemptedCardClear: boolean;
    readonly clearedDecisionIds: ReadonlySet<string>;
    readonly unpersistedSentCard?: UnpersistedSentCardGuard | undefined;
    readonly preserveFallbackCard?: boolean | undefined;
    readonly fallbackBinding?: InternalIMChannelBinding | undefined;
    readonly teamHub?: Pick<
      ChannelsTeamHubClient,
      "listEnabledBindings" | "listEnabledBindingsSnapshot"
    >;
  },
): Promise<void> {
  const isCardStateStillAligned = (): boolean => {
    if (options.isStillValid?.() === false) {
      return false;
    }
    if (
      options.expectedRoomId !== undefined &&
      runner.roomId !== options.expectedRoomId
    ) {
      return false;
    }
    if (
      options.expectedRoomEpoch !== undefined &&
      runner.outboundRoomEpoch !== undefined &&
      runner.outboundRoomEpoch !== options.expectedRoomEpoch
    ) {
      return false;
    }
    if (options.preRequestSnapshot) {
      const allowedWatermark = Math.max(
        options.preRequestSnapshot.watermark,
        options.postSettlementWatermark ?? options.preRequestSnapshot.watermark,
      );
      if (
        hasRunnerCardStateDrifted(
          runner,
          options.preRequestSnapshot,
          allowedWatermark,
        )
      ) {
        return false;
      }
    }
    return true;
  };

  if (!isCardStateStillAligned()) {
    return;
  }
  if (outcome.cardStateAuthoritative) {
    const authCard = parsePendingCardState(outcome.pendingCard);
    const authRef = outcome.activeCardRef
      ? extractPersistedActiveCardRef({
          active_card_ref: outcome.activeCardRef,
        })
      : undefined;
    if (authCard || authRef) {
      if (
        options.unpersistedSentCard &&
        isAuthoritativeCardSupersededByUnpersistedSentCard(
          runner,
          authCard,
          authRef,
          options.unpersistedSentCard,
        )
      ) {
        return;
      }
      applyAuthoritativeCardSnapshotToRunner(runner, authCard, authRef);
      return;
    }
    const localCardMatchesCleared =
      !runner.pendingCard ||
      options.clearedDecisionIds.has(runner.pendingCard.decisionId);
    const localRefId =
      typeof runner.initialActiveCardRef?.decisionId === "string" &&
      runner.initialActiveCardRef.decisionId.trim()
        ? runner.initialActiveCardRef.decisionId.trim()
        : undefined;
    const localRefMatchesCleared =
      !localRefId || options.clearedDecisionIds.has(localRefId);
    // R16-P1-5: Never blindly wipe a newer aligned Card D (or its active_card_ref)
    // whose decisionId is not in `clearedDecisionIds`, even when `attemptedCardClear`
    // was true on the older delayed request.
    if (localCardMatchesCleared && localRefMatchesCleared) {
      applyAuthoritativeCardSnapshotToRunner(runner, undefined, undefined);
    } else if (
      localCardMatchesCleared &&
      !localRefMatchesCleared &&
      runner.pendingCard &&
      runner.initialActiveCardRef
    ) {
      applyAuthoritativeCardSnapshotToRunner(
        runner,
        undefined,
        runner.initialActiveCardRef,
      );
    }
    return;
  }

  if (
    options.attemptedCardClear &&
    !options.preserveFallbackCard &&
    options.teamHub
  ) {
    const preRoomId = runner.roomId;
    const preEpoch = runner.outboundRoomEpoch;
    const readRes = await readAuthoritativeBindingForIntentReconcile(
      options.teamHub,
      runner.bindingId,
    );
    if (
      runner.roomId !== preRoomId ||
      runner.outboundRoomEpoch !== preEpoch ||
      !isCardStateStillAligned()
    ) {
      return;
    }
    if (readRes.status === "found") {
      const rbSnapshot = extractActiveDbIntentFromBinding(readRes.binding);
      const isStaleReadback = Boolean(
        (options.expectedRoomId &&
          rbSnapshot.dbRoomId &&
          rbSnapshot.dbRoomId !== options.expectedRoomId) ||
        (options.expectedRoomEpoch !== undefined &&
          rbSnapshot.dbEpoch !== undefined &&
          rbSnapshot.dbEpoch !== options.expectedRoomEpoch) ||
        rbSnapshot.dbWatermark < runner.outboundSeq,
      );
      if (!isStaleReadback) {
        const rbCard = parsePendingCardState(readRes.binding.pending_card);
        const rbRef = extractPersistedActiveCardRef(
          readRes.binding.adapter_state,
        );
        const rbCardId = rbCard?.decisionId;
        const rbRefId =
          typeof rbRef?.decisionId === "string" && rbRef.decisionId.trim()
            ? rbRef.decisionId.trim()
            : undefined;
        const hasProtectedNewerCard = Boolean(
          (rbCardId && !options.clearedDecisionIds.has(rbCardId)) ||
          (rbRefId && !options.clearedDecisionIds.has(rbRefId)),
        );
        if (hasProtectedNewerCard) {
          applyAuthoritativeCardSnapshotToRunner(
            runner,
            rbCard,
            rbRef,
            readRes.binding.adapter_state,
          );
          return;
        }
      }
    }
  }

  if (options.preserveFallbackCard && options.fallbackBinding) {
    const fbCard = parsePendingCardState(options.fallbackBinding.pending_card);
    const fbRef = extractPersistedActiveCardRef(
      options.fallbackBinding.adapter_state,
    );
    if (fbCard || fbRef) {
      applyAuthoritativeCardSnapshotToRunner(
        runner,
        fbCard,
        fbRef,
        options.fallbackBinding.adapter_state,
      );
      return;
    }
  }

  if (options.attemptedCardClear && !options.preserveFallbackCard) {
    const localCardCleared =
      !runner.pendingCard ||
      options.clearedDecisionIds.has(runner.pendingCard.decisionId);
    const localRefId =
      typeof runner.initialActiveCardRef?.decisionId === "string" &&
      runner.initialActiveCardRef.decisionId.trim()
        ? runner.initialActiveCardRef.decisionId.trim()
        : undefined;
    const localRefCleared =
      !localRefId || options.clearedDecisionIds.has(localRefId);
    if (localCardCleared && localRefCleared) {
      applyAuthoritativeCardSnapshotToRunner(runner, undefined, undefined);
    } else if (
      localCardCleared &&
      !localRefCleared &&
      runner.initialActiveCardRef
    ) {
      applyAuthoritativeCardSnapshotToRunner(
        runner,
        undefined,
        runner.initialActiveCardRef,
      );
    }
    return;
  }

  if (options.fallbackBinding) {
    const fbCard = parsePendingCardState(options.fallbackBinding.pending_card);
    const fbRef = extractPersistedActiveCardRef(
      options.fallbackBinding.adapter_state,
    );
    if (fbCard || fbRef) {
      applyAuthoritativeCardSnapshotToRunner(
        runner,
        fbCard,
        fbRef,
        options.fallbackBinding.adapter_state,
      );
    }
  }
}

export interface ActiveDbIntentSnapshot {
  readonly dbRoomId: string | undefined;
  readonly dbEpoch: number | undefined;
  readonly dbWatermark: number;
  readonly activeProgress: OutboundEventProgress | undefined;
  readonly activeIntent: OutboundInFlightIntent | undefined;
}

/**
 * Extracts the authoritative live `inFlightIntent` (if any, excluding already
 * promoted `ambiguousDelivery`) from a TeamHub binding snapshot for its current
 * `(roomId, roomEpoch)`.
 */
export function extractActiveDbIntentFromBinding(
  binding: InternalIMChannelBinding,
): ActiveDbIntentSnapshot {
  const dbRoomId = binding.another_me_room_id || binding.outbound_room_id;
  const dbEpoch =
    typeof binding.outbound_room_epoch === "number" &&
    Number.isSafeInteger(binding.outbound_room_epoch) &&
    binding.outbound_room_epoch >= 0
      ? binding.outbound_room_epoch
      : undefined;
  const dbWatermark =
    !dbRoomId ||
    !binding.outbound_room_id ||
    binding.outbound_room_id === dbRoomId
      ? binding.outbound_room_seq
      : 0;
  const dbProgress = parseOutboundEventProgress(
    binding.adapter_state?.outbound_progress,
  );
  const matchingDbProgress =
    dbProgress && (!dbRoomId || dbProgress.roomId === dbRoomId)
      ? dbProgress
      : undefined;
  const activeProgress =
    matchingDbProgress && matchingDbProgress.roomSeq > dbWatermark
      ? matchingDbProgress
      : undefined;
  const activeIntent =
    activeProgress && !activeProgress.ambiguousDelivery
      ? activeProgress.inFlightIntent
      : undefined;
  return {
    dbRoomId,
    dbEpoch,
    dbWatermark,
    activeProgress,
    activeIntent,
  };
}

/**
 * Calls `reportStatusDetailed` when supported, falling back to `reportStatus`
 * without ever misclassifying a failed write as a 409 conflict.
 */
export async function reportStatusDetailedOrFallback(
  teamHub: Pick<ChannelsTeamHubClient, "reportStatus" | "reportStatusDetailed">,
  bindingId: string,
  report: InternalIMChannelStatusReport,
  signal?: AbortSignal,
): Promise<StatusReportOutcome> {
  try {
    if (teamHub.reportStatusDetailed) {
      return await teamHub.reportStatusDetailed(bindingId, report, signal);
    }
    const ok = await teamHub.reportStatus(bindingId, report);
    return ok ? { ok: true } : { ok: false, reason: "uncertain", status: 0 };
  } catch {
    return { ok: false, reason: "uncertain", status: 0 };
  }
}

/**
 * Builds an exact `expected_outbound_intent_id` + room/epoch CAS report for
 * clearing an armed `inFlightIntent` back to clean `confirmedProgress`.
 */
export function buildOutboundIntentSettlementReport(
  entry: Pick<
    PendingOutboundIntentSettlement,
    | "intentId"
    | "roomId"
    | "roomEpoch"
    | "confirmedProgress"
    | "adapterStatePatch"
    | "advanceWatermarkSeq"
    | "clearOutboundProgress"
    | "closedDecisionId"
    | "clearTransition"
    | "clearStaleQuestionDelivery"
    | "clearActiveCardRef"
    | "failureReport"
  >,
): InternalIMChannelStatusReport {
  const cleanProgress = stripTransientOutboundProgressFields(
    entry.confirmedProgress,
  );
  const patch: Record<string, unknown> = {
    ...entry.adapterStatePatch,
    outbound_progress: entry.clearOutboundProgress
      ? null
      : serializeOutboundEventProgress(cleanProgress),
    ...(entry.clearTransition ? { pending_card_transition: null } : {}),
    ...(entry.clearStaleQuestionDelivery
      ? { pending_question_delivery: null }
      : {}),
    ...(entry.clearActiveCardRef ? { active_card_ref: null } : {}),
  };
  return {
    outbound_room_id: entry.roomId,
    expected_outbound_room_id: entry.roomId,
    ...(entry.roomEpoch !== undefined
      ? { expected_outbound_room_epoch: entry.roomEpoch }
      : {}),
    expected_outbound_intent_id: entry.intentId,
    ...(entry.advanceWatermarkSeq !== undefined
      ? { outbound_room_seq: entry.advanceWatermarkSeq, touch_outbound: true }
      : {}),
    ...(entry.closedDecisionId
      ? {
          clear_pending_card: true,
          clear_pending_card_decision_id: entry.closedDecisionId,
        }
      : {}),
    ...(entry.failureReport?.runtimeStatus
      ? { runtime_status: entry.failureReport.runtimeStatus }
      : {}),
    ...(entry.failureReport?.errorCode
      ? { runtime_error_code: entry.failureReport.errorCode }
      : {}),
    ...(entry.failureReport?.cooldownUntil
      ? { cooldown_until: entry.failureReport.cooldownUntil }
      : {}),
    adapter_state_patch: patch,
  };
}

/**
 * Reads the authoritative enabled binding snapshot from TeamHub to reconcile
 * local outbound intent state after an HTTP 409 CAS conflict or while watching
 * a foreign writer's active intent.
 */
export async function readAuthoritativeBindingForIntentReconcile(
  teamHub: Pick<
    ChannelsTeamHubClient,
    "listEnabledBindings" | "listEnabledBindingsSnapshot"
  >,
  bindingId: string,
  signal?: AbortSignal,
): Promise<AuthoritativeBindingReadResult> {
  const effectiveSignal =
    signal ?? AbortSignal.timeout(DEFAULT_READBACK_TIMEOUT_MS);
  try {
    const bindings = teamHub.listEnabledBindingsSnapshot
      ? (await teamHub.listEnabledBindingsSnapshot(effectiveSignal))?.bindings
      : await teamHub.listEnabledBindings(effectiveSignal);
    if (!bindings) {
      return { status: "error" };
    }
    const found = bindings.find((b) => b.id === bindingId && b.enabled);
    return found ? { status: "found", binding: found } : { status: "missing" };
  } catch {
    return { status: "error" };
  }
}

/**
 * Synchronizes an authoritative rate-limit cooldown snapshot from TeamHub onto
 * both the runner's tracking fields and the underlying adapter cooldown gate.
 */
export function syncAuthoritativeBindingCooldown(
  runner: IntentLedgerRunnerTarget,
  binding: InternalIMChannelBinding,
): number | undefined {
  if (
    binding.runtime_status !== "cooldown" ||
    !isRateLimitRuntimeErrorCode(binding.runtime_error_code) ||
    typeof binding.cooldown_until !== "string" ||
    !binding.cooldown_until.trim()
  ) {
    return undefined;
  }
  const untilMs = Date.parse(binding.cooldown_until.trim());
  if (!Number.isFinite(untilMs)) {
    return undefined;
  }
  const canonicalUntil = new Date(untilMs).toISOString();
  const existingMs = runner.activeOutboundRateLimitCooldownUntil
    ? Date.parse(runner.activeOutboundRateLimitCooldownUntil)
    : Number.NaN;
  if (
    !Number.isFinite(existingMs) ||
    untilMs > existingMs ||
    runner.activeOutboundRateLimitErrorCode !== binding.runtime_error_code
  ) {
    runner.activeOutboundRateLimitErrorCode = binding.runtime_error_code;
    runner.activeOutboundRateLimitCooldownUntil = canonicalUntil;
    runner.outboundRateLimitGeneration =
      (runner.outboundRateLimitGeneration ?? 0) + 1;
  }
  runner.adapter?.syncRateLimitUntil?.(untilMs);
  return untilMs;
}

function alignRunnerCardAndWalStateFromAuthoritativeBinding(
  runner: IntentLedgerRunnerTarget,
  binding: InternalIMChannelBinding,
  roomId: string | undefined,
  nextSeq: number,
  activeDbProgress: OutboundEventProgress | undefined,
): void {
  const dbCard = parsePendingCardState(binding.pending_card);
  const dbTransition = parsePendingCardTransition(
    binding.adapter_state?.pending_card_transition,
  );
  const dbQuestionWal = parsePendingQuestionDeliveryProgress(
    binding.adapter_state?.pending_question_delivery,
  );
  const dbActiveCardRef = extractPersistedActiveCardRef(binding.adapter_state);

  if (
    dbTransition &&
    (!roomId || dbTransition.roomId === roomId) &&
    (dbTransition.roomSeq > nextSeq ||
      (dbTransition.roomSeq === nextSeq &&
        dbCard !== undefined &&
        dbCard.decisionId !== dbTransition.decisionId))
  ) {
    runner.pendingCardTransition = dbTransition;
  } else {
    runner.pendingCardTransition = undefined;
  }

  const dbWalCommitted = Boolean(
    dbQuestionWal &&
    dbCard?.kind === "question" &&
    dbCard.decisionId === dbQuestionWal.decisionId &&
    (dbCard.version > dbQuestionWal.version ||
      (dbCard.version === dbQuestionWal.version &&
        dbCard.currentIndex >= dbQuestionWal.stepIndex)),
  );
  const dbCardOrigin = readPendingCardOriginMeta(dbCard);
  const dbWalOlderThanDbCard = Boolean(
    dbQuestionWal &&
    dbCard &&
    dbCard.decisionId !== dbQuestionWal.decisionId &&
    dbQuestionWal.roomSeq !== undefined &&
    dbCardOrigin.roomSeq !== undefined &&
    (!dbCardOrigin.roomId || !roomId || dbCardOrigin.roomId === roomId) &&
    dbCardOrigin.roomSeq > dbQuestionWal.roomSeq,
  );
  if (
    dbQuestionWal &&
    (!roomId || !dbQuestionWal.roomId || dbQuestionWal.roomId === roomId) &&
    !dbWalCommitted &&
    !dbWalOlderThanDbCard &&
    (dbQuestionWal.roomSeq === undefined ||
      dbQuestionWal.roomSeq >= nextSeq ||
      (dbCard !== undefined && dbQuestionWal.decisionId === dbCard.decisionId))
  ) {
    runner.pendingQuestionDelivery = dbQuestionWal;
  } else {
    runner.pendingQuestionDelivery = undefined;
  }

  const dbCardSupersededByTransition = Boolean(
    dbCard &&
    runner.pendingCardTransition &&
    (!roomId || runner.pendingCardTransition.roomId === roomId) &&
    runner.pendingCardTransition.decisionId !== dbCard.decisionId,
  );
  const dbCardForeignRoom = Boolean(
    dbCard && dbCardOrigin.roomId && roomId && dbCardOrigin.roomId !== roomId,
  );
  const dbCardSupersededByWal = Boolean(
    dbCard &&
    runner.pendingQuestionDelivery &&
    runner.pendingQuestionDelivery.decisionId !== dbCard.decisionId &&
    (!roomId ||
      !runner.pendingQuestionDelivery.roomId ||
      runner.pendingQuestionDelivery.roomId === roomId) &&
    (dbCardOrigin.roomSeq === undefined ||
      runner.pendingQuestionDelivery.roomSeq === undefined ||
      runner.pendingQuestionDelivery.roomSeq >= dbCardOrigin.roomSeq),
  );
  const dbCardSupersededByProgress = Boolean(
    dbCard &&
    activeDbProgress &&
    activeDbProgress.cardSent &&
    (!roomId || activeDbProgress.roomId === roomId) &&
    (dbCardOrigin.roomSeq === undefined
      ? !activeDbProgress.cardPersisted && activeDbProgress.roomSeq >= nextSeq
      : activeDbProgress.roomSeq > dbCardOrigin.roomSeq),
  );
  const cardIsActive = Boolean(
    dbCard &&
    !dbCardForeignRoom &&
    !dbCardSupersededByTransition &&
    !dbCardSupersededByWal &&
    !dbCardSupersededByProgress,
  );

  const dbRefDecisionId =
    typeof dbActiveCardRef?.decisionId === "string" &&
    dbActiveCardRef.decisionId.trim()
      ? dbActiveCardRef.decisionId.trim()
      : undefined;

  if (cardIsActive && dbCard) {
    runner.initialActiveCardRef = dbActiveCardRef;
    runner.pendingCard = dbCard;
    runner.adapter?.syncAdapterCardState?.(binding.adapter_state);
    runner.adapter?.syncPendingCard?.(dbCard);
  } else if (dbCard && !dbCardForeignRoom) {
    runner.initialActiveCardRef = dbActiveCardRef;
    runner.pendingCard = dbCard;
    runner.adapter?.syncPendingCard?.(undefined);
    if (
      dbActiveCardRef &&
      dbRefDecisionId &&
      dbRefDecisionId !== dbCard.decisionId
    ) {
      // Preserve a distinct authoritative active_card_ref (e.g. ref-only Card C)
      // AFTER clearing the superseded old dbCard from adapter active state.
      runner.adapter?.syncAdapterCardState?.(binding.adapter_state);
    }
  } else {
    const refBelongsToForeignDbCard = Boolean(
      dbCardForeignRoom &&
      dbCard &&
      dbRefDecisionId &&
      dbRefDecisionId === dbCard.decisionId,
    );
    const effectiveRef =
      dbActiveCardRef && !refBelongsToForeignDbCard
        ? dbActiveCardRef
        : undefined;
    if (effectiveRef) {
      // R15-P1-5: Strictly clear superseded/obsolete old card A/B FIRST, then
      // sync and preserve ref-only Card C in BOTH runner and Discord adapter so
      // button clicks on Card C NEVER see an emptied #persistedCardRef!
      const keepMatchingCard = Boolean(
        runner.pendingCard &&
        pendingCardMatchesPersistedRef(runner.pendingCard, effectiveRef),
      );
      if (!keepMatchingCard) {
        runner.pendingCard = undefined;
        runner.adapter?.syncPendingCard?.(undefined);
      }
      runner.initialActiveCardRef = effectiveRef;
      runner.adapter?.syncAdapterCardState?.(binding.adapter_state);
    } else {
      runner.initialActiveCardRef = undefined;
      runner.pendingCard = undefined;
      runner.adapter?.syncPendingCard?.(undefined);
      runner.adapter?.syncAdapterCardState?.(binding.adapter_state);
    }
  }
  if (!activeDbProgress) {
    runner.armedCardProgressKey = undefined;
  }
}

/**
 * Applies an authoritative TeamHub binding snapshot onto a runner after a 409
 * intent CAS conflict or during read-only foreign-intent polling. Rejects stale
 * lower-epoch/lower-watermark snapshots without mutating `runner`, never copies
 * a foreign writer's live `inFlightIntent` onto `runner.outboundProgress`, and
 * atomically aligns `pendingCard`, `active_card_ref`, `pendingCardTransition`,
 * `pendingQuestionDelivery`, and adapter caches once a foreign writer settles.
 */
export function applyAuthoritativeBindingReadback(
  runner: IntentLedgerRunnerTarget,
  binding: InternalIMChannelBinding,
  options?: {
    readonly conflictedIntentId?: string | undefined;
    readonly conflictedRoomId?: string | undefined;
    readonly conflictedRoomEpoch?: number | undefined;
    readonly ownedIntentIds?: ReadonlySet<string> | undefined;
  },
): AuthoritativeReadbackApplyResult {
  const snapshot = extractActiveDbIntentFromBinding(binding);
  const { dbRoomId, dbEpoch } = snapshot;
  const localEpoch = runner.outboundRoomEpoch;
  const localPersistedRoom = runner.persistedOutboundRoomId?.trim() ?? "";
  const incomingPersistedRoom = binding.outbound_room_id?.trim() ?? "";
  const isStaleEpoch = Boolean(
    (dbEpoch !== undefined &&
      localEpoch !== undefined &&
      dbEpoch < localEpoch) ||
    (dbEpoch === undefined &&
      (runner.outboundRoomEpochConfirmed === true ||
        (localEpoch !== undefined && localEpoch > 0))) ||
    (dbEpoch !== undefined &&
      localEpoch !== undefined &&
      dbEpoch === localEpoch &&
      localPersistedRoom !== "" &&
      incomingPersistedRoom !== localPersistedRoom),
  );
  if (isStaleEpoch) {
    return {
      roomChanged: false,
      staleSnapshot: true,
      safeToContinue: false,
      foreignIntentDetected: false,
    };
  }
  const roomChanged = Boolean(
    (dbRoomId && runner.roomId && dbRoomId !== runner.roomId) ||
    (dbEpoch !== undefined && localEpoch !== undefined && dbEpoch > localEpoch),
  );
  if (roomChanged) {
    if (
      runner.outboundProgress?.checkpointPersistPending ||
      runner.outboundProgress?.inFlightIntent
    ) {
      runner.outboundProgress = undefined;
      runner.armedCardProgressKey = undefined;
    }
    const newRoomIntent = snapshot.activeIntent;
    const isOwnedNewRoomIntent = Boolean(
      newRoomIntent?.intentId &&
      options?.ownedIntentIds?.has(newRoomIntent.intentId),
    );
    if (newRoomIntent && !isOwnedNewRoomIntent) {
      runner.foreignIntentWatch = {
        ...(newRoomIntent.intentId ? { intentId: newRoomIntent.intentId } : {}),
        ...(options?.conflictedIntentId
          ? { conflictedIntentId: options.conflictedIntentId }
          : {}),
        roomId: newRoomIntent.roomId,
        roomSeq: newRoomIntent.roomSeq,
        ...(dbEpoch !== undefined ? { roomEpoch: dbEpoch } : {}),
      };
      return {
        roomChanged: true,
        safeToContinue: false,
        foreignIntentDetected: true,
        foreignIntent: newRoomIntent,
        ...(dbEpoch !== undefined ? { foreignRoomEpoch: dbEpoch } : {}),
      };
    }
    runner.foreignIntentWatch = undefined;
    return {
      roomChanged: true,
      safeToContinue: false,
      foreignIntentDetected: false,
    };
  }

  const effectiveRoomId = runner.roomId || dbRoomId;
  const samePersistedRoom = Boolean(
    !effectiveRoomId ||
    !binding.outbound_room_id ||
    binding.outbound_room_id === effectiveRoomId,
  );
  if (samePersistedRoom && binding.outbound_room_seq < runner.outboundSeq) {
    return {
      roomChanged: false,
      staleSnapshot: true,
      safeToContinue: false,
      foreignIntentDetected: false,
    };
  }

  const dbProgress = parseOutboundEventProgress(
    binding.adapter_state?.outbound_progress,
  );
  const matchingDbProgress =
    dbProgress && (!runner.roomId || dbProgress.roomId === runner.roomId)
      ? dbProgress
      : undefined;

  if (samePersistedRoom) {
    if (binding.outbound_room_seq > runner.outboundSeq) {
      runner.outboundSeq = binding.outbound_room_seq;
    }
    if (binding.outbound_room_id) {
      runner.persistedOutboundRoomId = binding.outbound_room_id;
    }
    if (
      dbEpoch !== undefined &&
      (runner.outboundRoomEpoch === undefined ||
        dbEpoch >= runner.outboundRoomEpoch)
    ) {
      runner.outboundRoomEpoch = dbEpoch;
      runner.outboundRoomEpochConfirmed = true;
    }
  }

  const activeDbProgress =
    matchingDbProgress && matchingDbProgress.roomSeq > runner.outboundSeq
      ? matchingDbProgress
      : undefined;

  const syncedCooldownUntilMs = syncAuthoritativeBindingCooldown(
    runner,
    binding,
  );

  if (activeDbProgress?.ambiguousDelivery) {
    runner.foreignIntentWatch = undefined;
    runner.outboundProgress = activeDbProgress;
    if (samePersistedRoom) {
      alignRunnerCardAndWalStateFromAuthoritativeBinding(
        runner,
        binding,
        effectiveRoomId,
        runner.outboundSeq,
        activeDbProgress,
      );
    }
    return {
      roomChanged: false,
      safeToContinue: false,
      foreignIntentDetected: false,
      ...(syncedCooldownUntilMs !== undefined ? { syncedCooldownUntilMs } : {}),
    };
  }

  if (activeDbProgress?.inFlightIntent) {
    const dbIntent = activeDbProgress.inFlightIntent;
    const isOwnConflictedIntent = Boolean(
      dbIntent.intentId &&
      ((options?.conflictedIntentId &&
        dbIntent.intentId === options.conflictedIntentId &&
        (!options.conflictedRoomId ||
          dbIntent.roomId === options.conflictedRoomId) &&
        (options.conflictedRoomEpoch === undefined ||
          dbEpoch === undefined ||
          dbEpoch === options.conflictedRoomEpoch)) ||
        (options?.ownedIntentIds?.has(dbIntent.intentId) &&
          (!effectiveRoomId || dbIntent.roomId === effectiveRoomId))),
    );
    if (isOwnConflictedIntent) {
      runner.foreignIntentWatch = undefined;
      runner.outboundProgress = undefined;
      runner.armedCardProgressKey = undefined;
      return {
        roomChanged: false,
        safeToContinue: false,
        foreignIntentDetected: false,
        ownConflictedIntentDetected: true,
        ownIntent: dbIntent,
        ...(syncedCooldownUntilMs !== undefined
          ? { syncedCooldownUntilMs }
          : {}),
      };
    }
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
    if (samePersistedRoom) {
      alignRunnerCardAndWalStateFromAuthoritativeBinding(
        runner,
        binding,
        effectiveRoomId,
        runner.outboundSeq,
        activeDbProgress,
      );
    }
    runner.foreignIntentWatch = {
      ...(dbIntent.intentId ? { intentId: dbIntent.intentId } : {}),
      ...(options?.conflictedIntentId
        ? { conflictedIntentId: options.conflictedIntentId }
        : {}),
      roomId: dbIntent.roomId,
      roomSeq: dbIntent.roomSeq,
      ...(dbEpoch !== undefined ? { roomEpoch: dbEpoch } : {}),
    };
    return {
      roomChanged: false,
      safeToContinue: false,
      foreignIntentDetected: true,
      foreignIntent: dbIntent,
      ...(dbEpoch !== undefined ? { foreignRoomEpoch: dbEpoch } : {}),
      ...(syncedCooldownUntilMs !== undefined ? { syncedCooldownUntilMs } : {}),
    };
  }

  runner.foreignIntentWatch = undefined;
  runner.outboundProgress = activeDbProgress;
  if (samePersistedRoom) {
    alignRunnerCardAndWalStateFromAuthoritativeBinding(
      runner,
      binding,
      effectiveRoomId,
      runner.outboundSeq,
      activeDbProgress,
    );
  } else if (!activeDbProgress) {
    runner.armedCardProgressKey = undefined;
  }
  const cooldownBlocksContinue =
    syncedCooldownUntilMs !== undefined && syncedCooldownUntilMs > Date.now();
  return {
    roomChanged: false,
    safeToContinue: !cooldownBlocksContinue,
    foreignIntentDetected: false,
    ...(syncedCooldownUntilMs !== undefined ? { syncedCooldownUntilMs } : {}),
  };
}
