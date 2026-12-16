import { sleep } from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  applyAuthoritativeBindingReadback,
  buildOutboundIntentSettlementReport,
  CONFLICT_READBACK_KEY,
  extractActiveDbIntentFromBinding,
  LEDGER_RETRY_DELAY_MS,
  readAuthoritativeBindingForIntentReconcile,
  reportStatusDetailedOrFallback,
  syncAuthoritativePostSettlementCardState,
  type AuthoritativeReadbackApplyResult,
  type IntentLedgerFlushDeps,
  type IntentLedgerFlushOptions,
  type IntentLedgerRunnerTarget,
  type PendingOutboundIntentSettlement,
  type RecordPendingOutboundIntentInput,
  type SettlePendingIntentsDeps,
} from "./outbound-intent-ledger-readback.js";
import {
  FOREIGN_INTENT_WATCH_KEY,
  isDiskEpochStrictlyNewer,
  maxPersistedEntryEpoch,
  ownedIntentIdOfPersistedEntry,
  serializeSettlementToPersistedEntry,
  settleOwnConflictedIntentFromReadback,
  type OwnConflictedIntentLedgerOps,
} from "./outbound-intent-ledger-settle.js";
import {
  buildOwnerIntentEntryFilename,
  deleteOutboundIntentLedgerEntryByFilename,
  loadOutboundIntentLedgerEntries,
  readOutboundIntentLedgerEntryByFilename,
  tryClaimDeadOwnerArmedEntry,
  writeOutboundIntentLedgerEntry,
  type PersistedOutboundIntentEntry,
  type PersistedOwnerArmedIntentEntry,
} from "./outbound-intent-ledger-store.js";
import type { InternalIMChannelBinding } from "./teamhub-client.js";

const DEFAULT_FLUSH_MAX_ATTEMPTS = 3;
const DEFAULT_FLUSH_MAX_TOTAL_MS = 2_500;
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

export interface LedgerFlushBindingOps {
  readonly getPendingForBinding: (
    bindingId: string,
  ) => readonly PendingOutboundIntentSettlement[];
  readonly clearBinding: (bindingId: string) => boolean;
  readonly isEntryCurrent: (
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ) => boolean;
  readonly verifyEntryCurrentWithDisk: (
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ) => boolean;
  readonly clearEntryIfMatches: (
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
  readonly persistSnapshot: () => boolean;
}

/**
 * Executes bounded CAS flush attempts for all `pending_write` entries of
 * `bindingId`, deferring with snapshot persistence on transient failure.
 */
export async function runFlushBindingEntries(
  ledger: LedgerFlushBindingOps,
  bindingId: string,
  deps: IntentLedgerFlushDeps,
  defaultRetryBaseMs: number,
  options?: IntentLedgerFlushOptions,
): Promise<void> {
  const maxAttempts = Math.max(
    1,
    options?.maxAttempts ?? DEFAULT_FLUSH_MAX_ATTEMPTS,
  );
  const retryBaseMs = Math.max(1, options?.retryBaseMs ?? defaultRetryBaseMs);
  const maxTotalMs = Math.max(
    100,
    options?.maxTotalMs ?? DEFAULT_FLUSH_MAX_TOTAL_MS,
  );
  const perAttemptTimeoutMs = Math.max(
    100,
    options?.perAttemptTimeoutMs ?? DEFAULT_FLUSH_ATTEMPT_TIMEOUT_MS,
  );
  const deadlineMs = Date.now() + maxTotalMs;

  for (const entry of ledger.getPendingForBinding(bindingId)) {
    if (deps.isRevoked?.(bindingId)) {
      ledger.clearBinding(bindingId);
      return;
    }
    if (
      entry.state !== "pending_write" ||
      !ledger.isEntryCurrent(bindingId, entry)
    ) {
      continue;
    }
    const report = buildOutboundIntentSettlementReport(entry);
    let settled = false;
    let attemptsUsed = 0;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (deps.isRevoked?.(bindingId)) {
        ledger.clearBinding(bindingId);
        return;
      }
      if (!ledger.verifyEntryCurrentWithDisk(bindingId, entry)) {
        settled = true;
        break;
      }
      const remainingMs = deadlineMs - Date.now();
      if (attempt > 0 && remainingMs <= 0) {
        break;
      }
      attemptsUsed = attempt + 1;
      const attemptTimeout = Math.max(
        100,
        Math.min(
          perAttemptTimeoutMs,
          remainingMs > 0 ? remainingMs : perAttemptTimeoutMs,
        ),
      );
      const outcome = await reportStatusDetailedOrFallback(
        deps.teamHub,
        bindingId,
        report,
        AbortSignal.timeout(attemptTimeout),
      );
      if (!ledger.verifyEntryCurrentWithDisk(bindingId, entry)) {
        settled = true;
        break;
      }
      if (outcome.ok) {
        if (ledger.clearEntryIfMatches(bindingId, entry)) {
          settled = true;
        }
        break;
      }
      if (outcome.reason === "conflict") {
        ledger.markConflictNeedsReadback({
          bindingId,
          intentId: entry.intentId,
          roomId: entry.roomId,
          roomSeq: entry.roomSeq,
          roomEpoch: entry.roomEpoch,
          expectedEntry: entry,
        });
        deps.logger.log("warn", "channels.outbound_intent_flush_cas_conflict", {
          binding_id: bindingId,
          intent_id: entry.intentId,
          kind: entry.kind,
          room_seq: entry.roomSeq,
        });
        settled = true;
        break;
      }
      if (outcome.reason === "not_found" || outcome.reason === "invalid") {
        if (ledger.clearEntryIfMatches(bindingId, entry)) {
          settled = true;
        }
        break;
      }
      if (attempt + 1 < maxAttempts) {
        const waitMs = Math.min(
          retryBaseMs * 2 ** attempt,
          Math.max(0, deadlineMs - Date.now()),
        );
        if (waitMs > 0) {
          await sleep(waitMs).catch(() => undefined);
        }
      }
    }
    if (!settled && ledger.isEntryCurrent(bindingId, entry)) {
      ledger.persistSnapshot();
      deps.logger.log("warn", "channels.outbound_intent_flush_deferred", {
        binding_id: bindingId,
        intent_id: entry.intentId,
        kind: entry.kind,
        room_seq: entry.roomSeq,
        attempts: attemptsUsed,
      });
    }
  }
}

export interface StartupSnapshotReconcileLedgerOps {
  readonly getOwnerArmedForBinding: (
    bindingId: string,
  ) => readonly PersistedOwnerArmedIntentEntry[];
  readonly clearOwnerArmed: (
    bindingId: string,
    intentId: string,
    roomId: string,
    roomEpoch: number | undefined,
  ) => boolean;
  readonly getPendingForBinding: (
    bindingId: string,
  ) => readonly PendingOutboundIntentSettlement[];
  readonly getForeignIntentWatch: (
    bindingId: string,
  ) => PendingOutboundIntentSettlement | undefined;
  readonly hasOwnedIntentProof: (
    bindingId: string,
    intentId: string | undefined,
    roomId: string,
    roomEpoch: number | undefined,
  ) => boolean;
  readonly clearEntryIfMatches: (
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ) => boolean;
  readonly markForeignIntentWatch: (params: {
    readonly bindingId: string;
    readonly foreignIntentId?: string | undefined;
    readonly conflictedIntentId?: string | undefined;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
  }) => boolean;
}

/**
 * Reconciles a freshly fetched TeamHub binding snapshot against local owner
 * proofs BEFORE hydrating a newly started runner.
 */
export function reconcileStartupBindingSnapshotWithLedger(
  ledger: StartupSnapshotReconcileLedgerOps,
  binding: InternalIMChannelBinding,
): PendingOutboundIntentSettlement | undefined {
  const bindingId = binding.id;
  const { dbRoomId, dbEpoch, dbWatermark, activeIntent } =
    extractActiveDbIntentFromBinding(binding);

  for (const armed of ledger.getOwnerArmedForBinding(bindingId)) {
    if (activeIntent?.intentId && armed.intentId === activeIntent.intentId) {
      continue;
    }
    const superseded =
      (dbRoomId !== undefined && armed.roomId !== dbRoomId) ||
      (dbEpoch !== undefined &&
        armed.roomEpoch !== undefined &&
        dbEpoch > armed.roomEpoch) ||
      (dbRoomId !== undefined &&
        armed.roomId === dbRoomId &&
        armed.roomSeq <= dbWatermark);
    if (superseded) {
      ledger.clearOwnerArmed(
        bindingId,
        armed.intentId,
        armed.roomId,
        armed.roomEpoch,
      );
    }
  }

  const entries = ledger.getPendingForBinding(bindingId);
  const existingWatch = ledger.getForeignIntentWatch(bindingId);

  if (activeIntent) {
    const ownedProof = activeIntent.intentId
      ? ledger.hasOwnedIntentProof(
          bindingId,
          activeIntent.intentId,
          activeIntent.roomId,
          dbEpoch,
        )
      : false;
    if (ownedProof) {
      if (
        existingWatch &&
        existingWatch.foreignIntentId === activeIntent.intentId
      ) {
        ledger.clearEntryIfMatches(bindingId, existingWatch);
      }
      const ownReadback = entries.find(
        (e) =>
          e.state === "needs_readback" &&
          e.intentId !== CONFLICT_READBACK_KEY &&
          e.intentId === activeIntent.intentId &&
          e.roomId === activeIntent.roomId &&
          (e.roomEpoch === undefined ||
            dbEpoch === undefined ||
            e.roomEpoch === dbEpoch),
      );
      if (ownReadback) {
        return ownReadback;
      }
      return undefined;
    }

    const olderConflictedId =
      existingWatch && existingWatch.intentId !== FOREIGN_INTENT_WATCH_KEY
        ? existingWatch.intentId
        : (entries.find(
            (e) =>
              e.state === "needs_readback" &&
              e.intentId !== CONFLICT_READBACK_KEY,
          )?.intentId ??
          entries.find(
            (e) =>
              e.state === "pending_write" &&
              (e.roomId !== activeIntent.roomId ||
                (e.roomEpoch !== undefined &&
                  dbEpoch !== undefined &&
                  dbEpoch > e.roomEpoch)),
          )?.intentId);
    const needsRefresh =
      !existingWatch ||
      existingWatch.roomId !== activeIntent.roomId ||
      existingWatch.roomSeq !== activeIntent.roomSeq ||
      existingWatch.roomEpoch !== dbEpoch ||
      existingWatch.foreignIntentId !== activeIntent.intentId;
    if (needsRefresh) {
      ledger.markForeignIntentWatch({
        bindingId,
        foreignIntentId: activeIntent.intentId,
        ...(olderConflictedId ? { conflictedIntentId: olderConflictedId } : {}),
        roomId: activeIntent.roomId,
        roomSeq: activeIntent.roomSeq,
        roomEpoch: dbEpoch,
      });
    }
    return ledger.getForeignIntentWatch(bindingId);
  }

  if (existingWatch) {
    return existingWatch;
  }
  const readbackEntry = entries.find((e) => e.state === "needs_readback");
  if (readbackEntry) {
    return readbackEntry;
  }
  return undefined;
}

/**
 * Persists all unsettled in-memory entries to their isolated per-entry files
 * inside `<persistPath>.d/`, skipping entries superseded by a strictly newer
 * room epoch on disk and marking newly written unpersisted entries persisted.
 */
export function persistLedgerSnapshotToDisk(
  persistPath: string,
  byBinding: ReadonlyMap<
    string,
    ReadonlyMap<string, PendingOutboundIntentSettlement>
  >,
  ownerArmedByBinding: ReadonlyMap<
    string,
    ReadonlyMap<string, PersistedOwnerArmedIntentEntry>
  >,
  options: {
    readonly logger?: JsonLogger | undefined;
    readonly isEntryUnpersisted: (
      entry: PendingOutboundIntentSettlement,
    ) => boolean;
    readonly markEntryPersisted: (
      bindingId: string,
      entry: PendingOutboundIntentSettlement,
    ) => void;
  },
): boolean {
  let allOk = true;
  const bindingIds = new Set<string>([
    ...byBinding.keys(),
    ...ownerArmedByBinding.keys(),
  ]);
  for (const bindingId of bindingIds) {
    const diskForBinding = loadOutboundIntentLedgerEntries(persistPath, {
      bindingIdFilter: bindingId,
      includeLegacy: false,
      logger: options.logger,
    });
    const maxDiskEpoch = maxPersistedEntryEpoch(diskForBinding);
    const perArmed = ownerArmedByBinding.get(bindingId);
    if (perArmed) {
      for (const armed of perArmed.values()) {
        if (isDiskEpochStrictlyNewer(maxDiskEpoch, armed.roomEpoch)) {
          continue;
        }
        const res = writeOutboundIntentLedgerEntry(
          persistPath,
          armed,
          options.logger,
        );
        if (res.status === "failed") {
          allOk = false;
        }
      }
    }
    const perBinding = byBinding.get(bindingId);
    if (perBinding) {
      for (const entry of perBinding.values()) {
        if (isDiskEpochStrictlyNewer(maxDiskEpoch, entry.roomEpoch)) {
          continue;
        }
        const persisted = serializeSettlementToPersistedEntry(entry);
        const res = writeOutboundIntentLedgerEntry(
          persistPath,
          persisted,
          options.logger,
        );
        if (res.status === "failed") {
          allOk = false;
        } else if (options.isEntryUnpersisted(entry)) {
          options.markEntryPersisted(bindingId, entry);
        }
      }
    }
  }
  return allOk;
}

/**
 * Collects all intent IDs currently proven owned by this instance for
 * `bindingId`, optionally scoped to `(roomId, roomEpoch)`.
 */
export function collectOwnedIntentIdsForBinding(
  pendingEntries: readonly PendingOutboundIntentSettlement[],
  ownerArmedEntries: readonly PersistedOwnerArmedIntentEntry[],
  scope?: {
    readonly roomId?: string | undefined;
    readonly roomEpoch?: number | undefined;
  },
): ReadonlySet<string> {
  const ownedIntentIds = new Set<string>();
  const matchesScope = (
    entryRoomId: string,
    entryEpoch: number | undefined,
  ): boolean =>
    (!scope?.roomId || entryRoomId === scope.roomId) &&
    (scope?.roomEpoch === undefined ||
      entryEpoch === undefined ||
      entryEpoch === scope.roomEpoch);
  for (const item of pendingEntries) {
    if (
      (item.state === "pending_write" ||
        (item.state === "needs_readback" &&
          item.intentId !== CONFLICT_READBACK_KEY)) &&
      matchesScope(item.roomId, item.roomEpoch)
    ) {
      ownedIntentIds.add(item.intentId);
    }
  }
  for (const armed of ownerArmedEntries) {
    if (matchesScope(armed.roomId, armed.roomEpoch)) {
      ownedIntentIds.add(armed.intentId);
    }
  }
  return ownedIntentIds;
}

/**
 * Deletes an on-disk `owner__...` file ONLY when it is not owned by a
 * different instance (R15-P1-2), returning `false` on refusal or disk error.
 */
export function deleteOwnOwnerIntentFileOnDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly roomId: string;
    readonly roomEpoch: number | undefined;
    readonly intentId: string;
    readonly instanceId: string;
    readonly logger?: JsonLogger | undefined;
  },
): boolean {
  const filename = buildOwnerIntentEntryFilename(
    params.bindingId,
    params.roomId,
    params.roomEpoch,
    params.intentId,
  );
  const onDisk = readOutboundIntentLedgerEntryByFilename(
    persistPath,
    filename,
    params.logger,
  );
  if (
    onDisk?.kind === "owner_armed" &&
    onDisk.ownerInstanceId &&
    onDisk.ownerInstanceId !== params.instanceId
  ) {
    return false;
  }
  const delRes = deleteOutboundIntentLedgerEntryByFilename(
    persistPath,
    filename,
    params.logger,
  );
  return delRes.status !== "failed";
}

/**
 * Checks whether `<persistPath>.d/` proves ownership of `(bindingId, intentId,
 * roomId, roomEpoch)` for `claimer`, exclusively claiming provably dead local
 * `owner_armed` orphans via atomic `O_CREAT | O_EXCL` claim files.
 */
export function verifyOrClaimOwnedIntentOnDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly intentId: string;
    readonly roomId: string;
    readonly roomEpoch: number | undefined;
    readonly claimer: {
      readonly instanceId: string;
      readonly pid: number;
      readonly host: string;
    };
    readonly isOwnerProvablyDead: (owner: {
      readonly instanceId: string;
      readonly pid: number;
      readonly host: string;
    }) => boolean;
    readonly logger?: JsonLogger | undefined;
  },
): {
  readonly owned: boolean;
  readonly rememberArmed?: PersistedOwnerArmedIntentEntry;
} {
  const exactFilename = buildOwnerIntentEntryFilename(
    params.bindingId,
    params.roomId,
    params.roomEpoch,
    params.intentId,
  );
  const onDisk = readOutboundIntentLedgerEntryByFilename(
    persistPath,
    exactFilename,
    params.logger,
  );
  if (
    !onDisk ||
    onDisk.bindingId !== params.bindingId ||
    onDisk.roomId !== params.roomId ||
    ownedIntentIdOfPersistedEntry(onDisk) !== params.intentId
  ) {
    return { owned: false };
  }
  if (onDisk.kind !== "owner_armed") {
    return { owned: true };
  }
  if (onDisk.ownerInstanceId === params.claimer.instanceId) {
    return { owned: true, rememberArmed: onDisk };
  }
  const claimRes = tryClaimDeadOwnerArmedEntry(
    persistPath,
    onDisk,
    params.claimer,
    params.isOwnerProvablyDead,
    params.logger,
  );
  if (claimRes.status === "claimed") {
    return { owned: true, rememberArmed: claimRes.entry };
  }
  return { owned: false };
}

/**
 * Deletes an unmatched `intentId` owner file on disk for `(roomId, roomEpoch)`
 * only when no strictly newer room epoch exists on disk for `bindingId`.
 */
export function clearUnmatchedOwnIntentForRoomEpochOnDisk(
  persistPath: string,
  params: {
    readonly bindingId: string;
    readonly intentId: string;
    readonly roomId: string;
    readonly roomEpoch: number | undefined;
    readonly instanceId: string;
    readonly logger?: JsonLogger | undefined;
  },
):
  | { readonly status: "done"; readonly ok: boolean }
  | {
      readonly status: "conflict";
      readonly diskForBinding: readonly PersistedOutboundIntentEntry[];
    } {
  const diskForBinding = loadOutboundIntentLedgerEntries(persistPath, {
    bindingIdFilter: params.bindingId,
    includeLegacy: false,
    logger: params.logger,
  });
  if (
    isDiskEpochStrictlyNewer(
      maxPersistedEntryEpoch(diskForBinding),
      params.roomEpoch,
    )
  ) {
    return { status: "conflict", diskForBinding };
  }
  return {
    status: "done",
    ok: deleteOwnOwnerIntentFileOnDisk(persistPath, params),
  };
}
