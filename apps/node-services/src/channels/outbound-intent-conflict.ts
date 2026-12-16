import type { JsonLogger } from "@linger/service-kit/node";

import {
  applyAuthoritativeBindingReadback,
  CONFLICT_READBACK_KEY,
  LEDGER_RETRY_DELAY_MS,
  readAuthoritativeBindingForIntentReconcile,
  type AuthoritativeReadbackApplyResult,
  type IntentLedgerRunnerTarget,
  type PendingOutboundIntentSettlement,
  type PersistedOwnConflictFallback,
} from "./outbound-intent-ledger-readback.js";
import {
  stripTransientOutboundProgressFields,
  type OutboundInFlightIntent,
} from "./outbound-progress.js";
import type {
  ChannelsTeamHubClient,
  InternalIMChannelBinding,
} from "./teamhub-client.js";

export interface OutboundIntentConflictLedger {
  markConflictNeedsReadback(params: {
    readonly bindingId: string;
    readonly intentId?: string | undefined;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
    readonly ownFallback?: PersistedOwnConflictFallback | undefined;
  }): PendingOutboundIntentSettlement | undefined;
  markForeignIntentWatch(params: {
    readonly bindingId: string;
    readonly foreignIntentId?: string | undefined;
    readonly conflictedIntentId?: string | undefined;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
    readonly expectedEntry?: PendingOutboundIntentSettlement | undefined;
  }): boolean | void;
  nextForeignIntentWatchDelayMs(bindingId: string): number;
  isEntryCurrent?(
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ): boolean;
  verifyEntryCurrentWithDisk?(
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ): boolean;
  clearEntryIfMatches?(
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ): boolean;
  collectOwnedIntentIds?(
    bindingId: string,
    scope?: {
      readonly roomId?: string | undefined;
      readonly roomEpoch?: number | undefined;
    },
  ): ReadonlySet<string>;
  clearIntent(bindingId: string, intentId: string): boolean | void;
  clearBinding(bindingId: string): boolean | void;
}

export type OutboundIntentConflictOutcome =
  | "settled_own_intent"
  | "foreign_watch"
  | "room_changed"
  | "cleared"
  | "retry";

/**
 * Stops all further writes on an HTTP 409 `expected_outbound_intent_id` CAS
 * conflict, marks the intent as `needs_readback` in the cross-runner ledger,
 * and immediately reconciles local runner progress against TeamHub's
 * authoritative binding snapshot. Clearly distinguishes our own still-armed
 * `tok1` (invoking `onOwnIntentDetected` for dedicated own-intent settlement)
 * from a foreign writer's `tok2` (entering persisted read-only `foreign_watch`).
 */
export async function handleOutboundIntentConflict(
  runner: IntentLedgerRunnerTarget,
  deps: {
    readonly teamHub: Pick<
      ChannelsTeamHubClient,
      "listEnabledBindings" | "listEnabledBindingsSnapshot"
    >;
    readonly logger: JsonLogger;
    readonly intentLedger?: OutboundIntentConflictLedger;
    readonly reconcileBestEffort?: () => void;
    readonly scheduleRetry?: (delayMs: number) => void;
  },
  conflict: {
    readonly intentId?: string | undefined;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
    readonly source: string;
    readonly ownFallback?: PersistedOwnConflictFallback | undefined;
    readonly onOwnIntentDetected?: (
      binding: InternalIMChannelBinding,
      ownIntent: OutboundInFlightIntent,
      expectedLedgerEntry?: PendingOutboundIntentSettlement,
    ) => Promise<"settled" | "deferred" | "conflict">;
  },
): Promise<OutboundIntentConflictOutcome> {
  const readbackEntry = deps.intentLedger?.markConflictNeedsReadback({
    bindingId: runner.bindingId,
    intentId: conflict.intentId,
    roomId: conflict.roomId,
    roomSeq: conflict.roomSeq,
    roomEpoch: conflict.roomEpoch,
    ...(conflict.ownFallback ? { ownFallback: conflict.ownFallback } : {}),
  });
  deps.logger.log("warn", "channels.outbound_intent_cas_conflict", {
    binding_id: runner.bindingId,
    source: conflict.source,
    room_seq: conflict.roomSeq,
    ...(conflict.intentId ? { intent_id: conflict.intentId } : {}),
  });
  if (deps.intentLedger && !readbackEntry) {
    // Ledger refused to downgrade a newer foreign_watch or newer room epoch.
    deps.scheduleRetry?.(
      deps.intentLedger.nextForeignIntentWatchDelayMs(runner.bindingId),
    );
    return "retry";
  }

  const isReadbackEntryStillCurrent = (): boolean => {
    if (!deps.intentLedger || !readbackEntry) return true;
    if (deps.intentLedger.verifyEntryCurrentWithDisk) {
      return deps.intentLedger.verifyEntryCurrentWithDisk(
        runner.bindingId,
        readbackEntry,
      );
    }
    return deps.intentLedger.isEntryCurrent
      ? deps.intentLedger.isEntryCurrent(runner.bindingId, readbackEntry)
      : true;
  };

  const clearOwnReadbackEntry = (): boolean => {
    if (!deps.intentLedger) return true;
    if (readbackEntry && deps.intentLedger.clearEntryIfMatches) {
      return deps.intentLedger.clearEntryIfMatches(
        runner.bindingId,
        readbackEntry,
      );
    }
    const res = deps.intentLedger.clearIntent(
      runner.bindingId,
      conflict.intentId?.trim() || CONFLICT_READBACK_KEY,
    );
    return res !== false;
  };

  const enterForeignWatch = (
    applied: AuthoritativeReadbackApplyResult,
    reconcileRoomSwitch: boolean,
  ): OutboundIntentConflictOutcome => {
    const marked = deps.intentLedger?.markForeignIntentWatch({
      bindingId: runner.bindingId,
      foreignIntentId: applied.foreignIntent?.intentId,
      conflictedIntentId: conflict.intentId,
      roomId: applied.foreignIntent?.roomId ?? conflict.roomId,
      roomSeq: applied.foreignIntent?.roomSeq ?? conflict.roomSeq,
      roomEpoch:
        applied.foreignRoomEpoch ??
        runner.foreignIntentWatch?.roomEpoch ??
        conflict.roomEpoch,
      ...(readbackEntry ? { expectedEntry: readbackEntry } : {}),
    });
    if (marked === false) {
      return "retry";
    }
    const pollDelayMs =
      deps.intentLedger?.nextForeignIntentWatchDelayMs(runner.bindingId) ??
      LEDGER_RETRY_DELAY_MS;
    deps.logger.log("warn", "channels.outbound_foreign_intent_watch", {
      binding_id: runner.bindingId,
      source: conflict.source,
      ...(conflict.intentId ? { conflicted_intent_id: conflict.intentId } : {}),
      ...(applied.foreignIntent?.intentId
        ? { foreign_intent_id: applied.foreignIntent.intentId }
        : {}),
      room_seq: applied.foreignIntent?.roomSeq ?? conflict.roomSeq,
      next_poll_ms: pollDelayMs,
    });
    if (reconcileRoomSwitch) {
      deps.reconcileBestEffort?.();
    }
    deps.scheduleRetry?.(pollDelayMs);
    return "foreign_watch";
  };

  for (let pass = 0; pass < 2; pass += 1) {
    const preReadRoomId = runner.roomId;
    const preReadEpoch = runner.outboundRoomEpoch;
    const readRes = await readAuthoritativeBindingForIntentReconcile(
      deps.teamHub,
      runner.bindingId,
    );
    if (
      !isReadbackEntryStillCurrent() ||
      runner.roomId !== preReadRoomId ||
      runner.outboundRoomEpoch !== preReadEpoch
    ) {
      return "retry";
    }
    if (readRes.status === "found") {
      const ownedIntentIds = deps.intentLedger?.collectOwnedIntentIds?.(
        runner.bindingId,
        {
          roomId: conflict.roomId,
          roomEpoch: conflict.roomEpoch,
        },
      );
      const applied = applyAuthoritativeBindingReadback(
        runner,
        readRes.binding,
        {
          conflictedIntentId: conflict.intentId,
          conflictedRoomId: conflict.roomId,
          conflictedRoomEpoch: conflict.roomEpoch,
          ...(ownedIntentIds && ownedIntentIds.size > 0
            ? { ownedIntentIds }
            : {}),
        },
      );
      if (applied.staleSnapshot) {
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return "retry";
      }
      if (applied.roomChanged) {
        if (applied.foreignIntentDetected) {
          return enterForeignWatch(applied, true);
        }
        if (!clearOwnReadbackEntry()) {
          deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
          return "retry";
        }
        deps.reconcileBestEffort?.();
        return "room_changed";
      }
      if (applied.ownConflictedIntentDetected && applied.ownIntent) {
        if (pass === 0 && conflict.onOwnIntentDetected) {
          const ownOutcome = await conflict.onOwnIntentDetected(
            readRes.binding,
            applied.ownIntent,
            readbackEntry,
          );
          if (ownOutcome === "settled") {
            if (isReadbackEntryStillCurrent()) {
              if (!clearOwnReadbackEntry()) {
                deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
                return "retry";
              }
            }
            return "settled_own_intent";
          }
          if (ownOutcome === "deferred") {
            return "retry";
          }
          // Own settlement CAS hit a second 409 (e.g. a real foreign writer
          // took over between read-back and CAS): loop once to re-read DB.
          continue;
        }
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return "retry";
      }
      if (applied.foreignIntentDetected) {
        return enterForeignWatch(applied, false);
      }
      if (!clearOwnReadbackEntry()) {
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return "retry";
      }
      if (
        applied.syncedCooldownUntilMs !== undefined &&
        applied.syncedCooldownUntilMs > Date.now()
      ) {
        deps.scheduleRetry?.(
          Math.max(applied.syncedCooldownUntilMs - Date.now(), 250),
        );
        return "cleared";
      }
      if (!applied.safeToContinue) {
        deps.reconcileBestEffort?.();
      }
      return "cleared";
    }
    if (readRes.status === "missing") {
      const cleared = clearOwnReadbackEntry();
      if (!cleared) {
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return "retry";
      }
      if (
        cleared &&
        (!runner.foreignIntentWatch ||
          (runner.foreignIntentWatch.roomId === conflict.roomId &&
            runner.foreignIntentWatch.roomEpoch === conflict.roomEpoch))
      ) {
        runner.foreignIntentWatch = undefined;
      }
      if (
        runner.outboundProgress &&
        runner.outboundProgress.roomId === conflict.roomId &&
        runner.outboundProgress.roomSeq === conflict.roomSeq
      ) {
        const localIntentId =
          runner.outboundProgress.inFlightIntent?.intentId ??
          runner.outboundProgress.pendingCheckpointIntentId ??
          runner.outboundProgress.ambiguousIntentId;
        if (!conflict.intentId || localIntentId === conflict.intentId) {
          runner.outboundProgress = stripTransientOutboundProgressFields(
            runner.outboundProgress,
          );
        }
      }
      deps.reconcileBestEffort?.();
      return "cleared";
    }
    runner.foreignIntentWatch = {
      ...(conflict.intentId ? { conflictedIntentId: conflict.intentId } : {}),
      roomId: conflict.roomId,
      roomSeq: conflict.roomSeq,
      ...(conflict.roomEpoch !== undefined
        ? { roomEpoch: conflict.roomEpoch }
        : {}),
      pendingReadback: true,
    };
    if (
      runner.outboundProgress &&
      runner.outboundProgress.roomId === conflict.roomId &&
      runner.outboundProgress.roomSeq === conflict.roomSeq
    ) {
      const localIntentId =
        runner.outboundProgress.inFlightIntent?.intentId ??
        runner.outboundProgress.pendingCheckpointIntentId ??
        runner.outboundProgress.ambiguousIntentId;
      if (!conflict.intentId || localIntentId === conflict.intentId) {
        runner.outboundProgress = undefined;
        runner.armedCardProgressKey = undefined;
      }
    }
    deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
    return "retry";
  }
  deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
  return "retry";
}

/**
 * Performs a read-only TeamHub snapshot check for a runner in foreign-intent
 * watch when no Supervisor-level `OutboundIntentRecoveryLedger` is attached.
 * Returns true only once the foreign intent has cleared and delivery may resume.
 */
export async function reconcileForeignIntentWatchForRunner(
  runner: IntentLedgerRunnerTarget,
  deps: {
    readonly teamHub: Pick<
      ChannelsTeamHubClient,
      "listEnabledBindings" | "listEnabledBindingsSnapshot"
    >;
    readonly logger: JsonLogger;
    readonly reconcileBestEffort?: () => void;
    readonly scheduleRetry?: (delayMs: number) => void;
  },
): Promise<boolean> {
  const watch = runner.foreignIntentWatch;
  if (!watch) return true;
  const preReadRoomId = runner.roomId;
  const preReadEpoch = runner.outboundRoomEpoch;
  const readRes = await readAuthoritativeBindingForIntentReconcile(
    deps.teamHub,
    runner.bindingId,
  );
  if (readRes.status === "error") {
    deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
    return false;
  }
  if (
    runner.foreignIntentWatch !== watch ||
    runner.roomId !== preReadRoomId ||
    runner.outboundRoomEpoch !== preReadEpoch
  ) {
    return false;
  }
  if (readRes.status === "missing") {
    runner.foreignIntentWatch = undefined;
    deps.reconcileBestEffort?.();
    return false;
  }
  const applied = applyAuthoritativeBindingReadback(runner, readRes.binding, {
    ...(watch.pendingReadback && watch.conflictedIntentId
      ? {
          conflictedIntentId: watch.conflictedIntentId,
          conflictedRoomId: watch.roomId,
          conflictedRoomEpoch: watch.roomEpoch,
        }
      : {}),
  });
  if (applied.staleSnapshot) {
    deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
    return false;
  }
  if (applied.roomChanged) {
    deps.reconcileBestEffort?.();
    if (applied.foreignIntentDetected) {
      deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
    }
    return false;
  }
  if (applied.foreignIntentDetected) {
    deps.logger.log("warn", "channels.outbound_foreign_intent_watch", {
      binding_id: runner.bindingId,
      ...(applied.foreignIntent?.intentId
        ? { foreign_intent_id: applied.foreignIntent.intentId }
        : {}),
      room_seq: applied.foreignIntent?.roomSeq ?? watch.roomSeq,
      next_poll_ms: LEDGER_RETRY_DELAY_MS,
    });
    deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
    return false;
  }
  if (
    applied.syncedCooldownUntilMs !== undefined &&
    applied.syncedCooldownUntilMs > Date.now()
  ) {
    deps.scheduleRetry?.(
      Math.max(applied.syncedCooldownUntilMs - Date.now(), 250),
    );
    return false;
  }
  if (!applied.safeToContinue) {
    deps.reconcileBestEffort?.();
    return false;
  }
  return true;
}
