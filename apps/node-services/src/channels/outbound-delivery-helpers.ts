import type { PendingCardState } from "@linger/service-kit/channel-bridge";
import type { JsonLogger } from "@linger/service-kit/node";

import { isNodeAirgapBlockingOutbound } from "../airgap-runtime.js";
import {
  isRateLimitRuntimeErrorCode,
  type AdapterStatusUpdate,
  type ChannelAdapter,
  type ChannelRuntimeStatus,
  type OutboundBeforeAttemptCheck,
  type OutboundBeforePhysicalSendHook,
  type OutboundChannelCard,
  type OutboundChannelMedia,
  type OutboundDisarmPhysicalSendHook,
  type SendOutcome,
} from "./adapter.js";
import {
  channelCardDecisionTag,
  parseAnyMessageId,
  sameChannelMessageId,
} from "./card-ref.js";
import {
  captureRunnerCardStateSnapshot,
  hasRunnerCardStateDrifted,
  reportStatusDetailedOrFallback,
  type ForeignOutboundIntentWatch,
  type OutboundIntentRecoveryLedger,
} from "./outbound-intent-ledger.js";
import {
  clearInFlightOutboundProgress,
  extractActiveCardRef,
  parseOutboundEventProgress,
  pruneSupersededSameRoomOutboundProgress,
  serializeOutboundEventProgress,
  stripTransientOutboundProgressFields,
  withAmbiguousOutboundProgress,
  withInFlightOutboundProgress,
  type AmbiguousOutboundStage,
  type AmbiguousOutboundStep,
  type OutboundEventProgress,
  type OutboundInFlightIntent,
  type PendingOutboundFailureReport,
} from "./outbound-progress.js";
import {
  isMarkdownFile,
  isQuestionDeliveryProtectedForEvent,
  readableDocumentFilename,
  type PendingCardTransition,
  type PendingQuestionDeliveryProgress,
} from "./pending-card-codec.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelOutboundEvent,
  InternalIMChannelStatusReport,
  StatusReportOutcome,
} from "./teamhub-client.js";

export {
  clearInFlightOutboundProgress,
  extractActiveCardRef,
  parseOutboundEventProgress,
  pruneSupersededSameRoomOutboundProgress,
  serializeOutboundEventProgress,
  stripTransientOutboundProgressFields,
  withAmbiguousOutboundProgress,
  withInFlightOutboundProgress,
  type AmbiguousOutboundStage,
  type AmbiguousOutboundStep,
  type OutboundEventProgress,
  type OutboundInFlightIntent,
  type PendingOutboundFailureReport,
};

const MAX_SEND_ATTEMPTS = 2;
const MAX_OUTBOUND_DOCUMENT_BYTES = 50 * 1024 * 1024;

export interface OutboundRunnerState {
  readonly bindingId: string;
  readonly adapter: ChannelAdapter;
  readonly signal?: AbortSignal;
  readonly isActive?: () => boolean;
  roomId: string | undefined;
  persistedOutboundRoomId?: string | undefined;
  outboundRoomEpoch?: number | undefined;
  outboundRoomEpochConfirmed?: boolean | undefined;
  anotherMeActorId: string | undefined;
  humanActorId: string;
  outboundSeq: number;
  pendingCard: PendingCardState | undefined;
  outboundProgress?: OutboundEventProgress | undefined;
  armedCardProgressKey?: string | undefined;
  /**
   * Read-only foreign-intent watch state entered after a 409 intent CAS
   * conflict reveals another writer's live `inFlightIntent` in TeamHub.
   */
  foreignIntentWatch?: ForeignOutboundIntentWatch | undefined;
  pendingCardTransition?: PendingCardTransition | undefined;
  pendingQuestionDelivery?: PendingQuestionDeliveryProgress | undefined;
  initialActiveCardRef?: Record<string, unknown> | undefined;
  inFlightRoomSwitchTarget?: string | undefined;
  initialOutboundSynced?: boolean | undefined;
  /**
   * Tracks the error code when this runner's persisted runtime state is
   * currently in an outbound rate-limit cooldown so a later successful retry
   * clears it conditionally without clobbering newer errors/airgap/pause.
   */
  activeOutboundRateLimitErrorCode?: string | undefined;
  /** Latest cooldown expiry timestamp associated with `activeOutboundRateLimitErrorCode`. */
  activeOutboundRateLimitCooldownUntil?: string | undefined;
  /** Monotonic generation incremented on every runner runtime-status/rate-limit transition. */
  outboundRateLimitGeneration?: number | undefined;
}

export interface CapturedRateLimitSnapshot {
  readonly runnerGen: number;
  readonly adapterGen: number | undefined;
  readonly code: string | undefined;
  readonly cooldownUntil: string | undefined;
}

export interface ConditionalRateLimitClearResult {
  readonly shouldClear: boolean;
  readonly capturedCode: string | undefined;
  readonly capturedCooldownUntil: string | undefined;
  readonly capturedRunnerGen: number;
  readonly capturedAdapterGen: number | undefined;
  readonly fields: {
    readonly runtime_status?: "connected";
    readonly clear_error_code?: true;
    readonly clear_cooldown?: true;
    readonly conditional_runtime_clear?: true;
    readonly expected_runtime_status?: "cooldown";
    readonly expected_runtime_error_code?: string;
    readonly expected_cooldown_until?: string;
    readonly expected_cooldown_absent?: true;
  };
}

export function captureOutboundRateLimitSnapshot(
  runner: OutboundRunnerState,
): CapturedRateLimitSnapshot {
  return {
    runnerGen: runner.outboundRateLimitGeneration ?? 0,
    adapterGen: runner.adapter.getRateLimitGeneration?.(),
    code: runner.activeOutboundRateLimitErrorCode,
    cooldownUntil: runner.activeOutboundRateLimitCooldownUntil,
  };
}

export function resolveFailureCooldownUntil(
  failure: Pick<OutboundSendFailure, "cooldownUntil" | "cooldownSec">,
): string | undefined {
  if (
    typeof failure.cooldownUntil === "string" &&
    failure.cooldownUntil.trim()
  ) {
    return failure.cooldownUntil.trim();
  }
  if (failure.cooldownSec && failure.cooldownSec > 0) {
    return new Date(Date.now() + failure.cooldownSec * 1000).toISOString();
  }
  return undefined;
}

function bumpRunnerRateLimitGeneration(runner: OutboundRunnerState): void {
  runner.outboundRateLimitGeneration =
    (runner.outboundRateLimitGeneration ?? 0) + 1;
}

export function isRateLimitErrorCode(
  errorCode: string | null | undefined,
): errorCode is string {
  return isRateLimitRuntimeErrorCode(errorCode);
}

export function syncRunnerRateLimitFromAdapterStatus(
  runner: OutboundRunnerState,
  update: AdapterStatusUpdate,
): void {
  if (update.preserveRuntimeStatus) {
    return;
  }
  if (
    update.runtimeStatus === "cooldown" &&
    isRateLimitErrorCode(update.errorCode)
  ) {
    runner.activeOutboundRateLimitErrorCode = update.errorCode;
    runner.activeOutboundRateLimitCooldownUntil =
      typeof update.cooldownUntil === "string" && update.cooldownUntil.trim()
        ? update.cooldownUntil.trim()
        : undefined;
    bumpRunnerRateLimitGeneration(runner);
    return;
  }
  if (
    update.runtimeStatus !== "cooldown" ||
    (update.errorCode !== undefined && !isRateLimitErrorCode(update.errorCode))
  ) {
    runner.activeOutboundRateLimitErrorCode = undefined;
    runner.activeOutboundRateLimitCooldownUntil = undefined;
    bumpRunnerRateLimitGeneration(runner);
  }
}

export function recordRunnerSendFailureRateLimitState(
  runner: OutboundRunnerState,
  failure: Pick<
    OutboundSendFailure,
    "runtimeStatus" | "errorCode" | "cooldownSec" | "cooldownUntil"
  >,
  canonicalCooldownUntil?: string,
): string | undefined {
  if (
    failure.runtimeStatus === "cooldown" &&
    isRateLimitErrorCode(failure.errorCode)
  ) {
    const resolvedUntil =
      canonicalCooldownUntil ?? resolveFailureCooldownUntil(failure);
    runner.activeOutboundRateLimitErrorCode = failure.errorCode;
    runner.activeOutboundRateLimitCooldownUntil = resolvedUntil;
    bumpRunnerRateLimitGeneration(runner);
    if (resolvedUntil) {
      const untilMs = Date.parse(resolvedUntil);
      if (Number.isFinite(untilMs)) {
        runner.adapter.syncRateLimitUntil?.(untilMs);
      }
    }
    return resolvedUntil;
  } else if (failure.runtimeStatus !== undefined) {
    runner.activeOutboundRateLimitErrorCode = undefined;
    runner.activeOutboundRateLimitCooldownUntil = undefined;
    bumpRunnerRateLimitGeneration(runner);
  }
  return undefined;
}

export function resolveConditionalRateLimitClearFields(
  runner: OutboundRunnerState,
  eventRoomId: string | undefined,
  sentAnyOutbound: boolean,
  captured?: CapturedRateLimitSnapshot,
): ConditionalRateLimitClearResult {
  const currentRunnerGen = runner.outboundRateLimitGeneration ?? 0;
  const currentAdapterGen = runner.adapter.getRateLimitGeneration?.();
  const capturedRunnerGen = captured ? captured.runnerGen : currentRunnerGen;
  const capturedAdapterGen = captured ? captured.adapterGen : currentAdapterGen;
  const capturedCode = captured
    ? captured.code
    : runner.activeOutboundRateLimitErrorCode;
  const capturedCooldownUntil = captured
    ? captured.cooldownUntil
    : runner.activeOutboundRateLimitCooldownUntil;
  if (
    !sentAnyOutbound ||
    !capturedCode ||
    currentRunnerGen !== capturedRunnerGen ||
    (capturedAdapterGen !== undefined &&
      currentAdapterGen !== capturedAdapterGen) ||
    !isRunnerActive(runner, eventRoomId) ||
    (runner.adapter.canSend && !runner.adapter.canSend().ok)
  ) {
    return {
      shouldClear: false,
      capturedCode: undefined,
      capturedCooldownUntil: undefined,
      capturedRunnerGen,
      capturedAdapterGen,
      fields: {},
    };
  }
  return {
    shouldClear: true,
    capturedCode,
    capturedCooldownUntil,
    capturedRunnerGen,
    capturedAdapterGen,
    fields: {
      runtime_status: "connected",
      clear_error_code: true,
      clear_cooldown: true,
      conditional_runtime_clear: true,
      expected_runtime_status: "cooldown",
      expected_runtime_error_code: capturedCode,
      ...(capturedCooldownUntil
        ? { expected_cooldown_until: capturedCooldownUntil }
        : { expected_cooldown_absent: true }),
    },
  };
}

/**
 * Applies local rate-limit state clearing ONLY if neither runner nor adapter
 * generation advanced while the status report was in flight. If a newer
 * concurrent 429 landed during the clear report, re-asserts the newer cooldown
 * to TeamHub so an out-of-order clear cannot leave TeamHub unstamped even on
 * older servers without conditional_runtime_clear.
 */
export async function commitConditionalRateLimitClear(
  runner: OutboundRunnerState,
  teamHub: Pick<ChannelsTeamHubClient, "reportStatus">,
  clearResult: ConditionalRateLimitClearResult,
  roomCas?: {
    readonly outbound_room_id?: string;
    readonly expected_outbound_room_id?: string;
    readonly expected_outbound_room_epoch?: number;
  },
  runtimeCleared?: boolean,
): Promise<void> {
  if (!clearResult.shouldClear) {
    return;
  }
  if (runtimeCleared === false) {
    // Authoritative server response proved the conditional clear did NOT
    // modify persisted runtime_status/cooldown_until, so neither clear local
    // rate-limit tracking nor issue a delayed cooldown re-assertion.
    return;
  }
  const currentRunnerGen = runner.outboundRateLimitGeneration ?? 0;
  const currentAdapterGen = runner.adapter.getRateLimitGeneration?.();
  const genUnchanged =
    currentRunnerGen === clearResult.capturedRunnerGen &&
    (clearResult.capturedAdapterGen === undefined ||
      currentAdapterGen === clearResult.capturedAdapterGen);
  if (
    genUnchanged &&
    clearResult.capturedCode &&
    runner.activeOutboundRateLimitErrorCode === clearResult.capturedCode
  ) {
    runner.activeOutboundRateLimitErrorCode = undefined;
    runner.activeOutboundRateLimitCooldownUntil = undefined;
    bumpRunnerRateLimitGeneration(runner);
    return;
  }
  const newerCode = runner.activeOutboundRateLimitErrorCode;
  if (!genUnchanged && newerCode && isRateLimitErrorCode(newerCode)) {
    const cooldownUntil = runner.activeOutboundRateLimitCooldownUntil;
    const adapterStillCoolingDown = Boolean(
      runner.adapter.canSend && !runner.adapter.canSend().ok,
    );
    const stillActive =
      adapterStillCoolingDown ||
      !cooldownUntil ||
      !Number.isFinite(Date.parse(cooldownUntil)) ||
      Date.parse(cooldownUntil) > Date.now();
    if (stillActive) {
      await teamHub
        .reportStatus(runner.bindingId, {
          ...roomCas,
          runtime_status: "cooldown",
          runtime_error_code: newerCode,
          monotonic_cooldown_restore: true,
          ...(cooldownUntil ? { cooldown_until: cooldownUntil } : {}),
        })
        .catch(() => false);
    }
  }
}

export function sameRoomCasFields(
  runner: OutboundRunnerState,
  eventRoomId: string | undefined,
): {
  readonly outbound_room_id?: string;
  readonly expected_outbound_room_id?: string;
  readonly expected_outbound_room_epoch?: number;
} {
  return {
    ...(eventRoomId
      ? {
          outbound_room_id: eventRoomId,
          expected_outbound_room_id: eventRoomId,
        }
      : {}),
    ...(runner.outboundRoomEpoch !== undefined
      ? { expected_outbound_room_epoch: runner.outboundRoomEpoch }
      : {}),
  };
}

/**
 * Monotonically and idempotently applies a confirmed room transition epoch
 * computed from the request's expected epoch (`committedEpoch`). Never blindly
 * increments the current mutable `runner.outboundRoomEpoch`, and ignores
 * responses superseded by a strictly higher local epoch.
 */
export function applyCommittedRoomTransition(
  runner: OutboundRunnerState,
  targetRoomId: string,
  committedEpoch: number | undefined,
): boolean {
  if (
    committedEpoch !== undefined &&
    runner.outboundRoomEpoch !== undefined &&
    committedEpoch < runner.outboundRoomEpoch
  ) {
    return false;
  }
  if (
    committedEpoch !== undefined &&
    runner.outboundRoomEpoch !== undefined &&
    committedEpoch === runner.outboundRoomEpoch &&
    runner.outboundRoomEpochConfirmed === true &&
    runner.persistedOutboundRoomId &&
    runner.persistedOutboundRoomId !== targetRoomId
  ) {
    return false;
  }
  if (
    committedEpoch !== undefined &&
    (runner.outboundRoomEpoch === undefined ||
      committedEpoch > runner.outboundRoomEpoch)
  ) {
    runner.outboundRoomEpoch = committedEpoch;
  }
  if (committedEpoch !== undefined && committedEpoch > 0) {
    runner.outboundRoomEpochConfirmed = true;
  }
  runner.persistedOutboundRoomId = targetRoomId;
  return true;
}

export interface OutboundSendAuth {
  readonly ctx: Pick<OutboundDeliveryContext, "teamHub" | "onBindingRevoked">;
  readonly eventRoomId?: string;
}

export interface OutboundDeliveryContext {
  readonly teamHub: ChannelsTeamHubClient;
  readonly logger: JsonLogger;
  readonly setTypingBestEffort: (
    runner: OutboundRunnerState,
    active: boolean,
  ) => void;
  readonly scheduleRetry?: (
    runner: OutboundRunnerState,
    delayMs: number,
  ) => void;
  readonly onBindingRevoked?: (bindingId: string) => void;
  readonly onTipCardPersisted?: () => void;
  readonly intentLedger?: OutboundIntentRecoveryLedger;
  readonly reconcileBestEffort?: () => void;
}

export interface OutboundSendFailure {
  readonly errorCode: string;
  readonly runtimeStatus?: ChannelRuntimeStatus;
  readonly cooldownSec?: number;
  readonly cooldownUntil?: string;
  readonly ambiguousDelivery?: boolean;
  readonly confirmedNotSent?: boolean;
}

export function isAmbiguousDeliveryOutcome(
  outcome: Pick<OutboundSendFailure, "errorCode" | "ambiguousDelivery">,
): boolean {
  if (outcome.ambiguousDelivery !== undefined) {
    return outcome.ambiguousDelivery;
  }
  return (
    outcome.errorCode === "DISCORD_AMBIGUOUS_DELIVERY" ||
    outcome.errorCode === "CHANNEL_AMBIGUOUS_DELIVERY"
  );
}

export function isConfirmedNotSentOutcome(
  outcome: Pick<
    OutboundSendFailure,
    "errorCode" | "confirmedNotSent" | "ambiguousDelivery"
  >,
): boolean {
  if (isAmbiguousDeliveryOutcome(outcome)) {
    return false;
  }
  if (outcome.confirmedNotSent !== undefined) {
    return outcome.confirmedNotSent;
  }
  return (
    outcome.errorCode === "DISCORD_RATE_LIMITED" ||
    outcome.errorCode === "TELEGRAM_RATE_LIMITED" ||
    outcome.errorCode === "SLACK_RATE_LIMITED" ||
    outcome.errorCode === "FEISHU_RATE_LIMITED" ||
    outcome.errorCode === "DINGTALK_RATE_LIMITED" ||
    outcome.errorCode === "MATRIX_RATE_LIMITED" ||
    outcome.errorCode === "MATTERMOST_RATE_LIMITED" ||
    outcome.errorCode === "WECHAT_SESSION_COOLDOWN" ||
    outcome.errorCode === "DISCORD_NOT_PAIRED" ||
    outcome.errorCode === "TELEGRAM_NOT_PAIRED" ||
    outcome.errorCode === "SLACK_NOT_PAIRED" ||
    outcome.errorCode === "DISCORD_UNAUTHORIZED" ||
    outcome.errorCode === "TELEGRAM_UNAUTHORIZED" ||
    outcome.errorCode === "DISCORD_FORBIDDEN" ||
    outcome.errorCode === "TELEGRAM_CONFLICT" ||
    outcome.errorCode === "DISCORD_DISALLOWED_INTENTS" ||
    outcome.errorCode === "DISCORD_INVALID_INTENTS" ||
    outcome.errorCode === "DISCORD_GATEWAY_FATAL" ||
    outcome.errorCode === "AIRGAP_BLOCKED"
  );
}

export interface DocumentDeliveryResult {
  readonly delivered: boolean;
  readonly aborted?: boolean;
  readonly confirmedNotSent?: boolean;
  readonly intentCasConflict?: boolean;
  readonly adapterStatePatch?: Record<string, unknown>;
  readonly fatalFailure?: OutboundSendFailure;
}

export function isPermanentSendRejection(
  outcome: Extract<SendOutcome, { readonly ok: false }>,
): boolean {
  if (outcome.permanentRejection !== undefined) {
    return outcome.permanentRejection;
  }
  if (outcome.retryable) return false;
  if (
    outcome.runtimeStatus === "cooldown" ||
    outcome.runtimeStatus === "conflict" ||
    outcome.runtimeStatus === "auth_expired"
  ) {
    return false;
  }
  if (
    outcome.errorCode === "AIRGAP_BLOCKED" ||
    outcome.errorCode === "CHANNEL_ABORTED" ||
    outcome.errorCode === "TELEGRAM_NOT_PAIRED" ||
    outcome.errorCode === "TELEGRAM_UNAUTHORIZED" ||
    outcome.errorCode === "TELEGRAM_RATE_LIMITED" ||
    outcome.errorCode === "TELEGRAM_CONFLICT" ||
    outcome.errorCode === "DISCORD_NOT_PAIRED" ||
    outcome.errorCode === "DISCORD_UNAUTHORIZED" ||
    outcome.errorCode === "DISCORD_FORBIDDEN" ||
    outcome.errorCode === "DISCORD_RATE_LIMITED" ||
    outcome.errorCode === "SLACK_NOT_PAIRED" ||
    outcome.errorCode === "SLACK_RATE_LIMITED" ||
    outcome.errorCode === "FEISHU_RATE_LIMITED" ||
    outcome.errorCode === "DINGTALK_RATE_LIMITED" ||
    outcome.errorCode === "MATRIX_RATE_LIMITED" ||
    outcome.errorCode === "MATTERMOST_RATE_LIMITED" ||
    outcome.errorCode === "DISCORD_AMBIGUOUS_DELIVERY" ||
    outcome.errorCode === "CHANNEL_AMBIGUOUS_DELIVERY" ||
    outcome.errorCode === "DISCORD_DISALLOWED_INTENTS" ||
    outcome.errorCode === "DISCORD_INVALID_INTENTS" ||
    outcome.errorCode === "DISCORD_GATEWAY_FATAL"
  ) {
    return false;
  }
  return (
    outcome.errorCode === "TELEGRAM_SEND_REJECTED" ||
    outcome.errorCode === "TELEGRAM_BOT_BLOCKED" ||
    outcome.errorCode === "DISCORD_SEND_REJECTED" ||
    outcome.errorCode === "DISCORD_DM_BLOCKED" ||
    outcome.errorCode === "WECHAT_SEND_REJECTED"
  );
}

/**
 * Verifies both local runner liveness and (when supported by TeamHub) remote
 * binding authorization before sending any prefetched outbound chunk or media.
 */
export async function verifyRunnerAuthorized(
  runner: OutboundRunnerState,
  ctx: Pick<OutboundDeliveryContext, "teamHub" | "onBindingRevoked">,
  eventRoomId?: string,
): Promise<boolean> {
  if (!isRunnerActive(runner, eventRoomId)) {
    return false;
  }
  if (ctx.teamHub.verifyBindingActive) {
    const state = await ctx.teamHub.verifyBindingActive(
      runner.bindingId,
      runner.signal,
    );
    if (state === "revoked") {
      ctx.onBindingRevoked?.(runner.bindingId);
      return false;
    }
    if (state !== "active") {
      return false;
    }
    if (!isRunnerActive(runner, eventRoomId)) {
      return false;
    }
  }
  return true;
}

export function isRunnerActive(
  runner: OutboundRunnerState,
  eventRoomId?: string,
): boolean {
  if (runner.signal?.aborted || isNodeAirgapBlockingOutbound()) {
    return false;
  }
  if (runner.isActive && !runner.isActive()) {
    return false;
  }
  if (eventRoomId !== undefined && runner.roomId !== eventRoomId) {
    return false;
  }
  return true;
}

export function isAbortedSendOutcome(
  outcome: Extract<SendOutcome, { readonly ok: false }>,
): boolean {
  return (
    outcome.errorCode === "CHANNEL_ABORTED" ||
    outcome.errorCode === "AIRGAP_BLOCKED"
  );
}

export function shouldPauseOnSendFailure(
  outcome: Extract<SendOutcome, { readonly ok: false }>,
): boolean {
  if (outcome.retryable) return true;
  if (
    outcome.runtimeStatus === "cooldown" ||
    outcome.runtimeStatus === "conflict" ||
    outcome.runtimeStatus === "auth_expired"
  ) {
    return true;
  }
  return (
    outcome.errorCode === "TELEGRAM_NOT_PAIRED" ||
    outcome.errorCode === "TELEGRAM_UNAUTHORIZED" ||
    outcome.errorCode === "TELEGRAM_RATE_LIMITED" ||
    outcome.errorCode === "TELEGRAM_CONFLICT" ||
    outcome.errorCode === "DISCORD_NOT_PAIRED" ||
    outcome.errorCode === "DISCORD_UNAUTHORIZED" ||
    outcome.errorCode === "DISCORD_FORBIDDEN" ||
    outcome.errorCode === "DISCORD_RATE_LIMITED" ||
    outcome.errorCode === "SLACK_NOT_PAIRED" ||
    outcome.errorCode === "SLACK_RATE_LIMITED" ||
    outcome.errorCode === "FEISHU_RATE_LIMITED" ||
    outcome.errorCode === "DINGTALK_RATE_LIMITED" ||
    outcome.errorCode === "MATRIX_RATE_LIMITED" ||
    outcome.errorCode === "MATTERMOST_RATE_LIMITED" ||
    outcome.errorCode === "DISCORD_AMBIGUOUS_DELIVERY" ||
    outcome.errorCode === "CHANNEL_AMBIGUOUS_DELIVERY" ||
    outcome.errorCode === "DISCORD_DISALLOWED_INTENTS" ||
    outcome.errorCode === "DISCORD_INVALID_INTENTS" ||
    outcome.errorCode === "DISCORD_GATEWAY_FATAL"
  );
}

export function isSamePendingCardStep(
  a: PendingCardState | undefined,
  b: PendingCardState | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.decisionId === b.decisionId &&
    a.version === b.version &&
    a.kind === b.kind &&
    (a.kind !== "question" ||
      (b.kind === "question" && a.currentIndex === b.currentIndex))
  );
}

export function stripActiveCardRef(
  patch: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!patch) return undefined;
  if (!("active_card_ref" in patch)) return patch;
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (k !== "active_card_ref") {
      rest[k] = v;
    }
  }
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export function cardRefMatchesPendingCard(
  rawRef: Record<string, unknown> | undefined,
  card: PendingCardState | undefined,
): boolean {
  if (!rawRef || !card) return false;
  if (rawRef.decisionId !== card.decisionId) return false;
  if (rawRef.kind !== undefined && rawRef.kind !== card.kind) return false;
  if (rawRef.version !== undefined && rawRef.version !== card.version) {
    return false;
  }
  if (card.kind === "question") {
    return rawRef.stepIndex === card.currentIndex;
  }
  return true;
}

export function ensureActiveCardRefTag(
  rawRef: Record<string, unknown>,
): Record<string, unknown> {
  const existingTag = typeof rawRef.tag === "string" ? rawRef.tag.trim() : "";
  if (existingTag) {
    return rawRef;
  }
  const decisionId =
    typeof rawRef.decisionId === "string" ? rawRef.decisionId.trim() : "";
  if (!decisionId) {
    return rawRef;
  }
  return {
    ...rawRef,
    tag: channelCardDecisionTag(decisionId),
  };
}

/**
 * Synchronizes a recovered or delayed-backfill `active_card_ref` (including
 * deterministic `tag` and external `messageId`) back into the live channel
 * adapter whenever the adapter does not yet know that message ID (for example
 * after persistent 503 cold-start recovery), so valid interactive buttons are
 * never misclassified as stale and removed.
 */
export function syncRecoveredActiveCardRefToAdapter(
  runner: OutboundRunnerState,
  targetCard: PendingCardState,
  rawRef: Record<string, unknown> | undefined,
): void {
  if (!rawRef || !cardRefMatchesPendingCard(rawRef, targetCard)) {
    return;
  }
  const normalizedRef = ensureActiveCardRefTag(rawRef);
  const targetMessageId = parseAnyMessageId(normalizedRef.messageId);
  if (targetMessageId === undefined) {
    return;
  }
  const liveRef = extractActiveCardRef(
    runner.adapter.getPendingCardStatePatch?.(targetCard),
  );
  const liveMessageId = parseAnyMessageId(liveRef?.messageId);
  if (
    liveRef &&
    cardRefMatchesPendingCard(liveRef, targetCard) &&
    sameChannelMessageId(liveMessageId, targetMessageId)
  ) {
    return;
  }
  runner.adapter.syncAdapterCardState?.({
    active_card_ref: normalizedRef,
  });
  if (isSamePendingCardStep(runner.pendingCard, targetCard)) {
    runner.adapter.syncPendingCard?.(runner.pendingCard);
  }
}

export function resolveAtomicCardWrite(
  runner: OutboundRunnerState,
  originalCard: PendingCardState,
  originalCardStatePatch: Record<string, unknown> | undefined,
  cardAlreadyPersisted: boolean,
  cardSuperseded: boolean,
  clearUnmatchedCardRef = false,
): {
  readonly pendingCard?: PendingCardState;
  readonly cardRefPatch?: Record<string, unknown>;
} {
  if (cardAlreadyPersisted) {
    return {};
  }
  const currentCard = runner.pendingCard;
  if (!currentCard) {
    return {};
  }
  if (!cardSuperseded && isSamePendingCardStep(currentCard, originalCard)) {
    const livePatch = runner.adapter.getPendingCardStatePatch?.(currentCard);
    const originalRef = extractActiveCardRef(originalCardStatePatch);
    const matchingPatch =
      livePatch &&
      cardRefMatchesPendingCard(extractActiveCardRef(livePatch), currentCard)
        ? livePatch
        : originalRef && cardRefMatchesPendingCard(originalRef, currentCard)
          ? { active_card_ref: ensureActiveCardRefTag(originalRef) }
          : undefined;
    const effectiveRefPatch =
      matchingPatch ??
      (clearUnmatchedCardRef ? { active_card_ref: null } : undefined);
    return {
      pendingCard: currentCard,
      ...(effectiveRefPatch ? { cardRefPatch: effectiveRefPatch } : {}),
    };
  }
  // If the same multi-question card already advanced (e.g. Q1 -> Q2) before
  // Q1's delayed backfill ran, NEVER overwrite DB with stale Q1 card/ref;
  // atomically write only the current advanced step and its own card ref.
  if (
    currentCard.decisionId === originalCard.decisionId &&
    currentCard.version === originalCard.version &&
    currentCard.kind === "question" &&
    originalCard.kind === "question" &&
    currentCard.currentIndex > originalCard.currentIndex
  ) {
    const currentStepPatch =
      runner.adapter.getPendingCardStatePatch?.(currentCard);
    const validStepPatch =
      currentStepPatch &&
      cardRefMatchesPendingCard(
        extractActiveCardRef(currentStepPatch),
        currentCard,
      )
        ? currentStepPatch
        : undefined;
    return {
      pendingCard: currentCard,
      ...(validStepPatch ? { cardRefPatch: validStepPatch } : {}),
    };
  }
  return {};
}

function abortedSendOutcome(confirmedNotSent = false): SendOutcome {
  return {
    ok: false,
    retryable: false,
    confirmedNotSent,
    errorCode: isNodeAirgapBlockingOutbound()
      ? "AIRGAP_BLOCKED"
      : "CHANNEL_ABORTED",
  };
}

export async function reportSendFailureDetailed(
  ctx: OutboundDeliveryContext,
  bindingId: string,
  failure: OutboundSendFailure,
  adapterStatePatch?: Record<string, unknown>,
  roomCas?: {
    readonly outbound_room_id?: string;
    readonly expected_outbound_room_id?: string;
    readonly expected_outbound_room_epoch?: number;
    readonly expected_outbound_intent_id?: string;
  },
  canonicalCooldownUntil?: string,
): Promise<StatusReportOutcome> {
  const cooldownUntil =
    canonicalCooldownUntil ?? resolveFailureCooldownUntil(failure);
  return reportStatusDetailedOrFallback(ctx.teamHub, bindingId, {
    ...roomCas,
    ...(failure.runtimeStatus ? { runtime_status: failure.runtimeStatus } : {}),
    runtime_error_code: failure.errorCode,
    ...(cooldownUntil ? { cooldown_until: cooldownUntil } : {}),
    ...(adapterStatePatch ? { adapter_state_patch: adapterStatePatch } : {}),
  });
}

export async function reportSendFailure(
  ctx: OutboundDeliveryContext,
  bindingId: string,
  failure: OutboundSendFailure,
  adapterStatePatch?: Record<string, unknown>,
  roomCas?: {
    readonly outbound_room_id?: string;
    readonly expected_outbound_room_id?: string;
    readonly expected_outbound_room_epoch?: number;
    readonly expected_outbound_intent_id?: string;
  },
  canonicalCooldownUntil?: string,
): Promise<boolean> {
  const outcome = await reportSendFailureDetailed(
    ctx,
    bindingId,
    failure,
    adapterStatePatch,
    roomCas,
    canonicalCooldownUntil,
  );
  return outcome.ok;
}

export async function deliverCardChanged(
  runner: OutboundRunnerState,
  event: InternalIMChannelOutboundEvent,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  watermarkSuperseded?: {
    readonly clearCard: boolean;
    readonly clearQuestionDelivery: boolean;
    readonly clearOutboundProgress: boolean;
  },
): Promise<boolean> {
  const status =
    typeof event.card?.status === "string" ? event.card.status : undefined;
  const eventDecisionId =
    typeof event.card?.decision_id === "string"
      ? event.card.decision_id.trim()
      : "";
  const matchedByMessage =
    Boolean(event.message_id) &&
    Boolean(runner.pendingCard?.messageId) &&
    runner.pendingCard?.messageId === event.message_id;
  const clearDecisionId =
    eventDecisionId ||
    (matchedByMessage ? (runner.pendingCard?.decisionId ?? "") : "");
  const shouldClear =
    Boolean(clearDecisionId) && (!status || status !== "pending");
  const clearTransition = Boolean(
    runner.pendingCardTransition &&
    runner.pendingCardTransition.roomId === eventRoomId &&
    (runner.pendingCardTransition.roomSeq <= event.room_seq ||
      (shouldClear &&
        runner.pendingCardTransition.decisionId === clearDecisionId)),
  );
  // If clearing a pending_card_transition (or an earlier card superseded by a
  // newer card's WAL/progress at <= room_seq) without installing the new card,
  // unconditionally clear any pre-transition active card A and active_card_ref
  // so queued plain-text replies or callbacks can never mis-approve A.
  const clearUnconditionally =
    clearTransition || Boolean(watermarkSuperseded?.clearCard);
  const clearOutboundProgress =
    clearTransition || Boolean(watermarkSuperseded?.clearOutboundProgress);
  const clearActiveCard =
    clearUnconditionally ||
    (shouldClear && runner.pendingCard?.decisionId === clearDecisionId);
  const clearQuestionDelivery =
    (clearTransition ||
      (shouldClear &&
        Boolean(clearDecisionId) &&
        runner.pendingQuestionDelivery?.decisionId === clearDecisionId)) &&
    !isQuestionDeliveryProtectedForEvent(
      runner.pendingQuestionDelivery,
      eventRoomId,
      event.room_seq,
      {
        currentDecisionId:
          shouldClear && clearDecisionId ? clearDecisionId : undefined,
        allowSelf: shouldClear,
        initialOutboundSynced: runner.initialOutboundSynced,
      },
    )
      ? true
      : Boolean(watermarkSuperseded?.clearQuestionDelivery);
  const statePatch: Record<string, unknown> = {
    ...(clearQuestionDelivery ? { pending_question_delivery: null } : {}),
    ...(clearTransition ? { pending_card_transition: null } : {}),
    ...(clearOutboundProgress ? { outbound_progress: null } : {}),
    ...(clearActiveCard || shouldClear ? { active_card_ref: null } : {}),
  };
  const preClearSnapshot = captureRunnerCardStateSnapshot(runner);
  const ok = await ctx.teamHub.reportStatus(runner.bindingId, {
    ...sameRoomCasFields(runner, eventRoomId),
    outbound_room_seq: event.room_seq,
    ...(clearUnconditionally
      ? { clear_pending_card: true }
      : shouldClear
        ? {
            clear_pending_card: true,
            clear_pending_card_decision_id: clearDecisionId,
          }
        : {}),
    ...(Object.keys(statePatch).length > 0
      ? { adapter_state_patch: statePatch }
      : {}),
  });
  if (
    !ok ||
    !isRunnerActive(runner, eventRoomId) ||
    runner.outboundRoomEpoch !== preClearSnapshot.roomEpoch
  ) {
    return false;
  }
  const stateDrifted = hasRunnerCardStateDrifted(runner, preClearSnapshot);
  runner.outboundSeq = Math.max(runner.outboundSeq, event.room_seq);
  if (stateDrifted) {
    return false;
  }
  if (clearQuestionDelivery) {
    runner.pendingQuestionDelivery = undefined;
  }
  if (clearTransition) {
    runner.pendingCardTransition = undefined;
  }
  if (clearOutboundProgress) {
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
  }
  if (clearActiveCard) {
    const preservedRef =
      !clearUnconditionally &&
      runner.initialActiveCardRef &&
      typeof runner.initialActiveCardRef.decisionId === "string" &&
      runner.initialActiveCardRef.decisionId.trim() !== "" &&
      runner.initialActiveCardRef.decisionId.trim() !== clearDecisionId
        ? runner.initialActiveCardRef
        : undefined;
    runner.pendingCard = undefined;
    runner.initialActiveCardRef = preservedRef;
    runner.adapter.syncPendingCard?.(undefined);
    if (preservedRef) {
      runner.adapter.syncAdapterCardState?.({ active_card_ref: preservedRef });
    }
  }
  return true;
}

async function verifyBeforePhysicalAttempt(
  runner: OutboundRunnerState,
  auth?: OutboundSendAuth,
  callSignal?: AbortSignal,
): Promise<boolean> {
  if (callSignal?.aborted) return false;
  const effectiveRunner: OutboundRunnerState =
    callSignal && callSignal !== runner.signal
      ? {
          ...runner,
          signal: runner.signal
            ? AbortSignal.any([runner.signal, callSignal])
            : callSignal,
        }
      : runner;
  if (auth) {
    return verifyRunnerAuthorized(effectiveRunner, auth.ctx, auth.eventRoomId);
  }
  return isRunnerActive(effectiveRunner);
}

function makeBeforeAttemptCheck(
  runner: OutboundRunnerState,
  auth?: OutboundSendAuth,
): OutboundBeforeAttemptCheck {
  return (callSignal?: AbortSignal) =>
    verifyBeforePhysicalAttempt(runner, auth, callSignal);
}

async function executeOutboundSendWithRetry(
  runner: OutboundRunnerState,
  sendOnce: () => Promise<SendOutcome>,
  options: {
    readonly auth?: OutboundSendAuth | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly beforePhysicalSend?: OutboundBeforePhysicalSendHook | undefined;
    readonly disarmPhysicalSend?: OutboundDisarmPhysicalSendHook | undefined;
  },
): Promise<SendOutcome> {
  const { auth, signal, beforePhysicalSend, disarmPhysicalSend } = options;
  const forbidUncertainRetry = Boolean(
    runner.adapter.capabilities.persistInFlightIntentBeforeSend,
  );
  const adapterHandlesPhysicalBarrier = Boolean(
    runner.adapter.capabilities.invokesBeforePhysicalSend,
  );
  let allPriorAttemptsConfirmedNotSent = true;
  let last: SendOutcome | undefined;
  for (let attempt = 0; attempt < MAX_SEND_ATTEMPTS; attempt += 1) {
    if (!(await verifyBeforePhysicalAttempt(runner, auth, signal))) {
      return abortedSendOutcome(allPriorAttemptsConfirmedNotSent);
    }
    if (beforePhysicalSend && !adapterHandlesPhysicalBarrier) {
      if (runner.adapter.canSend) {
        const preflight = runner.adapter.canSend();
        if (!preflight.ok) {
          return { ...preflight, retryable: false, confirmedNotSent: true };
        }
      }
      if (!(await beforePhysicalSend(signal))) {
        return abortedSendOutcome(allPriorAttemptsConfirmedNotSent);
      }
    }
    last = await sendOnce();
    if (
      last.ok ||
      !last.retryable ||
      isAmbiguousDeliveryOutcome(last) ||
      (forbidUncertainRetry && last.confirmedNotSent !== true)
    ) {
      return last;
    }
    if (last.confirmedNotSent !== true) {
      allPriorAttemptsConfirmedNotSent = false;
    }
    if (
      attempt + 1 < MAX_SEND_ATTEMPTS &&
      last.confirmedNotSent === true &&
      disarmPhysicalSend &&
      !adapterHandlesPhysicalBarrier
    ) {
      const disarmResult = await disarmPhysicalSend(signal).catch(
        () => false as const,
      );
      if (disarmResult === "conflict") {
        return {
          ok: false,
          retryable: false,
          confirmedNotSent: false,
          intentCasConflict: true,
          errorCode: "CHANNEL_ABORTED",
        };
      }
      if (disarmResult !== true && disarmResult !== "disarmed") {
        return last;
      }
    }
  }
  return last ?? abortedSendOutcome(allPriorAttemptsConfirmedNotSent);
}

export async function sendTextWithRetry(
  runner: OutboundRunnerState,
  text: string,
  roomSeq: number,
  teamHubMessageId?: string,
  auth?: OutboundSendAuth,
  beforePhysicalSend?: OutboundBeforePhysicalSendHook,
  disarmPhysicalSend?: OutboundDisarmPhysicalSendHook,
  deliveryPart?: string,
): Promise<SendOutcome> {
  const beforeAttempt = makeBeforeAttemptCheck(runner, auth);
  const payload = {
    ...(deliveryPart ? { deliveryPart } : {}),
    text,
    roomSeq,
    ...(teamHubMessageId ? { teamHubMessageId } : {}),
    ...(runner.signal ? { signal: runner.signal } : {}),
    beforeAttempt,
    ...(beforePhysicalSend ? { beforePhysicalSend } : {}),
    ...(disarmPhysicalSend ? { disarmPhysicalSend } : {}),
  };
  return executeOutboundSendWithRetry(
    runner,
    () => runner.adapter.sendText(payload),
    {
      auth,
      signal: runner.signal,
      beforePhysicalSend,
      disarmPhysicalSend,
    },
  );
}

export async function sendCardWithRetry(
  runner: OutboundRunnerState,
  card: OutboundChannelCard,
  auth?: OutboundSendAuth,
  beforePhysicalSend?: OutboundBeforePhysicalSendHook,
  disarmPhysicalSend?: OutboundDisarmPhysicalSendHook,
): Promise<SendOutcome> {
  const effectiveBeforePhysicalSend =
    beforePhysicalSend ?? card.beforePhysicalSend;
  const effectiveDisarmPhysicalSend =
    disarmPhysicalSend ?? card.disarmPhysicalSend;
  if (!runner.adapter.sendCard) {
    return sendTextWithRetry(
      runner,
      card.text,
      card.roomSeq,
      card.teamHubMessageId,
      auth,
      effectiveBeforePhysicalSend,
      effectiveDisarmPhysicalSend,
    );
  }
  const beforeAttempt =
    card.beforeAttempt ?? makeBeforeAttemptCheck(runner, auth);
  const payload: OutboundChannelCard = {
    ...card,
    ...(card.signal
      ? { signal: card.signal }
      : runner.signal
        ? { signal: runner.signal }
        : {}),
    beforeAttempt,
    ...(effectiveBeforePhysicalSend
      ? { beforePhysicalSend: effectiveBeforePhysicalSend }
      : {}),
    ...(effectiveDisarmPhysicalSend
      ? { disarmPhysicalSend: effectiveDisarmPhysicalSend }
      : {}),
  };
  return executeOutboundSendWithRetry(
    runner,
    () => runner.adapter.sendCard!(payload),
    {
      auth,
      signal: payload.signal,
      beforePhysicalSend: effectiveBeforePhysicalSend,
      disarmPhysicalSend: effectiveDisarmPhysicalSend,
    },
  );
}

export async function sendMediaWithRetry(
  runner: OutboundRunnerState,
  media: OutboundChannelMedia,
  auth?: OutboundSendAuth,
  beforePhysicalSend?: OutboundBeforePhysicalSendHook,
  disarmPhysicalSend?: OutboundDisarmPhysicalSendHook,
): Promise<SendOutcome> {
  if (!runner.adapter.sendMedia) {
    return {
      ok: false,
      retryable: false,
      errorCode: "MEDIA_UNSUPPORTED",
    };
  }
  const effectiveBeforePhysicalSend =
    beforePhysicalSend ?? media.beforePhysicalSend;
  const effectiveDisarmPhysicalSend =
    disarmPhysicalSend ?? media.disarmPhysicalSend;
  const beforeAttempt =
    media.beforeAttempt ?? makeBeforeAttemptCheck(runner, auth);
  const payload: OutboundChannelMedia = {
    ...media,
    ...(media.signal
      ? { signal: media.signal }
      : runner.signal
        ? { signal: runner.signal }
        : {}),
    beforeAttempt,
    ...(effectiveBeforePhysicalSend
      ? { beforePhysicalSend: effectiveBeforePhysicalSend }
      : {}),
    ...(effectiveDisarmPhysicalSend
      ? { disarmPhysicalSend: effectiveDisarmPhysicalSend }
      : {}),
  };
  return executeOutboundSendWithRetry(
    runner,
    () => runner.adapter.sendMedia!(payload),
    {
      auth,
      signal: payload.signal,
      beforePhysicalSend: effectiveBeforePhysicalSend,
      disarmPhysicalSend: effectiveDisarmPhysicalSend,
    },
  );
}

export async function deliverDocument(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  documentId: string,
  fallbackName: string,
  fallbackMediaType: string | undefined,
  roomSeq: number,
  teamHubMessageId: string | undefined,
  beforePhysicalSend?: OutboundBeforePhysicalSendHook,
  disarmPhysicalSend?: OutboundDisarmPhysicalSendHook,
): Promise<DocumentDeliveryResult> {
  if (!(await verifyRunnerAuthorized(runner, ctx, eventRoomId))) {
    return { delivered: false, aborted: true, confirmedNotSent: true };
  }
  if (!ctx.teamHub.downloadDocument || !runner.adapter.sendMedia) {
    return { delivered: false };
  }
  const downloaded = await ctx.teamHub.downloadDocument(
    runner.bindingId,
    documentId,
    Math.min(
      MAX_OUTBOUND_DOCUMENT_BYTES,
      runner.adapter.capabilities.maxMediaBytes ?? Infinity,
    ),
    runner.signal,
  );
  if (!(await verifyRunnerAuthorized(runner, ctx, eventRoomId))) {
    return { delivered: false, aborted: true, confirmedNotSent: true };
  }
  if (!downloaded) {
    ctx.logger.log("warn", "channels.outbound_document_download_failed", {
      binding_id: runner.bindingId,
      document_id: documentId,
    });
    return { delivered: false };
  }

  const rawName = downloaded.filename || fallbackName;
  const rawMediaType = downloaded.mediaType || fallbackMediaType;
  const markdown = isMarkdownFile(rawName, rawMediaType);
  const filename = readableDocumentFilename(
    downloaded.filename,
    fallbackName,
    markdown,
  );
  const mediaType = rawMediaType || (markdown ? "text/markdown" : undefined);

  const allowed = runner.adapter.capabilities.media;
  if (
    allowed &&
    !allowed.includes(mediaType?.startsWith("image/") ? "image" : "file")
  ) {
    return { delivered: false };
  }

  const outcome = await sendMediaWithRetry(
    runner,
    {
      filename,
      ...(mediaType ? { mediaType } : {}),
      bytes: downloaded.bytes,
      deliveryPart: "media:" + documentId,
      roomSeq,
      ...(teamHubMessageId ? { teamHubMessageId } : {}),
      ...(runner.signal ? { signal: runner.signal } : {}),
    },
    { ctx, eventRoomId },
    beforePhysicalSend,
    disarmPhysicalSend,
  );
  if (outcome.ok) {
    return {
      delivered: true,
      ...(outcome.adapterStatePatch
        ? { adapterStatePatch: outcome.adapterStatePatch }
        : {}),
    };
  }
  if (outcome.intentCasConflict) {
    return {
      delivered: false,
      aborted: true,
      confirmedNotSent: false,
      intentCasConflict: true,
    };
  }
  if (!isRunnerActive(runner, eventRoomId)) {
    return {
      delivered: false,
      aborted: true,
      confirmedNotSent: isConfirmedNotSentOutcome(outcome),
    };
  }
  if (isAbortedSendOutcome(outcome)) {
    return {
      delivered: false,
      aborted: true,
      confirmedNotSent: isConfirmedNotSentOutcome(outcome),
    };
  }
  ctx.logger.log("warn", "channels.outbound_document_send_failed", {
    binding_id: runner.bindingId,
    document_id: documentId,
    error_code: outcome.errorCode,
  });
  const mustPause = shouldPauseOnSendFailure(outcome);
  return {
    delivered: false,
    ...(mustPause ? { fatalFailure: outcome } : {}),
  };
}

export async function advanceEmptyOutboundEvent(
  runner: OutboundRunnerState,
  eventRoomId: string,
  roomSeq: number,
  ctx: OutboundDeliveryContext,
  resolveSuperseded: (
    runner: OutboundRunnerState,
    eventRoomId: string,
    roomSeq: number,
    clearTransition: boolean,
  ) => {
    readonly clearCard: boolean;
    readonly clearQuestionDelivery: boolean;
    readonly clearOutboundProgress: boolean;
  },
): Promise<boolean> {
  const clearTransition = Boolean(
    runner.pendingCardTransition &&
    runner.pendingCardTransition.roomId === eventRoomId &&
    runner.pendingCardTransition.roomSeq <= roomSeq,
  );
  const superseded = resolveSuperseded(
    runner,
    eventRoomId,
    roomSeq,
    clearTransition,
  );
  const patch: Record<string, unknown> = {
    ...(clearTransition ? { pending_card_transition: null } : {}),
    ...(superseded.clearCard ? { active_card_ref: null } : {}),
    ...(superseded.clearQuestionDelivery
      ? { pending_question_delivery: null }
      : {}),
    ...(superseded.clearOutboundProgress ? { outbound_progress: null } : {}),
  };
  const preClearSnapshot = captureRunnerCardStateSnapshot(runner);
  const ok = await ctx.teamHub.reportStatus(runner.bindingId, {
    ...sameRoomCasFields(runner, eventRoomId),
    outbound_room_seq: roomSeq,
    ...(superseded.clearCard ? { clear_pending_card: true } : {}),
    ...(Object.keys(patch).length > 0 ? { adapter_state_patch: patch } : {}),
  });
  if (
    !ok ||
    !isRunnerActive(runner, eventRoomId) ||
    runner.outboundRoomEpoch !== preClearSnapshot.roomEpoch
  ) {
    return false;
  }
  const stateDrifted = hasRunnerCardStateDrifted(runner, preClearSnapshot);
  runner.outboundSeq = Math.max(runner.outboundSeq, roomSeq);
  if (stateDrifted) {
    return false;
  }
  if (clearTransition) {
    runner.pendingCardTransition = undefined;
  }
  if (superseded.clearOutboundProgress) {
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
  }
  if (superseded.clearQuestionDelivery) {
    runner.pendingQuestionDelivery = undefined;
  }
  if (superseded.clearCard) {
    runner.pendingCard = undefined;
    runner.initialActiveCardRef = undefined;
    runner.adapter.syncPendingCard?.(undefined);
  }
  return true;
}

export function buildAdapterStatusReport(
  update: AdapterStatusUpdate,
): InternalIMChannelStatusReport {
  if (update.preserveRuntimeStatus) {
    return {
      ...(update.adapterStatePatch
        ? { adapter_state_patch: update.adapterStatePatch }
        : {}),
    };
  }
  return {
    runtime_status: update.runtimeStatus,
    ...(update.errorCode === null
      ? { clear_error_code: true }
      : update.errorCode !== undefined
        ? { runtime_error_code: update.errorCode }
        : {}),
    ...(update.cooldownUntil === null
      ? { clear_cooldown: true }
      : update.cooldownUntil !== undefined
        ? { cooldown_until: update.cooldownUntil }
        : {}),
    ...(update.conditionalRuntimeClear
      ? { conditional_runtime_clear: true }
      : {}),
    ...(update.expectedRuntimeStatus
      ? { expected_runtime_status: update.expectedRuntimeStatus }
      : {}),
    ...(update.expectedRuntimeErrorCode !== undefined
      ? { expected_runtime_error_code: update.expectedRuntimeErrorCode }
      : {}),
    ...(update.expectedCooldownUntil
      ? { expected_cooldown_until: update.expectedCooldownUntil }
      : {}),
    ...(update.expectedCooldownAbsent
      ? { expected_cooldown_absent: true }
      : {}),
    ...(update.adapterStatePatch
      ? { adapter_state_patch: update.adapterStatePatch }
      : {}),
  };
}

export function rememberBoundedSetEntry(
  set: Set<string>,
  entry: string,
  maxEntries: number,
): void {
  set.delete(entry);
  set.add(entry);
  while (set.size > maxEntries) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export async function reconcileConcurrentPendingCardChange(
  runner: OutboundRunnerState,
  ctx: OutboundDeliveryContext,
  eventRoomId: string,
  persistedCard: PendingCardState,
): Promise<void> {
  if (
    runner.roomId !== eventRoomId ||
    isSamePendingCardStep(runner.pendingCard, persistedCard)
  ) {
    return;
  }
  if (runner.pendingCard === undefined) {
    const liveRefId =
      typeof runner.initialActiveCardRef?.decisionId === "string" &&
      runner.initialActiveCardRef.decisionId.trim()
        ? runner.initialActiveCardRef.decisionId.trim()
        : undefined;
    if (liveRefId && liveRefId !== persistedCard.decisionId) {
      return;
    }
    await ctx.teamHub.reportStatus(runner.bindingId, {
      ...sameRoomCasFields(runner, eventRoomId),
      clear_pending_card: true,
      clear_pending_card_decision_id: persistedCard.decisionId,
      adapter_state_patch: { active_card_ref: null },
    });
    return;
  }
  const currentCard = runner.pendingCard;
  const refPatch = runner.adapter.getPendingCardStatePatch?.(currentCard);
  const validRefPatch =
    refPatch &&
    cardRefMatchesPendingCard(extractActiveCardRef(refPatch), currentCard)
      ? refPatch
      : undefined;
  await ctx.teamHub.reportStatus(runner.bindingId, {
    ...sameRoomCasFields(runner, eventRoomId),
    pending_card: currentCard as unknown as Record<string, unknown>,
    adapter_state_patch: validRefPatch ?? { active_card_ref: null },
  });
}
