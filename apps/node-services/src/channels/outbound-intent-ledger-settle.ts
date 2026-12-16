import type { JsonLogger } from "@linger/service-kit/node";

import {
  buildOutboundIntentSettlementReport,
  classifyDbCardForOwnConflictSettlement,
  CONFLICT_READBACK_KEY,
  LEDGER_RETRY_DELAY_MS,
  reportStatusDetailedOrFallback,
  type IntentLedgerRunnerTarget,
  type PendingOutboundIntentSettlement,
  type RecordPendingOutboundIntentInput,
  type SettlePendingIntentsDeps,
} from "./outbound-intent-ledger-readback.js";
import {
  loadOutboundIntentLedgerFile,
  type PersistedOutboundIntentEntry,
} from "./outbound-intent-ledger-store.js";
import {
  stripTransientOutboundProgressFields,
  type OutboundEventProgress,
  type OutboundInFlightIntent,
} from "./outbound-progress.js";
import {
  parsePendingCardState,
  parsePendingCardTransition,
} from "./pending-card-codec.js";
import type { InternalIMChannelBinding } from "./teamhub-client.js";

const DEFAULT_SETTLE_ATTEMPT_TIMEOUT_MS = 1_500;
export const FOREIGN_INTENT_WATCH_KEY = "__foreign_intent_watch__";

export interface OwnConflictedIntentLedgerOps {
  readonly isEntryCurrent: (
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ) => boolean;
  readonly clearEntryIfMatches: (
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ) => boolean;
  readonly promoteOwnConflictToPendingWrite: (
    input: RecordPendingOutboundIntentInput,
  ) => void;
}

/**
 * Checks whether the on-disk handoff file holds any entry for `bindingId` that
 * differs from `expected` (for example a newer `(R2, epoch2, tok2)` foreign
 * watch written concurrently), returning those entries so callers never erase them.
 */
export function findConflictingDiskEntriesForBinding(
  persistPath: string | undefined,
  bindingId: string,
  expected: PendingOutboundIntentSettlement,
  logger?: JsonLogger,
): PersistedOutboundIntentEntry[] | undefined {
  if (!persistPath) return undefined;
  const onDisk = loadOutboundIntentLedgerFile(persistPath, logger);
  const forBinding = onDisk.filter((item) => item.bindingId === bindingId);
  if (forBinding.length === 0) return undefined;
  const matchesExpected = (item: PersistedOutboundIntentEntry): boolean => {
    if (
      item.roomId !== expected.roomId ||
      item.roomEpoch !== expected.roomEpoch
    ) {
      return false;
    }
    if (expected.state === "foreign_intent_watch") {
      return (
        item.kind === "foreign_watch" &&
        item.observedIntentId === expected.foreignIntentId
      );
    }
    if (expected.state === "needs_readback") {
      const itemKey =
        item.kind === "needs_readback"
          ? item.conflictedIntentId || CONFLICT_READBACK_KEY
          : undefined;
      return item.kind === "needs_readback" && itemKey === expected.intentId;
    }
    return (
      (item.kind === "zero_post_revoke" ||
        item.kind === "post_2xx_checkpoint") &&
      item.intentId === expected.intentId
    );
  };
  const nonMatching = forBinding.filter((item) => !matchesExpected(item));
  return nonMatching.length > 0 ? nonMatching : undefined;
}

/**
 * Hydrates persisted ledger entries into the in-memory per-binding map while
 * preserving `foreign_watch` dominance and LRU bounds.
 */
export function hydrateLedgerBindingsFromPersisted(
  byBinding: Map<string, Map<string, PendingOutboundIntentSettlement>>,
  loaded: readonly PersistedOutboundIntentEntry[],
  options: {
    readonly maxIntentsPerBinding: number;
    readonly nextEntrySeq: () => number;
    readonly trimBindingsLru: () => void;
  },
): void {
  for (const item of loaded) {
    let perBinding = byBinding.get(item.bindingId);
    if (!perBinding) {
      perBinding = new Map();
      byBinding.set(item.bindingId, perBinding);
      options.trimBindingsLru();
    }
    switch (item.kind) {
      case "foreign_watch": {
        perBinding.clear();
        perBinding.set(FOREIGN_INTENT_WATCH_KEY, {
          entrySeq: options.nextEntrySeq(),
          kind: "zero_post_revoke",
          state: "foreign_intent_watch",
          bindingId: item.bindingId,
          intentId: item.conflictedIntentId || FOREIGN_INTENT_WATCH_KEY,
          ...(item.observedIntentId
            ? { foreignIntentId: item.observedIntentId }
            : {}),
          roomId: item.roomId,
          roomSeq: item.roomSeq,
          roomEpoch: item.roomEpoch,
          confirmedProgress: {
            roomId: item.roomId,
            roomSeq: item.roomSeq,
            sentChunks: 0,
            cardSent: false,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
          watchPolls: 0,
          updatedAt: item.updatedAt,
        });
        break;
      }
      case "needs_readback": {
        if (perBinding.has(FOREIGN_INTENT_WATCH_KEY)) {
          break;
        }
        const key = item.conflictedIntentId || CONFLICT_READBACK_KEY;
        for (const [existingKey, existingItem] of perBinding) {
          if (existingKey !== key && existingItem.state === "pending_write") {
            perBinding.delete(existingKey);
          }
        }
        perBinding.set(key, {
          entrySeq: options.nextEntrySeq(),
          kind: item.ownFallback ? "post_2xx_checkpoint" : "zero_post_revoke",
          state: "needs_readback",
          bindingId: item.bindingId,
          intentId: key,
          roomId: item.roomId,
          roomSeq: item.roomSeq,
          roomEpoch: item.roomEpoch,
          confirmedProgress: item.ownFallback?.confirmedProgress ?? {
            roomId: item.roomId,
            roomSeq: item.roomSeq,
            sentChunks: 0,
            cardSent: false,
            cardPersisted: false,
            sentHtmlAttachments: 0,
            sentDocuments: 0,
          },
          ...(item.ownFallback ? { ownFallback: item.ownFallback } : {}),
          updatedAt: item.updatedAt,
        });
        break;
      }
      case "zero_post_revoke":
      case "post_2xx_checkpoint": {
        if (perBinding.has(FOREIGN_INTENT_WATCH_KEY)) {
          break;
        }
        const existing = perBinding.get(item.intentId);
        if (existing?.state === "needs_readback") {
          break;
        }
        perBinding.set(item.intentId, {
          entrySeq: options.nextEntrySeq(),
          kind: item.kind,
          state: "pending_write",
          bindingId: item.bindingId,
          intentId: item.intentId,
          roomId: item.roomId,
          roomSeq: item.confirmedProgress.roomSeq,
          roomEpoch: item.roomEpoch,
          confirmedProgress: item.confirmedProgress,
          ...(item.advanceWatermarkSeq !== undefined
            ? { advanceWatermarkSeq: item.advanceWatermarkSeq }
            : {}),
          ...(item.clearOutboundProgress
            ? { clearOutboundProgress: true }
            : {}),
          ...(item.closedDecisionId
            ? { closedDecisionId: item.closedDecisionId }
            : {}),
          ...(item.clearTransition ? { clearTransition: true } : {}),
          ...(item.clearStaleQuestionDelivery
            ? { clearStaleQuestionDelivery: true }
            : {}),
          ...(item.clearActiveCardRef ? { clearActiveCardRef: true } : {}),
          ...(item.failureReport ? { failureReport: item.failureReport } : {}),
          updatedAt: item.updatedAt,
        });
        while (perBinding.size > options.maxIntentsPerBinding) {
          const oldest = perBinding.keys().next().value;
          if (oldest === undefined) break;
          perBinding.delete(oldest);
        }
        break;
      }
      default: {
        const _exhaustive: never = item;
        void _exhaustive;
      }
    }
  }
}

/**
 * Settles THIS process's own still-armed `inFlightIntent` (`tok1`) observed on
 * authoritative read-back under exact entry-identity and `(roomId, roomEpoch)`
 * CAS, clearing any superseded old Card A while protecting newer Card C.
 */
export async function settleOwnConflictedIntentFromReadback(
  ledger: OwnConflictedIntentLedgerOps,
  runner: IntentLedgerRunnerTarget,
  entry: PendingOutboundIntentSettlement,
  ownIntent: OutboundInFlightIntent,
  binding: InternalIMChannelBinding,
  deps: SettlePendingIntentsDeps,
): Promise<boolean> {
  const bindingId = runner.bindingId;
  const ownIntentId = ownIntent.intentId?.trim();
  if (!ownIntentId) {
    deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
    return false;
  }
  const preRoomId = runner.roomId;
  const preEpoch = runner.outboundRoomEpoch;
  const fallback = entry.ownFallback;
  const baseProgress: OutboundEventProgress =
    stripTransientOutboundProgressFields(
      fallback?.confirmedProgress ?? {
        ...entry.confirmedProgress,
        ...(entry.confirmedProgress.cardSent
          ? { cardPersisted: true, cardStatePatch: undefined }
          : {}),
      },
    );
  const dbCard = parsePendingCardState(binding.pending_card);
  const dbRef =
    binding.adapter_state?.active_card_ref &&
    typeof binding.adapter_state.active_card_ref === "object"
      ? (binding.adapter_state.active_card_ref as Record<string, unknown>)
      : undefined;
  const dbTransition = parsePendingCardTransition(
    binding.adapter_state?.pending_card_transition,
  );
  const dbWatermark =
    !binding.outbound_room_id || binding.outbound_room_id === ownIntent.roomId
      ? binding.outbound_room_seq
      : 0;
  let decisionClosed = false;
  if (fallback?.decisionId) {
    if (deps.teamHub.checkDecisionOpen) {
      const openState = await deps.teamHub.checkDecisionOpen(
        bindingId,
        fallback.decisionId,
      );
      if (
        !ledger.isEntryCurrent(bindingId, entry) ||
        runner.roomId !== preRoomId ||
        runner.outboundRoomEpoch !== preEpoch
      ) {
        return false;
      }
      if (openState === "error") {
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return false;
      }
      decisionClosed = openState === "closed";
    } else if (!dbCard || dbCard.decisionId !== fallback.decisionId) {
      decisionClosed = true;
    }
  }
  const clearDecision =
    decisionClosed && fallback?.decisionId
      ? classifyDbCardForOwnConflictSettlement({
          dbCard,
          dbRef,
          dbTransition,
          dbWatermark,
          ownRoomId: ownIntent.roomId,
          ownRoomSeq: ownIntent.roomSeq,
          targetDecisionId: fallback.decisionId,
          supersededDecisionId: fallback.supersededDecisionId,
        })
      : undefined;
  const closedDecisionId = clearDecision?.clearDecisionId;
  const clearActiveCardRef = Boolean(clearDecision?.clearActiveCardRef);
  const preserveDbCard = Boolean(clearDecision?.preserveDbCard);
  const settlementInput: RecordPendingOutboundIntentInput = {
    kind: fallback ? "post_2xx_checkpoint" : entry.kind,
    bindingId,
    intentId: ownIntentId,
    roomId: ownIntent.roomId,
    roomSeq: ownIntent.roomSeq,
    roomEpoch: ownIntent.roomEpoch ?? entry.roomEpoch,
    confirmedProgress: baseProgress,
    ...(fallback?.advanceWatermarkSeq !== undefined
      ? { advanceWatermarkSeq: fallback.advanceWatermarkSeq }
      : {}),
    ...(fallback?.clearOutboundProgress ? { clearOutboundProgress: true } : {}),
    ...(closedDecisionId ? { closedDecisionId } : {}),
    ...(fallback?.clearTransition ? { clearTransition: true } : {}),
    ...(fallback?.clearStaleQuestionDelivery
      ? { clearStaleQuestionDelivery: true }
      : {}),
    ...(clearActiveCardRef ? { clearActiveCardRef: true } : {}),
    ...(entry.failureReport ? { failureReport: entry.failureReport } : {}),
  };
  const report = buildOutboundIntentSettlementReport(settlementInput);
  const outcome = await reportStatusDetailedOrFallback(
    deps.teamHub,
    bindingId,
    report,
    AbortSignal.timeout(DEFAULT_SETTLE_ATTEMPT_TIMEOUT_MS),
  );
  if (!ledger.isEntryCurrent(bindingId, entry)) {
    return false;
  }
  if (outcome.ok) {
    ledger.clearEntryIfMatches(bindingId, entry);
    if (
      runner.roomId === ownIntent.roomId &&
      (entry.roomEpoch === undefined ||
        runner.outboundRoomEpoch === undefined ||
        runner.outboundRoomEpoch === entry.roomEpoch)
    ) {
      if (settlementInput.clearOutboundProgress) {
        const targetSeq =
          settlementInput.advanceWatermarkSeq ?? ownIntent.roomSeq;
        if (targetSeq > runner.outboundSeq) {
          runner.outboundSeq = targetSeq;
        }
        runner.outboundProgress = undefined;
        runner.armedCardProgressKey = undefined;
      } else if (runner.outboundSeq < ownIntent.roomSeq) {
        runner.outboundProgress = settlementInput.confirmedProgress;
      }
      if (
        settlementInput.clearTransition &&
        runner.pendingCardTransition &&
        runner.pendingCardTransition.roomId === ownIntent.roomId &&
        runner.pendingCardTransition.roomSeq <= ownIntent.roomSeq
      ) {
        runner.pendingCardTransition = undefined;
      }
      if (settlementInput.clearStaleQuestionDelivery) {
        runner.pendingQuestionDelivery = undefined;
      }
      if (decisionClosed && !preserveDbCard) {
        if (
          !runner.pendingCard ||
          runner.pendingCard.decisionId === fallback?.decisionId ||
          (closedDecisionId &&
            runner.pendingCard.decisionId === closedDecisionId)
        ) {
          runner.pendingCard = undefined;
          runner.initialActiveCardRef = undefined;
          runner.adapter?.syncAdapterCardState?.({ active_card_ref: null });
          runner.adapter?.syncPendingCard?.(undefined);
        }
      } else if (dbCard) {
        runner.pendingCard = dbCard;
        runner.initialActiveCardRef = dbRef;
        runner.adapter?.syncAdapterCardState?.(binding.adapter_state);
        runner.adapter?.syncPendingCard?.(dbCard);
      }
    }
    return true;
  }
  if (outcome.reason === "not_found") {
    ledger.clearEntryIfMatches(bindingId, entry);
    if (
      runner.roomId === preRoomId &&
      runner.outboundRoomEpoch === preEpoch &&
      runner.foreignIntentWatch?.roomId === entry.roomId &&
      runner.foreignIntentWatch.roomEpoch === entry.roomEpoch
    ) {
      runner.foreignIntentWatch = undefined;
    }
    deps.reconcileBestEffort?.();
    return false;
  }
  if (outcome.reason === "uncertain") {
    ledger.promoteOwnConflictToPendingWrite(settlementInput);
    deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
    return false;
  }
  deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
  return false;
}
