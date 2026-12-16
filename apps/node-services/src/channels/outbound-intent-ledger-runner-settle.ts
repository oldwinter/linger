import {
  applyAuthoritativeBindingReadback,
  buildOutboundIntentSettlementReport,
  CONFLICT_READBACK_KEY,
  LEDGER_RETRY_DELAY_MS,
  readAuthoritativeBindingForIntentReconcile,
  reportStatusDetailedOrFallback,
  syncAuthoritativePostSettlementCardState,
  type AuthoritativeReadbackApplyResult,
  type IntentLedgerRunnerTarget,
  type PendingOutboundIntentSettlement,
  type RecordPendingOutboundIntentInput,
  type SettlePendingIntentsDeps,
} from "./outbound-intent-ledger-readback.js";
import {
  settleOwnConflictedIntentFromReadback,
  type OwnConflictedIntentLedgerOps,
} from "./outbound-intent-ledger-settle.js";

const DEFAULT_FLUSH_ATTEMPT_TIMEOUT_MS = 1_500;

export interface RunnerPendingSettlementLedgerOps extends OwnConflictedIntentLedgerOps {
  readonly waitInFlightFlush: (bindingId: string) => Promise<void>;
  readonly clearBinding: (bindingId: string) => boolean;
  readonly getPendingForBinding: (
    bindingId: string,
  ) => readonly PendingOutboundIntentSettlement[];
  readonly hasPendingForBinding: (bindingId: string) => boolean;
  readonly verifyEntryCurrentWithDisk: (
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ) => boolean;
  readonly markConflictNeedsReadback: (params: {
    readonly bindingId: string;
    readonly intentId?: string | undefined;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
    readonly expectedEntry?: PendingOutboundIntentSettlement | undefined;
  }) => PendingOutboundIntentSettlement | undefined;
  readonly markForeignIntentWatch: (params: {
    readonly bindingId: string;
    readonly foreignIntentId?: string | undefined;
    readonly conflictedIntentId?: string | undefined;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
    readonly expectedEntry?: PendingOutboundIntentSettlement | undefined;
  }) => boolean;
  readonly nextForeignIntentWatchDelayMs: (bindingId: string) => number;
  readonly collectOwnedIntentIds: (bindingId: string) => ReadonlySet<string>;
  readonly promoteOwnConflictToPendingWrite: (
    input: RecordPendingOutboundIntentInput,
    expectedEntry?: PendingOutboundIntentSettlement,
  ) => boolean;
}

function enterForeignWatchFromReadback(
  ledger: RunnerPendingSettlementLedgerOps,
  runner: IntentLedgerRunnerTarget,
  bindingId: string,
  readbackEntry: PendingOutboundIntentSettlement,
  conflictedIntentId: string | undefined,
  applied: AuthoritativeReadbackApplyResult,
  deps: SettlePendingIntentsDeps,
  reconcileRoomSwitch: boolean,
): false {
  ledger.markForeignIntentWatch({
    bindingId,
    foreignIntentId: applied.foreignIntent?.intentId,
    conflictedIntentId,
    roomId: applied.foreignIntent?.roomId ?? readbackEntry.roomId,
    roomSeq: applied.foreignIntent?.roomSeq ?? readbackEntry.roomSeq,
    roomEpoch:
      applied.foreignRoomEpoch ??
      runner.foreignIntentWatch?.roomEpoch ??
      readbackEntry.roomEpoch,
    expectedEntry: readbackEntry,
  });
  const pollDelayMs = ledger.nextForeignIntentWatchDelayMs(bindingId);
  deps.logger.log("warn", "channels.outbound_foreign_intent_watch", {
    binding_id: bindingId,
    ...(conflictedIntentId ? { conflicted_intent_id: conflictedIntentId } : {}),
    ...(applied.foreignIntent?.intentId
      ? { foreign_intent_id: applied.foreignIntent.intentId }
      : {}),
    room_seq: applied.foreignIntent?.roomSeq ?? readbackEntry.roomSeq,
    next_poll_ms: pollDelayMs,
  });
  if (reconcileRoomSwitch) {
    deps.reconcileBestEffort?.();
  }
  deps.scheduleRetry?.(pollDelayMs);
  return false;
}

/**
 * Settles all cross-runner pending entries for `runner.bindingId` BEFORE
 * normal outbound delivery or `ambiguousDelivery` promotion may run.
 * Returns true only when all pending entries are durably confirmed and
 * cleared (including on-disk unlink) or authoritatively reconciled as safe
 * to continue.
 */
export async function settlePendingEntriesForRunner(
  ledger: RunnerPendingSettlementLedgerOps,
  runner: IntentLedgerRunnerTarget,
  deps: SettlePendingIntentsDeps,
): Promise<boolean> {
  const bindingId = runner.bindingId;
  await ledger.waitInFlightFlush(bindingId);
  if (deps.isRevoked?.(bindingId)) {
    ledger.clearBinding(bindingId);
    runner.foreignIntentWatch = undefined;
    return false;
  }
  const entries = ledger.getPendingForBinding(bindingId);
  if (entries.length === 0) {
    return true;
  }

  for (const entry of entries) {
    if (!ledger.isEntryCurrent(bindingId, entry)) {
      return false;
    }
    if (
      entry.state === "pending_write" &&
      runner.outboundRoomEpochConfirmed === true &&
      entry.roomEpoch !== undefined &&
      runner.outboundRoomEpoch !== undefined &&
      runner.outboundRoomEpoch > entry.roomEpoch
    ) {
      const newerEpochIntent =
        runner.outboundProgress && !runner.outboundProgress.ambiguousDelivery
          ? runner.outboundProgress.inFlightIntent
          : undefined;
      if (newerEpochIntent) {
        ledger.markForeignIntentWatch({
          bindingId,
          foreignIntentId: newerEpochIntent.intentId,
          conflictedIntentId: entry.intentId,
          roomId: newerEpochIntent.roomId,
          roomSeq: newerEpochIntent.roomSeq,
          roomEpoch: runner.outboundRoomEpoch,
          expectedEntry: entry,
        });
        runner.outboundProgress = undefined;
        runner.armedCardProgressKey = undefined;
        runner.foreignIntentWatch = {
          ...(newerEpochIntent.intentId
            ? { intentId: newerEpochIntent.intentId }
            : {}),
          conflictedIntentId: entry.intentId,
          roomId: newerEpochIntent.roomId,
          roomSeq: newerEpochIntent.roomSeq,
          roomEpoch: runner.outboundRoomEpoch,
        };
        deps.scheduleRetry?.(ledger.nextForeignIntentWatchDelayMs(bindingId));
        return false;
      }
      if (!ledger.clearEntryIfMatches(bindingId, entry)) {
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return false;
      }
      continue;
    }

    let readbackEntry: PendingOutboundIntentSettlement = entry;
    if (entry.state === "pending_write") {
      const preWriteRoomId = runner.roomId;
      const preWriteEpoch = runner.outboundRoomEpoch;
      const report = buildOutboundIntentSettlementReport(entry);
      const outcome = await reportStatusDetailedOrFallback(
        deps.teamHub,
        bindingId,
        report,
        AbortSignal.timeout(DEFAULT_FLUSH_ATTEMPT_TIMEOUT_MS),
      );
      if (outcome.ok) {
        const cleared = ledger.clearEntryIfMatches(bindingId, entry);
        if (!cleared) {
          deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
          return false;
        }
        if (
          runner.roomId !== preWriteRoomId ||
          runner.outboundRoomEpoch !== preWriteEpoch ||
          runner.roomId !== entry.roomId ||
          (entry.roomEpoch !== undefined &&
            runner.outboundRoomEpoch !== undefined &&
            runner.outboundRoomEpoch !== entry.roomEpoch)
        ) {
          return false;
        }
        if (entry.clearOutboundProgress) {
          const targetSeq = entry.advanceWatermarkSeq ?? entry.roomSeq;
          if (targetSeq > runner.outboundSeq) {
            runner.outboundSeq = targetSeq;
          }
          runner.outboundProgress = undefined;
          runner.armedCardProgressKey = undefined;
        } else if (runner.outboundSeq < entry.roomSeq) {
          runner.outboundProgress = entry.confirmedProgress;
        }
        if (
          entry.clearTransition &&
          runner.pendingCardTransition &&
          runner.pendingCardTransition.roomId === entry.roomId &&
          runner.pendingCardTransition.roomSeq <= entry.roomSeq
        ) {
          runner.pendingCardTransition = undefined;
        }
        if (entry.clearStaleQuestionDelivery) {
          runner.pendingQuestionDelivery = undefined;
        }
        if (
          entry.closedDecisionId ||
          entry.clearActiveCardRef ||
          outcome.cardStateAuthoritative
        ) {
          const clearedDecisionIds = new Set<string>();
          if (entry.closedDecisionId) {
            clearedDecisionIds.add(entry.closedDecisionId);
          }
          await syncAuthoritativePostSettlementCardState(runner, outcome, {
            expectedRoomId: entry.roomId,
            expectedRoomEpoch: preWriteEpoch,
            isStillValid: () =>
              runner.roomId === preWriteRoomId &&
              runner.outboundRoomEpoch === preWriteEpoch &&
              runner.roomId === entry.roomId,
            attemptedCardClear: Boolean(
              entry.closedDecisionId || entry.clearActiveCardRef,
            ),
            clearedDecisionIds,
            teamHub: deps.teamHub,
          });
        }
        if (entry.failureReport) {
          deps.onFailureReportCommitted?.(entry.failureReport);
          const untilMs = entry.failureReport.cooldownUntil
            ? Date.parse(entry.failureReport.cooldownUntil)
            : Number.NaN;
          if (Number.isFinite(untilMs)) {
            runner.adapter?.syncRateLimitUntil?.(untilMs);
          }
          if (Number.isFinite(untilMs) && untilMs > Date.now()) {
            deps.scheduleRetry?.(Math.max(untilMs - Date.now(), 250));
            return false;
          }
        }
        continue;
      }
      if (outcome.reason === "not_found") {
        const cleared = ledger.clearEntryIfMatches(bindingId, entry);
        if (!cleared) {
          deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
          return false;
        }
        if (
          runner.roomId === preWriteRoomId &&
          runner.outboundRoomEpoch === preWriteEpoch &&
          runner.foreignIntentWatch?.roomId === entry.roomId &&
          runner.foreignIntentWatch.roomEpoch === entry.roomEpoch
        ) {
          runner.foreignIntentWatch = undefined;
        }
        deps.reconcileBestEffort?.();
        return false;
      }
      if (outcome.reason === "uncertain") {
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return false;
      }
      const promotedReadback = ledger.markConflictNeedsReadback({
        bindingId,
        intentId: entry.intentId,
        roomId: entry.roomId,
        roomSeq: entry.roomSeq,
        roomEpoch: entry.roomEpoch,
        expectedEntry: entry,
      });
      if (!promotedReadback) {
        return false;
      }
      readbackEntry = promotedReadback;
      deps.logger.log("warn", "channels.outbound_intent_cas_conflict", {
        binding_id: bindingId,
        intent_id: entry.intentId,
        kind: entry.kind,
        room_seq: entry.roomSeq,
      });
    }

    const preReadRoomId = runner.roomId;
    const preReadEpoch = runner.outboundRoomEpoch;
    const readRes = await readAuthoritativeBindingForIntentReconcile(
      deps.teamHub,
      bindingId,
    );
    if (readRes.status === "error") {
      deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
      return false;
    }
    if (
      !ledger.verifyEntryCurrentWithDisk(bindingId, readbackEntry) ||
      runner.roomId !== preReadRoomId ||
      runner.outboundRoomEpoch !== preReadEpoch
    ) {
      return false;
    }
    if (readRes.status === "missing") {
      const cleared = ledger.clearEntryIfMatches(bindingId, readbackEntry);
      if (!cleared) {
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return false;
      }
      if (
        runner.foreignIntentWatch?.roomId === readbackEntry.roomId &&
        runner.foreignIntentWatch.roomEpoch === readbackEntry.roomEpoch
      ) {
        runner.foreignIntentWatch = undefined;
      }
      deps.reconcileBestEffort?.();
      return false;
    }
    const conflictedIntentId =
      readbackEntry.state === "foreign_intent_watch" ||
      readbackEntry.intentId === CONFLICT_READBACK_KEY
        ? undefined
        : readbackEntry.intentId;
    const applied = applyAuthoritativeBindingReadback(runner, readRes.binding, {
      conflictedIntentId,
      conflictedRoomId: readbackEntry.roomId,
      conflictedRoomEpoch: readbackEntry.roomEpoch,
      ownedIntentIds: ledger.collectOwnedIntentIds(bindingId),
    });
    if (applied.staleSnapshot) {
      deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
      return false;
    }
    if (applied.roomChanged) {
      if (applied.foreignIntentDetected) {
        return enterForeignWatchFromReadback(
          ledger,
          runner,
          bindingId,
          readbackEntry,
          conflictedIntentId,
          applied,
          deps,
          true,
        );
      }
      if (!ledger.clearEntryIfMatches(bindingId, readbackEntry)) {
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return false;
      }
      deps.reconcileBestEffort?.();
      return false;
    }
    if (applied.ownConflictedIntentDetected && applied.ownIntent) {
      const settledOwn = await settleOwnConflictedIntentFromReadback(
        ledger,
        runner,
        readbackEntry,
        applied.ownIntent,
        readRes.binding,
        deps,
      );
      if (!settledOwn) {
        return false;
      }
      continue;
    }
    if (applied.foreignIntentDetected) {
      return enterForeignWatchFromReadback(
        ledger,
        runner,
        bindingId,
        readbackEntry,
        conflictedIntentId,
        applied,
        deps,
        false,
      );
    }
    if (!ledger.clearEntryIfMatches(bindingId, readbackEntry)) {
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
  }

  return !ledger.hasPendingForBinding(bindingId);
}
