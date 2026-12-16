import type { JsonLogger } from "@linger/service-kit/node";

import { isRateLimitRuntimeErrorCode, type ChannelAdapter } from "./adapter.js";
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
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
  InternalIMChannelStatusReport,
  StatusReportOutcome,
} from "./teamhub-client.js";

const DEFAULT_READBACK_TIMEOUT_MS = 2_500;
export const LEDGER_RETRY_DELAY_MS = 250;
export const CONFLICT_READBACK_KEY = "__conflict_readback__";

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
  readonly adapter?: Pick<ChannelAdapter, "syncRateLimitUntil" | "canSend">;
  roomId: string | undefined;
  persistedOutboundRoomId?: string | undefined;
  outboundRoomEpoch?: number | undefined;
  outboundRoomEpochConfirmed?: boolean | undefined;
  outboundSeq: number;
  outboundProgress?: OutboundEventProgress | undefined;
  armedCardProgressKey?: string | undefined;
  foreignIntentWatch?: ForeignOutboundIntentWatch | undefined;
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
  readonly safeToContinue: boolean;
  readonly foreignIntentDetected: boolean;
  readonly foreignIntent?: OutboundInFlightIntent | undefined;
  readonly foreignRoomEpoch?: number | undefined;
  readonly ownConflictedIntentDetected?: boolean | undefined;
  readonly ownIntent?: OutboundInFlightIntent | undefined;
  readonly syncedCooldownUntilMs?: number | undefined;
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

/**
 * Applies an authoritative TeamHub binding snapshot onto a runner after a 409
 * intent CAS conflict or during read-only foreign-intent polling. Never copies
 * a foreign writer's live `inFlightIntent` onto `runner.outboundProgress` where
 * local ambiguous-promotion could wipe it with its own CAS; instead transitions
 * the runner into read-only foreign-intent watch until the owner clears it.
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
  const roomChanged = Boolean(
    (dbRoomId && runner.roomId && dbRoomId !== runner.roomId) ||
    (dbEpoch !== undefined &&
      runner.outboundRoomEpoch !== undefined &&
      dbEpoch > runner.outboundRoomEpoch),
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

  const dbProgress = parseOutboundEventProgress(
    binding.adapter_state?.outbound_progress,
  );
  const matchingDbProgress =
    dbProgress && (!runner.roomId || dbProgress.roomId === runner.roomId)
      ? dbProgress
      : undefined;

  if (
    (!runner.roomId ||
      !binding.outbound_room_id ||
      binding.outbound_room_id === runner.roomId) &&
    binding.outbound_room_seq > runner.outboundSeq
  ) {
    runner.outboundSeq = binding.outbound_room_seq;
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
      options?.conflictedIntentId &&
      dbIntent.intentId &&
      dbIntent.intentId === options.conflictedIntentId &&
      (!options.conflictedRoomId ||
        dbIntent.roomId === options.conflictedRoomId) &&
      (options.conflictedRoomEpoch === undefined ||
        dbEpoch === undefined ||
        dbEpoch === options.conflictedRoomEpoch),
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
  if (!activeDbProgress) {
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
