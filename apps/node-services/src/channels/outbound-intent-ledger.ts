import { sleep } from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  buildOutboundIntentSettlementReport,
  classifyDbCardForOwnConflictSettlement,
  CONFLICT_READBACK_KEY,
  extractActiveDbIntentFromBinding,
  readAuthoritativeBindingForIntentReconcile,
  reportStatusDetailedOrFallback,
  syncAuthoritativeBindingCooldown,
  syncAuthoritativePostSettlementCardState,
  applyAuthoritativeBindingReadback,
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
import { settlePendingEntriesForRunner } from "./outbound-intent-ledger-runner-settle.js";
import {
  applyClearBindingOnDisk,
  applyClearExpectedEntryOnDisk,
  applyClearIntentOnDisk,
  applyConflictReadbackToDisk,
  applyForeignWatchToDisk,
  applyOwnerArmedToDisk,
  applyPendingWriteToDisk,
  FOREIGN_INTENT_WATCH_KEY,
  hydrateLedgerBindingsFromPersisted,
  inspectBindingDiskEntriesForExpected,
  isDiskEpochStrictlyNewer,
  maxPersistedEntryEpoch,
  ownedIntentIdOfPersistedEntry,
  serializeSettlementToPersistedEntry,
} from "./outbound-intent-ledger-settle.js";
import {
  buildOwnerIntentEntryFilename,
  deleteOutboundIntentLedgerEntryByFilename,
  loadOutboundIntentLedgerEntries,
  loadOutboundIntentLedgerFile,
  readOutboundIntentLedgerEntryByFilename,
  writeOutboundIntentLedgerEntry,
  type PersistedOutboundIntentEntry,
  type PersistedOwnerArmedIntentEntry,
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
 * Supervisor-level cross-runner ledger of owner intent proofs (`owner_armed`),
 * pending `inFlightIntent` revocations (confirmed 0 physical POSTs), post-2xx
 * clean checkpoints, and read-only `foreign_watch` observations. Persists every
 * record in its own isolated credential-free `0600` atomic file under
 * `<persistPath>.d/` so concurrent instances and owner/observer roles never
 * share or lock a single ledger file and never clobber unrelated entries.
 */
export class OutboundIntentRecoveryLedger {
  readonly #byBinding = new Map<
    string,
    Map<string, PendingOutboundIntentSettlement>
  >();
  readonly #ownerArmedByBinding = new Map<
    string,
    Map<string, PersistedOwnerArmedIntentEntry>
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

  /**
   * Durably records local ownership proof (`owner_armed`) BEFORE arming or
   * dispatching a new `inFlightIntent` so cold-start crash recovery can prove
   * which intents belong to this host and strictly isolate any unowned active
   * intent into read-only `foreign_watch`.
   */
  recordOwnerArmed(input: {
    readonly bindingId: string;
    readonly intentId: string;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
  }): boolean {
    const bindingId = input.bindingId.trim();
    const intentId = input.intentId.trim();
    const roomId = input.roomId.trim();
    if (!bindingId || !intentId || !roomId || input.roomSeq < 1) {
      return false;
    }
    const armedEntry: PersistedOwnerArmedIntentEntry = {
      kind: "owner_armed",
      bindingId,
      roomId,
      roomSeq: input.roomSeq,
      ...(input.roomEpoch !== undefined ? { roomEpoch: input.roomEpoch } : {}),
      intentId,
      updatedAt: Date.now(),
    };
    let perArmed = this.#ownerArmedByBinding.get(bindingId);
    if (!perArmed) {
      perArmed = new Map();
      this.#ownerArmedByBinding.set(bindingId, perArmed);
      this.#trimOwnerArmedBindingsLru();
    }
    perArmed.set(intentId, armedEntry);
    while (perArmed.size > MAX_INTENTS_PER_BINDING) {
      const oldest = perArmed.keys().next().value;
      if (oldest === undefined) break;
      perArmed.delete(oldest);
    }
    if (this.#persistPath) {
      const res = applyOwnerArmedToDisk(
        this.#persistPath,
        armedEntry,
        this.#logger,
      );
      return res.status === "written";
    }
    return true;
  }

  /**
   * Clears an `owner_armed` proof file ONLY if disk deletion succeeds or the
   * file is already absent; retains in-memory proof on real disk failure.
   */
  clearOwnerArmed(
    bindingId: string,
    intentId: string,
    roomId: string,
    roomEpoch: number | undefined,
  ): boolean {
    const cleanBindingId = bindingId.trim();
    const cleanIntentId = intentId.trim();
    if (!cleanBindingId || !cleanIntentId) return false;
    const perArmed = this.#ownerArmedByBinding.get(cleanBindingId);
    const existing = perArmed?.get(cleanIntentId);
    const effectiveRoomId = existing?.roomId ?? roomId.trim();
    const effectiveEpoch =
      existing !== undefined ? existing.roomEpoch : roomEpoch;
    if (this.#persistPath && effectiveRoomId) {
      const filename = buildOwnerIntentEntryFilename(
        cleanBindingId,
        effectiveRoomId,
        effectiveEpoch,
        cleanIntentId,
      );
      const delRes = deleteOutboundIntentLedgerEntryByFilename(
        this.#persistPath,
        filename,
        this.#logger,
      );
      if (delRes.status === "failed") {
        return false;
      }
    }
    if (perArmed) {
      perArmed.delete(cleanIntentId);
      if (perArmed.size === 0) {
        this.#ownerArmedByBinding.delete(cleanBindingId);
      }
    }
    return true;
  }

  /**
   * Returns true ONLY when this host holds a verifiable owner record
   * (`owner_armed`, `pending_write`, or own `needs_readback`) matching
   * `(bindingId, intentId, roomId, roomEpoch)` in memory or on disk.
   */
  hasOwnedIntentProof(
    bindingId: string,
    intentId: string | undefined,
    roomId: string,
    roomEpoch: number | undefined,
  ): boolean {
    const cleanBindingId = bindingId.trim();
    const cleanIntentId = intentId?.trim();
    const cleanRoomId = roomId.trim();
    if (!cleanBindingId || !cleanIntentId || !cleanRoomId) {
      return false;
    }
    const armed = this.#ownerArmedByBinding
      .get(cleanBindingId)
      ?.get(cleanIntentId);
    if (
      armed &&
      armed.roomId === cleanRoomId &&
      (roomEpoch === undefined ||
        armed.roomEpoch === undefined ||
        armed.roomEpoch === roomEpoch)
    ) {
      return true;
    }
    const settlement = this.#byBinding.get(cleanBindingId)?.get(cleanIntentId);
    if (
      settlement &&
      (settlement.state === "pending_write" ||
        (settlement.state === "needs_readback" &&
          settlement.intentId !== CONFLICT_READBACK_KEY)) &&
      settlement.roomId === cleanRoomId &&
      (roomEpoch === undefined ||
        settlement.roomEpoch === undefined ||
        settlement.roomEpoch === roomEpoch)
    ) {
      return true;
    }
    if (this.#persistPath) {
      const exactFilename = buildOwnerIntentEntryFilename(
        cleanBindingId,
        cleanRoomId,
        roomEpoch,
        cleanIntentId,
      );
      const onDisk = readOutboundIntentLedgerEntryByFilename(
        this.#persistPath,
        exactFilename,
        this.#logger,
      );
      if (
        onDisk &&
        onDisk.bindingId === cleanBindingId &&
        onDisk.roomId === cleanRoomId &&
        ownedIntentIdOfPersistedEntry(onDisk) === cleanIntentId
      ) {
        return true;
      }
    }
    return false;
  }

  recordPending(input: RecordPendingOutboundIntentInput): boolean {
    return this.#recordPendingInternal(input, false);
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
  ): boolean {
    return this.#recordPendingInternal(input, true, expectedEntry);
  }

  #replaceBindingMemoryFromDisk(
    bindingId: string,
    diskForBinding: readonly PersistedOutboundIntentEntry[],
  ): void {
    this.#byBinding.delete(bindingId);
    this.#ownerArmedByBinding.delete(bindingId);
    if (diskForBinding.length > 0) {
      this.#hydratePersistedEntries(diskForBinding);
    }
  }

  #removeOwnerArmedFromMemory(bindingId: string, intentId: string): void {
    const perArmed = this.#ownerArmedByBinding.get(bindingId);
    if (!perArmed) return;
    perArmed.delete(intentId);
    if (perArmed.size === 0) {
      this.#ownerArmedByBinding.delete(bindingId);
    }
  }

  #recordPendingInternal(
    input: RecordPendingOutboundIntentInput,
    allowReplaceOwnNeedsReadback: boolean,
    expectedEntry?: PendingOutboundIntentSettlement,
  ): boolean {
    const bindingId = input.bindingId.trim();
    const intentId = input.intentId.trim();
    if (!bindingId || !intentId) return false;
    if (expectedEntry && !this.isEntryCurrent(bindingId, expectedEntry)) {
      return false;
    }
    const existingBinding = this.#byBinding.get(bindingId);
    const existingWatch = existingBinding?.get(FOREIGN_INTENT_WATCH_KEY);
    if (existingWatch) {
      const watchIsNewerEpoch = isDiskEpochStrictlyNewer(
        existingWatch.roomEpoch,
        input.roomEpoch,
      );
      const watchIsOwnIntent = existingWatch.foreignIntentId === intentId;
      if (watchIsNewerEpoch || !watchIsOwnIntent) {
        // Never revert a binding watching a foreign intent or newer epoch back to writes.
        return false;
      }
      existingBinding?.delete(FOREIGN_INTENT_WATCH_KEY);
    }
    const existing = existingBinding?.get(intentId);
    if (existing?.state === "needs_readback" && !allowReplaceOwnNeedsReadback) {
      // Once 409 conflicted, NEVER revert this intentId back to pending_write
      // without authoritative read-back proving DB still holds our own intentId.
      return false;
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
    let persistedOk = true;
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
        },
        this.#logger,
      );
      if (diskRes.status === "conflict") {
        this.#replaceBindingMemoryFromDisk(bindingId, diskRes.diskForBinding);
        return false;
      }
      if (diskRes.status === "failed") {
        // Retain in-memory retry entry even when disk write fails transiently.
        persistedOk = false;
      }
    }
    this.#removeOwnerArmedFromMemory(bindingId, intentId);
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
    return persistedOk;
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
          roomEpoch: params.roomEpoch,
          nextEntry,
          expectedEntry: params.expectedEntry,
        },
        this.#logger,
      );
      if (diskRes.status === "conflict") {
        this.#replaceBindingMemoryFromDisk(bindingId, diskRes.diskForBinding);
        return undefined;
      }
      // On diskRes.status === "failed", still transition memory fail-closed to
      // needs_readback so this process halts writes immediately.
    }
    if (intentId !== CONFLICT_READBACK_KEY) {
      this.#removeOwnerArmedFromMemory(bindingId, intentId);
    }
    let perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) {
      perBinding = new Map();
      this.#byBinding.set(bindingId, perBinding);
      this.#trimBindingsLru();
    }
    for (const [key, item] of perBinding) {
      if (key !== intentId && item.state === "pending_write") {
        perBinding.delete(key);
      }
    }
    perBinding.set(intentId, nextEntry);
    return nextEntry;
  }

  /**
   * Transitions `bindingId` into read-only foreign-intent watch, persisting an
   * isolated `watch__...` file without ever touching any owner `owner__...`
   * file owned by another writer or any unrelated binding.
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
    let persistedOk = true;
    if (this.#persistPath) {
      const diskRes = applyForeignWatchToDisk(
        this.#persistPath,
        {
          bindingId,
          roomEpoch: params.roomEpoch,
          watchEntry,
          expectedEntry: params.expectedEntry,
          previousWatch: existing,
        },
        this.#logger,
      );
      if (diskRes.status === "conflict") {
        this.#replaceBindingMemoryFromDisk(bindingId, diskRes.diskForBinding);
        return false;
      }
      if (diskRes.status === "failed") {
        // Enter read-only watch in memory fail-closed even if disk write failed.
        persistedOk = false;
      }
    }
    const perBinding = new Map<string, PendingOutboundIntentSettlement>();
    perBinding.set(FOREIGN_INTENT_WATCH_KEY, watchEntry);
    this.#byBinding.delete(bindingId);
    this.#byBinding.set(bindingId, perBinding);
    const cleanConflictedId = params.conflictedIntentId?.trim();
    if (cleanConflictedId && cleanConflictedId !== foreignIntentId) {
      this.#removeOwnerArmedFromMemory(bindingId, cleanConflictedId);
    }
    this.#trimBindingsLru();
    return persistedOk;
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

  #pruneSupersededOwnerArmedForBinding(
    bindingId: string,
    dbRoomId: string | undefined,
    dbEpoch: number | undefined,
    dbWatermark: number,
    activeIntentId: string | undefined,
  ): void {
    const perArmed = this.#ownerArmedByBinding.get(bindingId);
    if (!perArmed || perArmed.size === 0) return;
    for (const armed of [...perArmed.values()]) {
      if (activeIntentId && armed.intentId === activeIntentId) {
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
        this.clearOwnerArmed(
          bindingId,
          armed.intentId,
          armed.roomId,
          armed.roomEpoch,
        );
      }
    }
  }

  /**
   * Reconciles a freshly fetched TeamHub binding snapshot against local owner
   * proofs BEFORE hydrating a newly started runner.
   *
   * Ownership invariant (R14-P1-4):
   * - If DB holds an active `inFlightIntent` and this host has a verifiable
   *   owner record (`owner_armed` / `pending_write` / own `needs_readback`)
   *   matching `(intentId, roomId, roomEpoch)`, treat it as our own crash
   *   orphan or pending settlement.
   * - Otherwise (including when the local ledger is completely empty!), enter
   *   strictly read-only `foreign_watch` and NEVER promote an unproven active
   *   `inFlightIntent` to `ambiguousDelivery`.
   */
  reconcileStartupBindingSnapshot(
    binding: InternalIMChannelBinding,
  ): PendingOutboundIntentSettlement | undefined {
    const bindingId = binding.id;
    const { dbRoomId, dbEpoch, dbWatermark, activeIntent } =
      extractActiveDbIntentFromBinding(binding);
    this.#pruneSupersededOwnerArmedForBinding(
      bindingId,
      dbRoomId,
      dbEpoch,
      dbWatermark,
      activeIntent?.intentId,
    );

    const entries = this.getPendingForBinding(bindingId);
    const existingWatch = this.getForeignIntentWatch(bindingId);

    if (activeIntent) {
      const ownedProof = activeIntent.intentId
        ? this.hasOwnedIntentProof(
            bindingId,
            activeIntent.intentId,
            activeIntent.roomId,
            dbEpoch,
          )
        : false;
      if (ownedProof) {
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

      // Active intent in DB without local ownership proof (even on an empty
      // ledger!): strictly isolate into read-only foreign_watch!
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
        this.markForeignIntentWatch({
          bindingId,
          foreignIntentId: activeIntent.intentId,
          ...(olderConflictedId
            ? { conflictedIntentId: olderConflictedId }
            : {}),
          roomId: activeIntent.roomId,
          roomSeq: activeIntent.roomSeq,
          roomEpoch: dbEpoch,
        });
      }
      return this.getForeignIntentWatch(bindingId);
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
   * in memory AND in `<persistPath>.d/`, hydrating any strictly newer room
   * epoch written concurrently before aborting. Same-epoch owner and watcher
   * files are isolated and NEVER conflict with each other.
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
    const onDisk = loadOutboundIntentLedgerEntries(this.#persistPath, {
      bindingIdFilter: bindingId,
      includeLegacy: true,
      logger: this.#logger,
    });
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
   * Atomically clears ONLY the exact ledger entry `expected` by unlinking its
   * own isolated per-entry file. Returns `false` and retains memory state on
   * real filesystem failures (`failed`) so callers keep retrying cleanup.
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
      if (diskRes.status === "failed") {
        // Explicit R14-P2-1 invariant: never drop memory state when disk unlink fails!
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
    if (expected.state !== "foreign_intent_watch") {
      this.#removeOwnerArmedFromMemory(bindingId, expected.intentId);
    }
    return true;
  }

  /**
   * Clears a single `intentId` entry (settlement or `owner_armed` proof) ONLY
   * if its `(roomId, roomEpoch)` matches, leaving any watcher files or newer
   * room/epoch entries completely untouched. Returns `false` if disk deletion
   * fails OR if a conflicting newer epoch/watch exists for `bindingId`.
   */
  clearIntentForRoomEpoch(
    bindingId: string,
    intentId: string,
    roomId: string,
    roomEpoch: number | undefined,
  ): boolean {
    let ok = true;
    let matchedAny = false;
    const perBinding = this.#byBinding.get(bindingId);
    const current = perBinding?.get(intentId);
    if (
      current &&
      current.state !== "foreign_intent_watch" &&
      current.roomId === roomId &&
      (roomEpoch === undefined ||
        current.roomEpoch === undefined ||
        current.roomEpoch === roomEpoch)
    ) {
      matchedAny = true;
      ok = this.clearEntryIfMatches(bindingId, current) && ok;
    }
    const armed = this.#ownerArmedByBinding.get(bindingId)?.get(intentId);
    if (
      armed &&
      armed.roomId === roomId &&
      (roomEpoch === undefined ||
        armed.roomEpoch === undefined ||
        armed.roomEpoch === roomEpoch)
    ) {
      matchedAny = true;
      ok =
        this.clearOwnerArmed(
          bindingId,
          intentId,
          armed.roomId,
          armed.roomEpoch,
        ) && ok;
    }
    if (matchedAny) {
      return ok;
    }
    const existingWatch = perBinding?.get(FOREIGN_INTENT_WATCH_KEY);
    if (
      existingWatch &&
      (isDiskEpochStrictlyNewer(existingWatch.roomEpoch, roomEpoch) ||
        existingWatch.roomId !== roomId)
    ) {
      return false;
    }
    if (this.#persistPath && roomId.trim() && intentId.trim()) {
      const diskForBinding = loadOutboundIntentLedgerEntries(
        this.#persistPath,
        {
          bindingIdFilter: bindingId,
          includeLegacy: false,
          logger: this.#logger,
        },
      );
      if (
        isDiskEpochStrictlyNewer(
          maxPersistedEntryEpoch(diskForBinding),
          roomEpoch,
        )
      ) {
        this.#replaceBindingMemoryFromDisk(bindingId, diskForBinding);
        return false;
      }
      const filename = buildOwnerIntentEntryFilename(
        bindingId,
        roomId,
        roomEpoch,
        intentId,
      );
      const delRes = deleteOutboundIntentLedgerEntryByFilename(
        this.#persistPath,
        filename,
        this.#logger,
      );
      return delRes.status !== "failed";
    }
    return true;
  }

  clearIntent(bindingId: string, intentId: string): boolean {
    if (intentId === FOREIGN_INTENT_WATCH_KEY) return false;
    const perBinding = this.#byBinding.get(bindingId);
    const hasSettlement = Boolean(perBinding?.has(intentId));
    const hasArmed = Boolean(
      this.#ownerArmedByBinding.get(bindingId)?.has(intentId),
    );
    if (this.#persistPath) {
      const diskRes = applyClearIntentOnDisk(
        this.#persistPath,
        bindingId,
        intentId,
        this.#logger,
      );
      if (!diskRes.ok) {
        return false;
      }
    }
    if (!hasSettlement && !hasArmed) return true;
    if (perBinding && hasSettlement) {
      perBinding.delete(intentId);
      if (perBinding.size === 0) {
        this.#byBinding.delete(bindingId);
      }
    }
    if (hasArmed) {
      this.#removeOwnerArmedFromMemory(bindingId, intentId);
    }
    return true;
  }

  clearBinding(bindingId: string): boolean {
    const hasMemory =
      this.#byBinding.has(bindingId) ||
      this.#ownerArmedByBinding.has(bindingId);
    if (this.#persistPath) {
      const diskRes = applyClearBindingOnDisk(
        this.#persistPath,
        bindingId,
        this.#logger,
      );
      if (!diskRes.ok) {
        return false;
      }
    }
    if (!hasMemory) return true;
    this.#byBinding.delete(bindingId);
    this.#ownerArmedByBinding.delete(bindingId);
    return true;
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
   * Persists all unsettled in-memory entries to their individual isolated
   * per-entry files inside `<persistPath>.d/`, skipping any entry superseded
   * by a strictly newer room epoch on disk and never touching unrelated files.
   */
  persistSnapshot(): boolean {
    if (!this.#persistPath) return true;
    let allOk = true;
    const bindingIds = new Set<string>([
      ...this.#byBinding.keys(),
      ...this.#ownerArmedByBinding.keys(),
    ]);
    for (const bindingId of bindingIds) {
      const diskForBinding = loadOutboundIntentLedgerEntries(
        this.#persistPath,
        {
          bindingIdFilter: bindingId,
          includeLegacy: false,
          logger: this.#logger,
        },
      );
      const maxDiskEpoch = maxPersistedEntryEpoch(diskForBinding);
      const perArmed = this.#ownerArmedByBinding.get(bindingId);
      if (perArmed) {
        for (const armed of perArmed.values()) {
          if (isDiskEpochStrictlyNewer(maxDiskEpoch, armed.roomEpoch)) {
            continue;
          }
          const res = writeOutboundIntentLedgerEntry(
            this.#persistPath,
            armed,
            this.#logger,
          );
          if (res.status === "failed") {
            allOk = false;
          }
        }
      }
      const perBinding = this.#byBinding.get(bindingId);
      if (perBinding) {
        for (const entry of perBinding.values()) {
          if (isDiskEpochStrictlyNewer(maxDiskEpoch, entry.roomEpoch)) {
            continue;
          }
          const persisted = serializeSettlementToPersistedEntry(entry);
          const res = writeOutboundIntentLedgerEntry(
            this.#persistPath,
            persisted,
            this.#logger,
          );
          if (res.status === "failed") {
            allOk = false;
          }
        }
      }
    }
    return allOk;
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
   */
  settlePendingForRunner(
    runner: IntentLedgerRunnerTarget,
    deps: SettlePendingIntentsDeps,
  ): Promise<boolean> {
    return settlePendingEntriesForRunner(
      {
        waitInFlightFlush: async (bindingId) => {
          const inflight = this.#inFlightFlushes.get(bindingId);
          if (inflight) {
            await inflight.catch(() => undefined);
          }
        },
        clearBinding: (bindingId) => this.clearBinding(bindingId),
        getPendingForBinding: (bindingId) =>
          this.getPendingForBinding(bindingId),
        hasPendingForBinding: (bindingId) =>
          this.hasPendingForBinding(bindingId),
        isEntryCurrent: (bindingId, expected) =>
          this.isEntryCurrent(bindingId, expected),
        verifyEntryCurrentWithDisk: (bindingId, expected) =>
          this.verifyEntryCurrentWithDisk(bindingId, expected),
        clearEntryIfMatches: (bindingId, expected) =>
          this.clearEntryIfMatches(bindingId, expected),
        markConflictNeedsReadback: (params) =>
          this.markConflictNeedsReadback(params),
        markForeignIntentWatch: (params) => this.markForeignIntentWatch(params),
        nextForeignIntentWatchDelayMs: (bindingId) =>
          this.nextForeignIntentWatchDelayMs(bindingId),
        collectOwnedIntentIds: (bindingId) => {
          const ownedIntentIds = new Set<string>();
          for (const item of this.getPendingForBinding(bindingId)) {
            if (item.state === "pending_write") {
              ownedIntentIds.add(item.intentId);
            }
          }
          const armedForBinding = this.#ownerArmedByBinding.get(bindingId);
          if (armedForBinding) {
            for (const armedId of armedForBinding.keys()) {
              ownedIntentIds.add(armedId);
            }
          }
          return ownedIntentIds;
        },
        promoteOwnConflictToPendingWrite: (input, expectedEntry) =>
          this.promoteOwnConflictToPendingWrite(input, expectedEntry),
      },
      runner,
      deps,
    );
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
      ownerArmedByBinding: this.#ownerArmedByBinding,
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
          if (this.clearEntryIfMatches(bindingId, entry)) {
            settled = true;
          }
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
          if (this.clearEntryIfMatches(bindingId, entry)) {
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

  #trimOwnerArmedBindingsLru(): void {
    while (this.#ownerArmedByBinding.size > MAX_LEDGER_BINDINGS) {
      const oldest = this.#ownerArmedByBinding.keys().next().value;
      if (oldest === undefined) break;
      this.#ownerArmedByBinding.delete(oldest);
    }
  }
}
