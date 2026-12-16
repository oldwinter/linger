import { sleep } from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  applyAuthoritativeBindingReadback,
  buildOutboundIntentSettlementReport,
  classifyDbCardForOwnConflictSettlement,
  CONFLICT_READBACK_KEY,
  extractActiveDbIntentFromBinding,
  LEDGER_RETRY_DELAY_MS,
  readAuthoritativeBindingForIntentReconcile,
  reportStatusDetailedOrFallback,
  syncAuthoritativeBindingCooldown,
  syncAuthoritativePostSettlementCardState,
  type ActiveDbIntentSnapshot,
  type AuthoritativeBindingReadResult,
  type AuthoritativeReadbackApplyResult,
  type ForeignOutboundIntentWatch,
  type IntentLedgerFlushDeps,
  type IntentLedgerFlushOptions,
  type IntentLedgerRunnerTarget,
  type OwnConflictCardClearDecision,
  type PendingOutboundIntentSettlement,
  type PendingOutboundIntentSettlementKind,
  type PendingOutboundIntentState,
  type RecordPendingOutboundIntentInput,
  type SettlePendingIntentsDeps,
} from "./outbound-intent-ledger-readback.js";
import {
  applyClearBindingOnDisk,
  applyClearExpectedEntryOnDisk,
  applyClearIntentOnDisk,
  applyConflictReadbackToDisk,
  applyForeignWatchToDisk,
  applyPendingWriteToDisk,
  FOREIGN_INTENT_WATCH_KEY,
  hydrateLedgerBindingsFromPersisted,
  inspectBindingDiskEntriesForExpected,
  mergeSnapshotEntriesWithDisk,
  settleOwnConflictedIntentFromReadback,
} from "./outbound-intent-ledger-settle.js";
import {
  loadOutboundIntentLedgerFile,
  mutateOutboundIntentLedgerFile,
  type PersistedOutboundIntentEntry,
  type PersistedOwnConflictFallback,
} from "./outbound-intent-ledger-store.js";
import {
  stripTransientOutboundProgressFields,
  type OutboundEventProgress,
} from "./outbound-progress.js";
import type { InternalIMChannelBinding } from "./teamhub-client.js";

export {
  applyAuthoritativeBindingReadback,
  buildOutboundIntentSettlementReport,
  classifyDbCardForOwnConflictSettlement,
  extractActiveDbIntentFromBinding,
  readAuthoritativeBindingForIntentReconcile,
  reportStatusDetailedOrFallback,
  syncAuthoritativeBindingCooldown,
  syncAuthoritativePostSettlementCardState,
  type ActiveDbIntentSnapshot,
  type AuthoritativeBindingReadResult,
  type AuthoritativeReadbackApplyResult,
  type ForeignOutboundIntentWatch,
  type IntentLedgerFlushDeps,
  type IntentLedgerFlushOptions,
  type IntentLedgerRunnerTarget,
  type OwnConflictCardClearDecision,
  type PendingOutboundIntentSettlement,
  type PendingOutboundIntentSettlementKind,
  type PendingOutboundIntentState,
  type RecordPendingOutboundIntentInput,
  type SettlePendingIntentsDeps,
};

const MAX_LEDGER_BINDINGS = 10_000;
const MAX_INTENTS_PER_BINDING = 8;
const DEFAULT_FLUSH_MAX_ATTEMPTS = 3;
const DEFAULT_FLUSH_RETRY_BASE_MS = 50;
const DEFAULT_FLUSH_MAX_TOTAL_MS = 2_500;
const DEFAULT_FLUSH_ATTEMPT_TIMEOUT_MS = 1_500;
const MAX_FOREIGN_INTENT_WATCH_POLL_MS = 2_000;

/**
 * Supervisor-level cross-runner ledger of pending `inFlightIntent` revocations
 * (confirmed 0 physical POSTs) and post-2xx clean checkpoints whose TeamHub
 * writes encountered transient errors (e.g. HTTP 503). Optionally persists
 * unsettled `pending_write` entries to a credential-free atomic handoff file
 * (`0600` + `fsync` + atomic rename) so cross-process cold restarts replay
 * original `expected_outbound_intent_id` CAS settlements before evaluating
 * ambiguity, and transitions HTTP 409 foreign-intent conflicts into read-only
 * polling watch until the foreign owner settles its intent.
 */
export class OutboundIntentRecoveryLedger {
  readonly #byBinding = new Map<
    string,
    Map<string, PendingOutboundIntentSettlement>
  >();
  readonly #inFlightFlushes = new Map<string, Promise<void>>();
  readonly #defaultRetryBaseMs: number;
  readonly #persistPath: string | undefined;
  readonly #logger: JsonLogger | undefined;
  #nextEntrySeq = 0;

  constructor(options?: {
    readonly retryBaseMs?: number;
    readonly persistPath?: string;
    readonly logger?: JsonLogger;
  }) {
    this.#defaultRetryBaseMs = Math.max(
      1,
      options?.retryBaseMs ?? DEFAULT_FLUSH_RETRY_BASE_MS,
    );
    this.#persistPath = options?.persistPath?.trim() || undefined;
    this.#logger = options?.logger;
    if (this.#persistPath) {
      this.#hydrateFromDisk();
    }
  }

  recordPending(input: RecordPendingOutboundIntentInput): void {
    this.#recordPendingInternal(input, false);
  }

  /**
   * Promotes an intent whose HTTP 409 authoritative read-back PROVED TeamHub
   * still holds this process's own `intentId` (e.g. concurrent decision close
   * rejecting card metadata) into a clean no-card `pending_write` entry so
   * transient 503 retries and cold restarts settle our own `intentId` safely.
   */
  promoteOwnConflictToPendingWrite(
    input: RecordPendingOutboundIntentInput,
    expectedEntry?: PendingOutboundIntentSettlement,
  ): void {
    this.#recordPendingInternal(input, true, expectedEntry);
  }

  #replaceBindingMemoryFromDisk(
    bindingId: string,
    diskForBinding: readonly PersistedOutboundIntentEntry[],
  ): void {
    this.#byBinding.delete(bindingId);
    if (diskForBinding.length > 0) {
      this.#hydratePersistedEntries(diskForBinding);
    }
  }

  #recordPendingInternal(
    input: RecordPendingOutboundIntentInput,
    allowReplaceOwnNeedsReadback: boolean,
    expectedEntry?: PendingOutboundIntentSettlement,
  ): void {
    const bindingId = input.bindingId.trim();
    const intentId = input.intentId.trim();
    if (!bindingId || !intentId) return;
    if (expectedEntry && !this.isEntryCurrent(bindingId, expectedEntry)) {
      return;
    }
    const existingBinding = this.#byBinding.get(bindingId);
    if (existingBinding?.has(FOREIGN_INTENT_WATCH_KEY)) {
      // Never revert a binding in read-only foreign-intent watch back to writes.
      return;
    }
    const existing = existingBinding?.get(intentId);
    if (existing?.state === "needs_readback" && !allowReplaceOwnNeedsReadback) {
      // Once 409 conflicted, NEVER revert this intentId back to pending_write
      // without authoritative read-back proving DB still holds our own intentId.
      return;
    }
    const entry: PendingOutboundIntentSettlement = {
      entrySeq: ++this.#nextEntrySeq,
      kind: input.kind,
      state: "pending_write",
      bindingId,
      intentId,
      roomId: input.roomId,
      roomSeq: input.roomSeq,
      roomEpoch: input.roomEpoch,
      confirmedProgress: stripTransientOutboundProgressFields(
        input.confirmedProgress,
      ),
      ...(input.adapterStatePatch
        ? { adapterStatePatch: input.adapterStatePatch }
        : {}),
      ...(input.advanceWatermarkSeq !== undefined
        ? { advanceWatermarkSeq: input.advanceWatermarkSeq }
        : {}),
      ...(input.clearOutboundProgress ? { clearOutboundProgress: true } : {}),
      ...(input.closedDecisionId
        ? { closedDecisionId: input.closedDecisionId }
        : {}),
      ...(input.clearTransition ? { clearTransition: true } : {}),
      ...(input.clearStaleQuestionDelivery
        ? { clearStaleQuestionDelivery: true }
        : {}),
      ...(input.clearActiveCardRef ? { clearActiveCardRef: true } : {}),
      ...(input.failureReport ? { failureReport: input.failureReport } : {}),
      updatedAt: Date.now(),
    };
    if (this.#persistPath) {
      const diskRes = applyPendingWriteToDisk(
        this.#persistPath,
        {
          bindingId,
          intentId,
          roomEpoch: input.roomEpoch,
          entry,
          allowReplaceOwnNeedsReadback,
          expectedEntry,
          maxIntentsPerBinding: MAX_INTENTS_PER_BINDING,
        },
        this.#logger,
      );
      if (diskRes.status === "lock_failed") {
        return;
      }
      if (diskRes.status === "conflict") {
        this.#replaceBindingMemoryFromDisk(bindingId, diskRes.diskForBinding);
        return;
      }
    }
    let perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) {
      perBinding = new Map();
      this.#byBinding.set(bindingId, perBinding);
      this.#trimBindingsLru();
    } else {
      // Refresh LRU order.
      this.#byBinding.delete(bindingId);
      this.#byBinding.set(bindingId, perBinding);
    }
    perBinding.delete(intentId);
    perBinding.set(intentId, entry);
    while (perBinding.size > MAX_INTENTS_PER_BINDING) {
      const oldest = perBinding.keys().next().value;
      if (oldest === undefined) break;
      perBinding.delete(oldest);
    }
  }

  markConflictNeedsReadback(params: {
    readonly bindingId: string;
    readonly intentId?: string | undefined;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
    readonly ownFallback?: PersistedOwnConflictFallback | undefined;
    readonly expectedEntry?: PendingOutboundIntentSettlement | undefined;
  }): PendingOutboundIntentSettlement | undefined {
    const bindingId = params.bindingId.trim();
    const intentId = params.intentId?.trim() || CONFLICT_READBACK_KEY;
    if (!bindingId) return undefined;
    if (
      params.expectedEntry &&
      !this.isEntryCurrent(bindingId, params.expectedEntry)
    ) {
      return undefined;
    }
    const existingBinding = this.#byBinding.get(bindingId);
    if (existingBinding?.has(FOREIGN_INTENT_WATCH_KEY)) {
      return undefined;
    }
    const existing = existingBinding?.get(intentId);
    if (
      existing &&
      existing.roomEpoch !== undefined &&
      params.roomEpoch !== undefined &&
      params.roomEpoch < existing.roomEpoch
    ) {
      return undefined;
    }
    const placeholderProgress: OutboundEventProgress =
      existing?.confirmedProgress ?? {
        roomId: params.roomId,
        roomSeq: params.roomSeq,
        sentChunks: 0,
        cardSent: false,
        cardPersisted: false,
        sentHtmlAttachments: 0,
        sentDocuments: 0,
      };
    const ownFallback = params.ownFallback ?? existing?.ownFallback;
    const nextEntry: PendingOutboundIntentSettlement = {
      entrySeq: ++this.#nextEntrySeq,
      kind: existing?.kind ?? "zero_post_revoke",
      state: "needs_readback",
      bindingId,
      intentId,
      roomId: params.roomId,
      roomSeq: params.roomSeq,
      roomEpoch: params.roomEpoch,
      confirmedProgress: placeholderProgress,
      ...(ownFallback ? { ownFallback } : {}),
      updatedAt: Date.now(),
    };
    if (this.#persistPath) {
      const diskRes = applyConflictReadbackToDisk(
        this.#persistPath,
        {
          bindingId,
          intentId,
          roomEpoch: params.roomEpoch,
          nextEntry,
          expectedEntry: params.expectedEntry,
        },
        this.#logger,
      );
      if (diskRes.status === "lock_failed") {
        return undefined;
      }
      if (diskRes.status === "conflict") {
        this.#replaceBindingMemoryFromDisk(bindingId, diskRes.diskForBinding);
        return undefined;
      }
    }
    let perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) {
      perBinding = new Map();
      this.#byBinding.set(bindingId, perBinding);
      this.#trimBindingsLru();
    }
    // Once this binding encounters a 409 intent CAS conflict, clear any older
    // `pending_write` entries on the same binding so no stale write can run
    // before authoritative read-back reconciles TeamHub state.
    for (const [key, item] of perBinding) {
      if (key !== intentId && item.state === "pending_write") {
        perBinding.delete(key);
      }
    }
    perBinding.set(intentId, nextEntry);
    return nextEntry;
  }

  /**
   * Transitions `bindingId` into read-only foreign-intent watch, replacing any
   * superseded local `pending_write` / `needs_readback` entries for this
   * binding and atomically persisting the read-only watch to disk under lock so
   * cold restarts and concurrent instances keep watching `foreignIntentId`
   * without ever clobbering a newer-epoch `foreign_watch` or unrelated bindings.
   */
  markForeignIntentWatch(params: {
    readonly bindingId: string;
    readonly foreignIntentId?: string | undefined;
    readonly conflictedIntentId?: string | undefined;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
    readonly expectedEntry?: PendingOutboundIntentSettlement | undefined;
  }): boolean {
    const bindingId = params.bindingId.trim();
    if (!bindingId) return false;
    if (
      params.expectedEntry &&
      !this.isEntryCurrent(bindingId, params.expectedEntry)
    ) {
      return false;
    }
    const existing = this.getForeignIntentWatch(bindingId);
    if (
      existing &&
      existing.roomEpoch !== undefined &&
      params.roomEpoch !== undefined &&
      params.roomEpoch < existing.roomEpoch
    ) {
      return false;
    }
    const foreignIntentId = params.foreignIntentId?.trim() || undefined;
    const watchPolls =
      existing &&
      existing.foreignIntentId === foreignIntentId &&
      existing.roomId === params.roomId &&
      existing.roomEpoch === params.roomEpoch
        ? (existing.watchPolls ?? 0) + 1
        : 0;
    const watchEntry: PendingOutboundIntentSettlement = {
      entrySeq: ++this.#nextEntrySeq,
      kind: "zero_post_revoke",
      state: "foreign_intent_watch",
      bindingId,
      intentId: params.conflictedIntentId?.trim() || FOREIGN_INTENT_WATCH_KEY,
      ...(foreignIntentId ? { foreignIntentId } : {}),
      roomId: params.roomId,
      roomSeq: params.roomSeq,
      roomEpoch: params.roomEpoch,
      confirmedProgress: {
        roomId: params.roomId,
        roomSeq: params.roomSeq,
        sentChunks: 0,
        cardSent: false,
        cardPersisted: false,
        sentHtmlAttachments: 0,
        sentDocuments: 0,
      },
      watchPolls,
      updatedAt: Date.now(),
    };
    if (this.#persistPath) {
      const diskRes = applyForeignWatchToDisk(
        this.#persistPath,
        {
          bindingId,
          roomEpoch: params.roomEpoch,
          watchEntry,
          expectedEntry: params.expectedEntry,
        },
        this.#logger,
      );
      if (diskRes.status === "lock_failed") {
        return false;
      }
      if (diskRes.status === "conflict") {
        this.#replaceBindingMemoryFromDisk(bindingId, diskRes.diskForBinding);
        return false;
      }
    }
    const perBinding = new Map<string, PendingOutboundIntentSettlement>();
    perBinding.set(FOREIGN_INTENT_WATCH_KEY, watchEntry);
    this.#byBinding.delete(bindingId);
    this.#byBinding.set(bindingId, perBinding);
    this.#trimBindingsLru();
    return true;
  }

  isWatchingForeignIntent(bindingId: string): boolean {
    return Boolean(
      this.#byBinding.get(bindingId)?.has(FOREIGN_INTENT_WATCH_KEY),
    );
  }

  /**
   * Returns true when `bindingId` is either actively watching a foreign
   * writer's intent or awaiting authoritative read-back after an HTTP 409.
   */
  isReadOnlyWatching(bindingId: string): boolean {
    const perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) return false;
    for (const entry of perBinding.values()) {
      if (
        entry.state === "foreign_intent_watch" ||
        entry.state === "needs_readback"
      ) {
        return true;
      }
    }
    return false;
  }

  getForeignIntentWatch(
    bindingId: string,
  ): PendingOutboundIntentSettlement | undefined {
    return this.#byBinding.get(bindingId)?.get(FOREIGN_INTENT_WATCH_KEY);
  }

  /**
   * Returns the active read-only `foreign_intent_watch` entry (if present), or
   * otherwise the pending `needs_readback` entry for `bindingId`.
   */
  getReadOnlyWatchOrPendingReadback(
    bindingId: string,
  ): PendingOutboundIntentSettlement | undefined {
    const perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) return undefined;
    const watch = perBinding.get(FOREIGN_INTENT_WATCH_KEY);
    if (watch) return watch;
    for (const entry of perBinding.values()) {
      if (entry.state === "needs_readback") return entry;
    }
    return undefined;
  }

  /**
   * Clears a read-only watch entry ONLY when it strictly belongs to an older
   * room/epoch than `(newRoomId, newRoomEpoch)`, preserving any watch already
   * scoped to the destination room/epoch.
   */
  clearReadOnlyWatchForOlderRoomEpoch(
    bindingId: string,
    newRoomId: string | undefined,
    newRoomEpoch: number | undefined,
  ): void {
    const watch = this.getForeignIntentWatch(bindingId);
    if (!watch) return;
    if (
      newRoomEpoch !== undefined &&
      watch.roomEpoch !== undefined &&
      watch.roomEpoch > newRoomEpoch
    ) {
      return;
    }
    const belongsToOlderEpoch =
      newRoomEpoch !== undefined &&
      watch.roomEpoch !== undefined &&
      watch.roomEpoch < newRoomEpoch;
    const belongsToOlderRoom = Boolean(
      newRoomId &&
      watch.roomId !== newRoomId &&
      (newRoomEpoch === undefined ||
        watch.roomEpoch === undefined ||
        newRoomEpoch >= watch.roomEpoch),
    );
    if (belongsToOlderRoom || belongsToOlderEpoch) {
      this.clearEntryIfMatches(bindingId, watch);
    }
  }

  /**
   * Reconciles a freshly fetched TeamHub binding snapshot against ledger state
   * BEFORE hydrating a newly started runner (including after cold restart or
   * old-epoch pre-flush 409). Isolates any foreign live `inFlightIntent` into
   * a persisted `foreign_watch` so startup hydration NEVER copies a foreign
   * intent into `runner.outboundProgress` where it could be marked ambiguous.
   */
  reconcileStartupBindingSnapshot(
    binding: InternalIMChannelBinding,
  ): PendingOutboundIntentSettlement | undefined {
    const bindingId = binding.id;
    const entries = this.getPendingForBinding(bindingId);
    if (entries.length === 0) {
      return undefined;
    }
    const { dbEpoch, activeIntent } = extractActiveDbIntentFromBinding(binding);
    const existingWatch = this.getForeignIntentWatch(bindingId);
    if (existingWatch) {
      if (activeIntent) {
        const needsRefresh =
          existingWatch.roomId !== activeIntent.roomId ||
          existingWatch.roomSeq !== activeIntent.roomSeq ||
          existingWatch.roomEpoch !== dbEpoch ||
          existingWatch.foreignIntentId !== activeIntent.intentId;
        if (needsRefresh) {
          this.markForeignIntentWatch({
            bindingId,
            foreignIntentId: activeIntent.intentId,
            conflictedIntentId:
              existingWatch.intentId !== FOREIGN_INTENT_WATCH_KEY
                ? existingWatch.intentId
                : undefined,
            roomId: activeIntent.roomId,
            roomSeq: activeIntent.roomSeq,
            roomEpoch: dbEpoch,
          });
        }
        return this.getForeignIntentWatch(bindingId);
      }
      return existingWatch;
    }

    const readbackEntry = entries.find((e) => e.state === "needs_readback");
    if (readbackEntry) {
      if (activeIntent) {
        const isOwnReadbackIntent = Boolean(
          readbackEntry.intentId !== CONFLICT_READBACK_KEY &&
          activeIntent.intentId === readbackEntry.intentId &&
          activeIntent.roomId === readbackEntry.roomId &&
          (readbackEntry.roomEpoch === undefined ||
            dbEpoch === undefined ||
            dbEpoch === readbackEntry.roomEpoch),
        );
        if (!isOwnReadbackIntent) {
          this.markForeignIntentWatch({
            bindingId,
            foreignIntentId: activeIntent.intentId,
            conflictedIntentId:
              readbackEntry.intentId !== CONFLICT_READBACK_KEY
                ? readbackEntry.intentId
                : undefined,
            roomId: activeIntent.roomId,
            roomSeq: activeIntent.roomSeq,
            roomEpoch: dbEpoch,
          });
          return this.getForeignIntentWatch(bindingId);
        }
      }
      return readbackEntry;
    }

    if (activeIntent) {
      const ownedMatch = entries.some(
        (e) =>
          e.state === "pending_write" &&
          e.roomId === activeIntent.roomId &&
          (e.roomEpoch === undefined ||
            dbEpoch === undefined ||
            e.roomEpoch === dbEpoch) &&
          e.intentId === activeIntent.intentId,
      );
      if (!ownedMatch) {
        const olderEpochOrRoomEntry = entries.find(
          (e) =>
            e.state === "pending_write" &&
            (e.roomId !== activeIntent.roomId ||
              (e.roomEpoch !== undefined &&
                dbEpoch !== undefined &&
                dbEpoch > e.roomEpoch)),
        );
        if (olderEpochOrRoomEntry) {
          this.markForeignIntentWatch({
            bindingId,
            foreignIntentId: activeIntent.intentId,
            conflictedIntentId: olderEpochOrRoomEntry.intentId,
            roomId: activeIntent.roomId,
            roomSeq: activeIntent.roomSeq,
            roomEpoch: dbEpoch,
          });
          return this.getForeignIntentWatch(bindingId);
        }
      }
    }
    return undefined;
  }

  nextForeignIntentWatchDelayMs(bindingId: string): number {
    const watch = this.getForeignIntentWatch(bindingId);
    const polls = Math.min(Math.max(0, watch?.watchPolls ?? 0), 5);
    return Math.min(
      Math.max(this.#defaultRetryBaseMs * 2 ** polls, 50),
      MAX_FOREIGN_INTENT_WATCH_POLL_MS,
    );
  }

  #entryKey(
    entry: Pick<PendingOutboundIntentSettlement, "state" | "intentId">,
  ): string {
    return entry.state === "foreign_intent_watch"
      ? FOREIGN_INTENT_WATCH_KEY
      : entry.intentId;
  }

  #matchesEntryIdentity(
    current: PendingOutboundIntentSettlement | undefined,
    expected: PendingOutboundIntentSettlement,
  ): boolean {
    if (!current) return false;
    if (current === expected) return true;
    return (
      (expected.entrySeq === undefined ||
        current.entrySeq === expected.entrySeq) &&
      current.bindingId === expected.bindingId &&
      current.state === expected.state &&
      current.intentId === expected.intentId &&
      current.foreignIntentId === expected.foreignIntentId &&
      current.roomId === expected.roomId &&
      current.roomEpoch === expected.roomEpoch
    );
  }

  /**
   * Verifies that `expected` is still the exact live entry for `bindingId`
   * (matching entry identity, state, intentId/foreignIntentId, roomId, and
   * roomEpoch) before any post-await mutation or deletion may proceed.
   */
  isEntryCurrent(
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ): boolean {
    const perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) return false;
    return this.#matchesEntryIdentity(
      perBinding.get(this.#entryKey(expected)),
      expected,
    );
  }

  /**
   * Verifies that `expected` is still the exact live entry for `bindingId`
   * in memory AND (when backed by a shared handoff file) on disk, hydrating
   * any concurrently written newer entry before aborting.
   */
  verifyEntryCurrentWithDisk(
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ): boolean {
    if (!this.isEntryCurrent(bindingId, expected)) {
      return false;
    }
    if (!this.#persistPath) {
      return true;
    }
    const onDisk = loadOutboundIntentLedgerFile(
      this.#persistPath,
      this.#logger,
    );
    const inspected = inspectBindingDiskEntriesForExpected(
      onDisk,
      bindingId,
      expected,
    );
    if (inspected.conflicting.length > 0) {
      this.#replaceBindingMemoryFromDisk(bindingId, inspected.forBinding);
      return false;
    }
    if (!inspected.matched) {
      const perBinding = this.#byBinding.get(bindingId);
      if (perBinding) {
        perBinding.delete(this.#entryKey(expected));
        if (perBinding.size === 0) {
          this.#byBinding.delete(bindingId);
        }
      }
      return false;
    }
    return true;
  }

  /**
   * Atomically clears ONLY the exact ledger entry `expected` after CAS-checking
   * both in-memory identity `(bindingId, entrySeq, state, intentId, roomId,
   * roomEpoch)` and the locked on-disk handoff file. Preserves unrelated
   * bindings and never wipes a newer `(R2, epoch2, tok2)` `foreign_watch`.
   */
  clearEntryIfMatches(
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ): boolean {
    const perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) return false;
    const key = this.#entryKey(expected);
    const current = perBinding.get(key);
    if (!this.#matchesEntryIdentity(current, expected)) {
      return false;
    }
    if (this.#persistPath) {
      const diskRes = applyClearExpectedEntryOnDisk(
        this.#persistPath,
        bindingId,
        expected,
        this.#logger,
      );
      if (diskRes.status === "lock_failed") {
        return false;
      }
      if (diskRes.status === "conflict") {
        this.#replaceBindingMemoryFromDisk(bindingId, diskRes.diskForBinding);
        return false;
      }
    }
    perBinding.delete(key);
    if (perBinding.size === 0) {
      this.#byBinding.delete(bindingId);
    }
    return true;
  }

  /**
   * Clears a single `intentId` entry only if its `(roomId, roomEpoch)` matches,
   * leaving any newer-room/epoch `foreign_watch` or other entries untouched.
   */
  clearIntentForRoomEpoch(
    bindingId: string,
    intentId: string,
    roomId: string,
    roomEpoch: number | undefined,
  ): boolean {
    const perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) return false;
    const current = perBinding.get(intentId);
    if (
      !current ||
      current.state === "foreign_intent_watch" ||
      current.roomId !== roomId ||
      (roomEpoch !== undefined &&
        current.roomEpoch !== undefined &&
        current.roomEpoch !== roomEpoch)
    ) {
      return false;
    }
    return this.clearEntryIfMatches(bindingId, current);
  }

  clearIntent(bindingId: string, intentId: string): void {
    const perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) return;
    if (intentId === FOREIGN_INTENT_WATCH_KEY) return;
    const deleted = perBinding.delete(intentId);
    if (perBinding.size === 0) {
      this.#byBinding.delete(bindingId);
    }
    if (deleted && this.#persistPath) {
      applyClearIntentOnDisk(
        this.#persistPath,
        bindingId,
        intentId,
        this.#logger,
      );
    }
  }

  clearBinding(bindingId: string): void {
    const deleted = this.#byBinding.delete(bindingId);
    if (deleted && this.#persistPath) {
      applyClearBindingOnDisk(this.#persistPath, bindingId, this.#logger);
    }
  }

  hasPendingForBinding(bindingId: string): boolean {
    const perBinding = this.#byBinding.get(bindingId);
    return Boolean(perBinding && perBinding.size > 0);
  }

  hasPendingWrite(): boolean {
    for (const perBinding of this.#byBinding.values()) {
      for (const entry of perBinding.values()) {
        if (entry.state === "pending_write") return true;
      }
    }
    return false;
  }

  getPendingForBinding(
    bindingId: string,
  ): readonly PendingOutboundIntentSettlement[] {
    const perBinding = this.#byBinding.get(bindingId);
    return perBinding ? [...perBinding.values()] : [];
  }

  /**
   * Atomically merges all unsettled in-memory entries (`pending_write`,
   * `foreign_watch`, and `needs_readback`) with the locked on-disk handoff
   * file so no instance can ever overwrite unrelated bindings or newer-epoch
   * entries written by another instance.
   */
  persistSnapshot(): void {
    if (!this.#persistPath) return;
    mutateOutboundIntentLedgerFile(
      this.#persistPath,
      (diskEntries) => {
        const merged = mergeSnapshotEntriesWithDisk(
          diskEntries,
          this.#byBinding,
          MAX_INTENTS_PER_BINDING,
        );
        if (merged.length === 0 && diskEntries.length === 0) {
          return { write: false, result: undefined };
        }
        return {
          write: true,
          nextEntries: merged,
          result: undefined,
        };
      },
      this.#logger,
    );
  }

  /**
   * Flushes pending `pending_write` settlements for `bindingId` under a
   * bounded retry budget using original `expected_outbound_intent_id` CAS.
   * Safe to invoke during runner pause/retirement and graceful `stop()`.
   */
  flushBinding(
    bindingId: string,
    deps: IntentLedgerFlushDeps,
    options?: IntentLedgerFlushOptions,
  ): Promise<void> {
    if (deps.isRevoked?.(bindingId)) {
      this.clearBinding(bindingId);
      return Promise.resolve();
    }
    const allEntries = this.getPendingForBinding(bindingId);
    if (
      allEntries.some(
        (entry) =>
          entry.state === "foreign_intent_watch" ||
          entry.state === "needs_readback",
      )
    ) {
      return Promise.resolve();
    }
    const entries = allEntries.filter(
      (entry) => entry.state === "pending_write",
    );
    if (entries.length === 0) {
      return Promise.resolve();
    }
    const prev = this.#inFlightFlushes.get(bindingId);
    const run = (prev ? prev.catch(() => undefined) : Promise.resolve())
      .then(() => this.#runFlushBinding(bindingId, deps, options))
      .finally(() => {
        if (this.#inFlightFlushes.get(bindingId) === run) {
          this.#inFlightFlushes.delete(bindingId);
        }
      });
    this.#inFlightFlushes.set(bindingId, run);
    return run;
  }

  async flushAll(
    deps: IntentLedgerFlushDeps,
    options?: IntentLedgerFlushOptions,
  ): Promise<void> {
    const bindingIds = [...this.#byBinding.keys()];
    if (bindingIds.length === 0) return;
    await Promise.allSettled(
      bindingIds.map((id) => this.flushBinding(id, deps, options)),
    );
  }

  /**
   * Flushes pending writes ONLY for bindings that do not currently have a live
   * runner owning their in-memory `outboundProgress` (used pre-snapshot during
   * reconcile and cold-start handoff replay so active runners settle through
   * `settlePendingForRunner`).
   */
  async flushUnownedBindings(
    activeBindingIds: ReadonlySet<string>,
    deps: IntentLedgerFlushDeps,
    options?: IntentLedgerFlushOptions,
  ): Promise<void> {
    const targets = [...this.#byBinding.keys()].filter(
      (id) => !activeBindingIds.has(id),
    );
    if (targets.length === 0) return;
    await Promise.allSettled(
      targets.map((id) => this.flushBinding(id, deps, options)),
    );
  }

  /**
   * Settles all cross-runner pending entries for `runner.bindingId` BEFORE
   * normal outbound delivery or `ambiguousDelivery` promotion may run.
   * Returns true only when all pending entries are durably confirmed or
   * authoritatively reconciled as safe to continue (and no foreign intent is
   * active in TeamHub).
   */
  async settlePendingForRunner(
    runner: IntentLedgerRunnerTarget,
    deps: SettlePendingIntentsDeps,
  ): Promise<boolean> {
    const bindingId = runner.bindingId;
    const inflight = this.#inFlightFlushes.get(bindingId);
    if (inflight) {
      await inflight.catch(() => undefined);
    }
    if (deps.isRevoked?.(bindingId)) {
      this.clearBinding(bindingId);
      runner.foreignIntentWatch = undefined;
      return false;
    }
    const entries = this.getPendingForBinding(bindingId);
    if (entries.length === 0) {
      return true;
    }

    for (const entry of entries) {
      if (!this.isEntryCurrent(bindingId, entry)) {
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
          this.markForeignIntentWatch({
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
          deps.scheduleRetry?.(this.nextForeignIntentWatchDelayMs(bindingId));
          return false;
        }
        this.clearEntryIfMatches(bindingId, entry);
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
          const cleared = this.clearEntryIfMatches(bindingId, entry);
          if (
            !cleared ||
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
          this.clearEntryIfMatches(bindingId, entry);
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
        // 409 conflict (or 400 invalid): stop ALL writes immediately and
        // transition to read-only authoritative read-back reconciliation ONLY
        // if this entry is still the current ledger entry.
        const promotedReadback = this.markConflictNeedsReadback({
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

      // `needs_readback` / `foreign_intent_watch`: verify authoritative TeamHub
      // state read-only; isolate foreign intents (`tok2 !== tok1`) into
      // persisted read-only watch and settle confirmed own `tok1` intents.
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
      // Strict post-await CAS: if reconcile or another instance replaced this
      // ledger entry (in memory OR on the shared disk handoff file, e.g.
      // switched to R2/epoch2/tok2 foreign_watch) or moved the runner while our
      // readback GET was in flight, abort with ZERO mutations to memory, disk
      // ledger, or runner state.
      if (
        !this.verifyEntryCurrentWithDisk(bindingId, readbackEntry) ||
        runner.roomId !== preReadRoomId ||
        runner.outboundRoomEpoch !== preReadEpoch
      ) {
        return false;
      }
      if (readRes.status === "missing") {
        const cleared = this.clearEntryIfMatches(bindingId, readbackEntry);
        if (
          cleared &&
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
      const ownedIntentIds = new Set<string>();
      for (const item of this.getPendingForBinding(bindingId)) {
        if (item.state === "pending_write") {
          ownedIntentIds.add(item.intentId);
        }
      }
      const applied = applyAuthoritativeBindingReadback(
        runner,
        readRes.binding,
        {
          conflictedIntentId,
          conflictedRoomId: readbackEntry.roomId,
          conflictedRoomEpoch: readbackEntry.roomEpoch,
          ownedIntentIds,
        },
      );
      if (applied.staleSnapshot) {
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return false;
      }
      if (applied.roomChanged) {
        if (applied.foreignIntentDetected) {
          const marked = this.markForeignIntentWatch({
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
          if (!marked) {
            return false;
          }
          const pollDelayMs = this.nextForeignIntentWatchDelayMs(bindingId);
          deps.logger.log("warn", "channels.outbound_foreign_intent_watch", {
            binding_id: bindingId,
            ...(conflictedIntentId
              ? { conflicted_intent_id: conflictedIntentId }
              : {}),
            ...(applied.foreignIntent?.intentId
              ? { foreign_intent_id: applied.foreignIntent.intentId }
              : {}),
            room_seq: applied.foreignIntent?.roomSeq ?? readbackEntry.roomSeq,
            next_poll_ms: pollDelayMs,
          });
          deps.reconcileBestEffort?.();
          deps.scheduleRetry?.(pollDelayMs);
          return false;
        }
        this.clearEntryIfMatches(bindingId, readbackEntry);
        deps.reconcileBestEffort?.();
        return false;
      }
      if (applied.ownConflictedIntentDetected && applied.ownIntent) {
        const settledOwn = await settleOwnConflictedIntentFromReadback(
          this,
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
        const marked = this.markForeignIntentWatch({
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
        if (!marked) {
          return false;
        }
        const pollDelayMs = this.nextForeignIntentWatchDelayMs(bindingId);
        deps.logger.log("warn", "channels.outbound_foreign_intent_watch", {
          binding_id: bindingId,
          ...(conflictedIntentId
            ? { conflicted_intent_id: conflictedIntentId }
            : {}),
          ...(applied.foreignIntent?.intentId
            ? { foreign_intent_id: applied.foreignIntent.intentId }
            : {}),
          room_seq: applied.foreignIntent?.roomSeq ?? readbackEntry.roomSeq,
          next_poll_ms: pollDelayMs,
        });
        deps.scheduleRetry?.(pollDelayMs);
        return false;
      }
      if (!this.clearEntryIfMatches(bindingId, readbackEntry)) {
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

    return !this.hasPendingForBinding(bindingId);
  }

  #hydrateFromDisk(): void {
    if (!this.#persistPath) return;
    const loaded = loadOutboundIntentLedgerFile(
      this.#persistPath,
      this.#logger,
    );
    this.#hydratePersistedEntries(loaded);
  }

  #hydratePersistedEntries(
    loaded: readonly PersistedOutboundIntentEntry[],
  ): void {
    hydrateLedgerBindingsFromPersisted(this.#byBinding, loaded, {
      maxIntentsPerBinding: MAX_INTENTS_PER_BINDING,
      nextEntrySeq: () => ++this.#nextEntrySeq,
      trimBindingsLru: () => {
        this.#trimBindingsLru();
      },
    });
  }

  async #runFlushBinding(
    bindingId: string,
    deps: IntentLedgerFlushDeps,
    options?: IntentLedgerFlushOptions,
  ): Promise<void> {
    const maxAttempts = Math.max(
      1,
      options?.maxAttempts ?? DEFAULT_FLUSH_MAX_ATTEMPTS,
    );
    const retryBaseMs = Math.max(
      1,
      options?.retryBaseMs ?? this.#defaultRetryBaseMs,
    );
    const maxTotalMs = Math.max(
      100,
      options?.maxTotalMs ?? DEFAULT_FLUSH_MAX_TOTAL_MS,
    );
    const perAttemptTimeoutMs = Math.max(
      100,
      options?.perAttemptTimeoutMs ?? DEFAULT_FLUSH_ATTEMPT_TIMEOUT_MS,
    );
    const deadlineMs = Date.now() + maxTotalMs;

    for (const entry of this.getPendingForBinding(bindingId)) {
      if (deps.isRevoked?.(bindingId)) {
        this.clearBinding(bindingId);
        return;
      }
      if (
        entry.state !== "pending_write" ||
        !this.isEntryCurrent(bindingId, entry)
      ) {
        continue;
      }
      const report = buildOutboundIntentSettlementReport(entry);
      let settled = false;
      let attemptsUsed = 0;
      for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        if (deps.isRevoked?.(bindingId)) {
          this.clearBinding(bindingId);
          return;
        }
        if (!this.verifyEntryCurrentWithDisk(bindingId, entry)) {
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
        if (!this.verifyEntryCurrentWithDisk(bindingId, entry)) {
          settled = true;
          break;
        }
        if (outcome.ok) {
          this.clearEntryIfMatches(bindingId, entry);
          settled = true;
          break;
        }
        if (outcome.reason === "conflict") {
          this.markConflictNeedsReadback({
            bindingId,
            intentId: entry.intentId,
            roomId: entry.roomId,
            roomSeq: entry.roomSeq,
            roomEpoch: entry.roomEpoch,
            expectedEntry: entry,
          });
          deps.logger.log(
            "warn",
            "channels.outbound_intent_flush_cas_conflict",
            {
              binding_id: bindingId,
              intent_id: entry.intentId,
              kind: entry.kind,
              room_seq: entry.roomSeq,
            },
          );
          settled = true;
          break;
        }
        if (outcome.reason === "not_found" || outcome.reason === "invalid") {
          this.clearEntryIfMatches(bindingId, entry);
          settled = true;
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
      if (!settled && this.isEntryCurrent(bindingId, entry)) {
        this.persistSnapshot();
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

  #trimBindingsLru(): void {
    while (this.#byBinding.size > MAX_LEDGER_BINDINGS) {
      const oldest = this.#byBinding.keys().next().value;
      if (oldest === undefined) break;
      this.#byBinding.delete(oldest);
    }
  }
}
