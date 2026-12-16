import { randomUUID } from "node:crypto";
import os from "node:os";

import type { JsonLogger } from "@linger/service-kit/node";

import {
  buildOutboundIntentSettlementReport,
  captureRunnerCardStateSnapshot,
  classifyDbCardForOwnConflictSettlement,
  CONFLICT_READBACK_KEY,
  extractActiveDbIntentFromBinding,
  hasRunnerCardStateDrifted,
  readAuthoritativeBindingForIntentReconcile,
  reportStatusDetailedOrFallback,
  ShutdownFlushIncompleteError,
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
  type RunnerCardStateSnapshot,
  type SettlePendingIntentsDeps,
} from "./outbound-intent-ledger-readback.js";
import {
  clearUnmatchedOwnIntentForRoomEpochOnDisk,
  collectOwnedIntentIdsForBinding,
  countUnpersistedPendingEntries,
  deleteOwnOwnerIntentFileOnDisk,
  persistLedgerSnapshotToDisk,
  reconcileStartupBindingSnapshotWithLedger,
  resolveOwnedIntentStateWithLedger,
  runFlushBindingEntries,
  settlePendingEntriesForRunner,
  shouldClearForeignWatchForNewerRoomEpoch,
  syncPersistedSettlementWithLedger,
  tryAdoptForeignIntentWithLedger,
  type LedgerOwnershipOps,
  type OwnedIntentResolutionState,
} from "./outbound-intent-ledger-runner-settle.js";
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
  serializeSettlementToPersistedEntry,
} from "./outbound-intent-ledger-settle.js";
import {
  isLocalProcessAlive,
  loadOutboundIntentLedgerEntries,
  loadOutboundIntentLedgerFile,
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
  captureRunnerCardStateSnapshot,
  classifyDbCardForOwnConflictSettlement,
  extractActiveDbIntentFromBinding,
  hasRunnerCardStateDrifted,
  readAuthoritativeBindingForIntentReconcile,
  reportStatusDetailedOrFallback,
  ShutdownFlushIncompleteError,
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
  type RunnerCardStateSnapshot,
  type SettlePendingIntentsDeps,
};

const MAX_LEDGER_BINDINGS = 10_000;
const MAX_INTENTS_PER_BINDING = 8;
const DEFAULT_FLUSH_RETRY_BASE_MS = 50;
const MAX_FOREIGN_INTENT_WATCH_POLL_MS = 2_000;

/**
 * Process-wide registry of currently live `OutboundIntentRecoveryLedger`
 * instances so co-resident instances sharing a ledger directory NEVER treat
 * another live instance's in-flight `owner_armed` record as a crashed orphan.
 */
const activeLedgerInstanceIds = new Set<string>();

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
  readonly #unpersistedEntrySeqs = new Set<number>();
  readonly #defaultRetryBaseMs: number;
  readonly #persistPath: string | undefined;
  readonly #logger: JsonLogger | undefined;
  readonly #instanceId: string;
  readonly #ownerPid: number;
  readonly #ownerHost: string;
  readonly #isProcessAlive: (pid: number) => boolean;
  #disposed = false;
  #nextEntrySeq = 0;

  constructor(options?: {
    readonly retryBaseMs?: number;
    readonly persistPath?: string;
    readonly logger?: JsonLogger;
    readonly instanceId?: string;
    readonly ownerPid?: number;
    readonly ownerHost?: string;
    readonly isProcessAlive?: (pid: number) => boolean;
  }) {
    this.#defaultRetryBaseMs = Math.max(
      1,
      options?.retryBaseMs ?? DEFAULT_FLUSH_RETRY_BASE_MS,
    );
    this.#persistPath = options?.persistPath?.trim() || undefined;
    this.#logger = options?.logger;
    this.#instanceId = options?.instanceId?.trim() || randomUUID();
    this.#ownerPid =
      options?.ownerPid !== undefined &&
      Number.isSafeInteger(options.ownerPid) &&
      options.ownerPid > 0
        ? options.ownerPid
        : process.pid;
    this.#ownerHost =
      options?.ownerHost?.trim() || os.hostname().trim() || "localhost";
    this.#isProcessAlive = options?.isProcessAlive ?? isLocalProcessAlive;
    activeLedgerInstanceIds.add(this.#instanceId);
    if (this.#persistPath) {
      this.#hydrateFromDisk();
    }
  }

  get instanceId(): string {
    return this.#instanceId;
  }

  /**
   * Unregisters this ledger instance from the process-local active instance
   * registry on graceful shutdown/stop so a future restart on the same host
   * can distinguish stopped instances from live co-resident writers.
   */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    activeLedgerInstanceIds.delete(this.#instanceId);
  }

  #isOwnerProvablyDead(owner: {
    readonly instanceId: string;
    readonly pid: number;
    readonly host: string;
  }): boolean {
    if (!owner.instanceId || !owner.host || owner.pid <= 0) {
      return false;
    }
    // 1. Different host: cannot verify process liveness -> fail-closed.
    if (owner.host !== this.#ownerHost) {
      return false;
    }
    // 2. Another still-active instance in THIS process -> confirmed LIVE!
    if (activeLedgerInstanceIds.has(owner.instanceId)) {
      return false;
    }
    // 3. Different local PID: provably dead ONLY when `ESRCH` (not alive).
    if (owner.pid !== this.#ownerPid) {
      return !this.#isProcessAlive(owner.pid);
    }
    // 4. Same host + same PID + NOT in activeLedgerInstanceIds:
    //    either a container PID-1 restart after crash or a disposed instance.
    return owner.instanceId !== this.#instanceId;
  }

  #rememberOwnerArmedInMemory(
    armedEntry: PersistedOwnerArmedIntentEntry,
  ): void {
    let perArmed = this.#ownerArmedByBinding.get(armedEntry.bindingId);
    if (!perArmed) {
      perArmed = new Map();
      this.#ownerArmedByBinding.set(armedEntry.bindingId, perArmed);
      this.#trimOwnerArmedBindingsLru();
    }
    perArmed.set(armedEntry.intentId, armedEntry);
    while (perArmed.size > MAX_INTENTS_PER_BINDING) {
      const oldest = perArmed.keys().next().value;
      if (oldest === undefined) break;
      perArmed.delete(oldest);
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
      ownerInstanceId: this.#instanceId,
      ownerPid: this.#ownerPid,
      ownerHost: this.#ownerHost,
      updatedAt: Date.now(),
    };
    this.#rememberOwnerArmedInMemory(armedEntry);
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
      if (
        !deleteOwnOwnerIntentFileOnDisk(this.#persistPath, {
          bindingId: cleanBindingId,
          roomId: effectiveRoomId,
          roomEpoch: effectiveEpoch,
          intentId: cleanIntentId,
          instanceId: this.#instanceId,
          logger: this.#logger,
        })
      ) {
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

  #ownershipOps(): LedgerOwnershipOps {
    return {
      persistPath: this.#persistPath,
      logger: this.#logger,
      claimer: {
        instanceId: this.#instanceId,
        pid: this.#ownerPid,
        host: this.#ownerHost,
      },
      isOwnerProvablyDead: (owner) => this.#isOwnerProvablyDead(owner),
      byBinding: this.#byBinding,
      ownerArmedByBinding: this.#ownerArmedByBinding,
      isEntryCurrent: (bindingId, expected) =>
        this.isEntryCurrent(bindingId, expected),
      clearEntryIfMatches: (bindingId, expected) =>
        this.clearEntryIfMatches(bindingId, expected),
      removeOwnerArmedFromMemory: (bindingId, intentId) => {
        this.#removeOwnerArmedFromMemory(bindingId, intentId);
      },
      rememberOwnerArmedInMemory: (armedEntry) => {
        this.#rememberOwnerArmedInMemory(armedEntry);
      },
      hydratePersistedEntries: (entries) => {
        this.#hydratePersistedEntries(entries);
      },
    };
  }

  /**
   * Pure read-only live disk check: hydrates any confirmed settlement written
   * after construction without claiming `owner_armed`.
   */
  syncPersistedSettlementForIntent(
    bindingId: string,
    intentId: string | undefined,
    roomId: string,
    roomEpoch: number | undefined,
  ): boolean {
    return syncPersistedSettlementWithLedger(
      this.#ownershipOps(),
      bindingId,
      intentId,
      roomId,
      roomEpoch,
    );
  }

  /**
   * Live disk-first ownership check prioritizing confirmed settlements
   * (`pending_settlement`) over `owner_armed` or `unowned`.
   */
  resolveOwnedIntentState(
    bindingId: string,
    intentId: string | undefined,
    roomId: string,
    roomEpoch: number | undefined,
  ): OwnedIntentResolutionState {
    return resolveOwnedIntentStateWithLedger(
      this.#ownershipOps(),
      bindingId,
      intentId,
      roomId,
      roomEpoch,
    );
  }

  /**
   * Returns true ONLY when this host holds a verifiable owner record or live
   * confirmed settlement matching `(bindingId, intentId, roomId, roomEpoch)`.
   */
  hasOwnedIntentProof(
    bindingId: string,
    intentId: string | undefined,
    roomId: string,
    roomEpoch: number | undefined,
  ): boolean {
    return (
      this.resolveOwnedIntentState(bindingId, intentId, roomId, roomEpoch) !==
      "unowned"
    );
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

  #isEntryUnpersisted(entry: PendingOutboundIntentSettlement): boolean {
    if (entry.diskPersisted !== false) return false;
    return (
      entry.entrySeq === undefined ||
      this.#unpersistedEntrySeqs.has(entry.entrySeq)
    );
  }

  #withEffectiveDiskPersisted(
    entry: PendingOutboundIntentSettlement | undefined,
  ): PendingOutboundIntentSettlement | undefined {
    if (!entry) return undefined;
    if (entry.diskPersisted === false && !this.#isEntryUnpersisted(entry)) {
      return { ...entry, diskPersisted: true };
    }
    return entry;
  }

  #markEntryPersisted(
    bindingId: string,
    entry: PendingOutboundIntentSettlement,
  ): void {
    if (entry.entrySeq !== undefined) {
      this.#unpersistedEntrySeqs.delete(entry.entrySeq);
    }
    const perBinding = this.#byBinding.get(bindingId);
    const key = this.#entryKey(entry);
    const current = perBinding?.get(key);
    if (
      perBinding &&
      current &&
      this.#matchesEntryIdentity(current, entry) &&
      current.diskPersisted === false
    ) {
      perBinding.set(key, { ...current, diskPersisted: true });
    }
  }

  #dropUnpersistedTrackingForMap(
    perBinding: Map<string, PendingOutboundIntentSettlement> | undefined,
  ): void {
    if (!perBinding) return;
    for (const item of perBinding.values()) {
      if (item.entrySeq !== undefined) {
        this.#unpersistedEntrySeqs.delete(item.entrySeq);
      }
    }
  }

  #replaceBindingMemoryFromDisk(
    bindingId: string,
    diskForBinding: readonly PersistedOutboundIntentEntry[],
  ): void {
    this.#dropUnpersistedTrackingForMap(this.#byBinding.get(bindingId));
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
          expectedEntry: this.#withEffectiveDiskPersisted(expectedEntry),
        },
        this.#logger,
      );
      if (diskRes.status === "conflict") {
        this.#replaceBindingMemoryFromDisk(bindingId, diskRes.diskForBinding);
        return false;
      }
      if (diskRes.status === "failed") {
        // R15-P1-4: Retain in-memory retry entry explicitly marked unpersisted
        // so flush/reconcile NEVER mistakes leftover disk `owner_armed` for settlement.
        persistedOk = false;
      }
    }
    const storedEntry: PendingOutboundIntentSettlement = persistedOk
      ? { ...entry, diskPersisted: true }
      : { ...entry, diskPersisted: false };
    if (!persistedOk && storedEntry.entrySeq !== undefined) {
      this.#unpersistedEntrySeqs.add(storedEntry.entrySeq);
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
    const prevSame = perBinding.get(intentId);
    if (prevSame?.entrySeq !== undefined) {
      this.#unpersistedEntrySeqs.delete(prevSame.entrySeq);
    }
    perBinding.delete(intentId);
    perBinding.set(intentId, storedEntry);
    while (perBinding.size > MAX_INTENTS_PER_BINDING) {
      const oldest = perBinding.keys().next().value;
      if (oldest === undefined) break;
      const evicted = perBinding.get(oldest);
      if (evicted?.entrySeq !== undefined) {
        this.#unpersistedEntrySeqs.delete(evicted.entrySeq);
      }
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
    let persistedOk = true;
    if (this.#persistPath) {
      const diskRes = applyConflictReadbackToDisk(
        this.#persistPath,
        {
          bindingId,
          roomEpoch: params.roomEpoch,
          nextEntry,
          expectedEntry: this.#withEffectiveDiskPersisted(params.expectedEntry),
        },
        this.#logger,
      );
      if (diskRes.status === "conflict") {
        this.#replaceBindingMemoryFromDisk(bindingId, diskRes.diskForBinding);
        return undefined;
      }
      if (diskRes.status === "failed") {
        // On diskRes.status === "failed", still transition memory fail-closed to
        // needs_readback and mark unpersisted so readback verification never drops it.
        persistedOk = false;
      }
    }
    const storedEntry: PendingOutboundIntentSettlement = persistedOk
      ? { ...nextEntry, diskPersisted: true }
      : { ...nextEntry, diskPersisted: false };
    if (!persistedOk && storedEntry.entrySeq !== undefined) {
      this.#unpersistedEntrySeqs.add(storedEntry.entrySeq);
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
        if (item.entrySeq !== undefined) {
          this.#unpersistedEntrySeqs.delete(item.entrySeq);
        }
        perBinding.delete(key);
      }
    }
    const prevSame = perBinding.get(intentId);
    if (prevSame?.entrySeq !== undefined) {
      this.#unpersistedEntrySeqs.delete(prevSame.entrySeq);
    }
    perBinding.set(intentId, storedEntry);
    return storedEntry;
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
          expectedEntry: this.#withEffectiveDiskPersisted(params.expectedEntry),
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
    const storedWatch: PendingOutboundIntentSettlement = persistedOk
      ? { ...watchEntry, diskPersisted: true }
      : { ...watchEntry, diskPersisted: false };
    if (!persistedOk && storedWatch.entrySeq !== undefined) {
      this.#unpersistedEntrySeqs.add(storedWatch.entrySeq);
    }
    this.#dropUnpersistedTrackingForMap(this.#byBinding.get(bindingId));
    const perBinding = new Map<string, PendingOutboundIntentSettlement>();
    perBinding.set(FOREIGN_INTENT_WATCH_KEY, storedWatch);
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
    if (
      watch &&
      shouldClearForeignWatchForNewerRoomEpoch(watch, newRoomId, newRoomEpoch)
    ) {
      this.clearEntryIfMatches(bindingId, watch);
    }
  }

  /**
   * Reconciles a freshly fetched TeamHub binding snapshot against local owner
   * proofs BEFORE hydrating a newly started runner.
   *
   * Ownership invariant (R14-P1-4 / R15-P1-2):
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
    return reconcileStartupBindingSnapshotWithLedger(
      {
        getOwnerArmedForBinding: (bindingId) => {
          const perArmed = this.#ownerArmedByBinding.get(bindingId);
          return perArmed ? [...perArmed.values()] : [];
        },
        clearOwnerArmed: (bindingId, intentId, roomId, roomEpoch) =>
          this.clearOwnerArmed(bindingId, intentId, roomId, roomEpoch),
        getPendingForBinding: (bindingId) =>
          this.getPendingForBinding(bindingId),
        getForeignIntentWatch: (bindingId) =>
          this.getForeignIntentWatch(bindingId),
        hasOwnedIntentProof: (bindingId, intentId, roomId, roomEpoch) =>
          this.hasOwnedIntentProof(bindingId, intentId, roomId, roomEpoch),
        clearEntryIfMatches: (bindingId, expected) =>
          this.clearEntryIfMatches(bindingId, expected),
        markForeignIntentWatch: (params) => this.markForeignIntentWatch(params),
      },
      binding,
    );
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
      if (expected.state === "foreign_intent_watch") {
        // Another co-resident observer sharing the same `watch__...` path may
        // unlink it upon winning takeover while DB still holds the active intent;
        // keep memory watch intact so authoritative DB readback decides cleanly.
        return true;
      }
      if (this.#isEntryUnpersisted(expected)) {
        // R15-P1-4: An in-memory entry whose disk write failed (e.g. disk still
        // holds an older `owner_armed` or no file) MUST NEVER be mistaken for a
        // settled/cleared entry and discarded during shutdown flush or retry!
        const persisted = serializeSettlementToPersistedEntry(expected);
        const retryWrite = writeOutboundIntentLedgerEntry(
          this.#persistPath,
          persisted,
          this.#logger,
        );
        if (retryWrite.status === "written") {
          this.#markEntryPersisted(bindingId, expected);
        }
        return true;
      }
      const perBinding = this.#byBinding.get(bindingId);
      if (perBinding) {
        perBinding.delete(this.#entryKey(expected));
        if (perBinding.size === 0) {
          this.#byBinding.delete(bindingId);
        }
      }
      if (expected.entrySeq !== undefined) {
        this.#unpersistedEntrySeqs.delete(expected.entrySeq);
      }
      return false;
    }
    if (this.#isEntryUnpersisted(expected)) {
      this.#markEntryPersisted(bindingId, expected);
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
    if (current?.entrySeq !== undefined) {
      this.#unpersistedEntrySeqs.delete(current.entrySeq);
    }
    if (expected.entrySeq !== undefined) {
      this.#unpersistedEntrySeqs.delete(expected.entrySeq);
    }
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
      const diskRes = clearUnmatchedOwnIntentForRoomEpochOnDisk(
        this.#persistPath,
        {
          bindingId,
          intentId,
          roomId,
          roomEpoch,
          instanceId: this.#instanceId,
          logger: this.#logger,
        },
      );
      if (diskRes.status === "conflict") {
        this.#replaceBindingMemoryFromDisk(bindingId, diskRes.diskForBinding);
        return false;
      }
      return diskRes.ok;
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
      const removed = perBinding.get(intentId);
      if (removed?.entrySeq !== undefined) {
        this.#unpersistedEntrySeqs.delete(removed.entrySeq);
      }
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
    this.#dropUnpersistedTrackingForMap(this.#byBinding.get(bindingId));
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

  getUnpersistedPendingCount(): number {
    return countUnpersistedPendingEntries(this.#byBinding, (entry) =>
      this.#isEntryUnpersisted(entry),
    );
  }

  #markEntryCommitted(
    bindingId: string,
    expected: PendingOutboundIntentSettlement,
  ): void {
    if (expected.entrySeq !== undefined) {
      this.#unpersistedEntrySeqs.delete(expected.entrySeq);
    }
    const cur = this.#byBinding.get(bindingId)?.get(this.#entryKey(expected));
    if (
      cur &&
      this.#matchesEntryIdentity(cur, expected) &&
      cur.entrySeq !== undefined
    ) {
      this.#unpersistedEntrySeqs.delete(cur.entrySeq);
    }
  }

  /**
   * Returns all intent IDs currently proven owned by this instance for
   * `bindingId` (optionally scoped to `(roomId, roomEpoch)`).
   */
  collectOwnedIntentIds(
    bindingId: string,
    scope?: {
      readonly roomId?: string | undefined;
      readonly roomEpoch?: number | undefined;
    },
  ): ReadonlySet<string> {
    const perArmed = this.#ownerArmedByBinding.get(bindingId);
    return collectOwnedIntentIdsForBinding(
      this.getPendingForBinding(bindingId),
      perArmed ? [...perArmed.values()] : [],
      scope,
    );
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
    return persistLedgerSnapshotToDisk(
      this.#persistPath,
      this.#byBinding,
      this.#ownerArmedByBinding,
      {
        logger: this.#logger,
        isEntryUnpersisted: (entry) => this.#isEntryUnpersisted(entry),
        markEntryPersisted: (bindingId, entry) => {
          this.#markEntryPersisted(bindingId, entry);
        },
      },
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
        collectOwnedIntentIds: (bindingId) =>
          this.collectOwnedIntentIds(bindingId),
        promoteOwnConflictToPendingWrite: (input, expectedEntry) =>
          this.promoteOwnConflictToPendingWrite(input, expectedEntry),
        tryAdoptForeignIntentFromDisk: (params) =>
          tryAdoptForeignIntentWithLedger(this.#ownershipOps(), params),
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
      instanceId: this.#instanceId,
      ownerArmedByBinding: this.#ownerArmedByBinding,
    });
  }

  #runFlushBinding(
    bindingId: string,
    deps: IntentLedgerFlushDeps,
    options?: IntentLedgerFlushOptions,
  ): Promise<void> {
    return runFlushBindingEntries(
      {
        getPendingForBinding: (id) => this.getPendingForBinding(id),
        clearBinding: (id) => this.clearBinding(id),
        isEntryCurrent: (id, expected) => this.isEntryCurrent(id, expected),
        verifyEntryCurrentWithDisk: (id, expected) =>
          this.verifyEntryCurrentWithDisk(id, expected),
        clearEntryIfMatches: (id, expected) =>
          this.clearEntryIfMatches(id, expected),
        markConflictNeedsReadback: (params) =>
          this.markConflictNeedsReadback(params),
        markEntryCommitted: (id, expected) => {
          this.#markEntryCommitted(id, expected);
        },
        persistSnapshot: () => this.persistSnapshot(),
      },
      bindingId,
      deps,
      this.#defaultRetryBaseMs,
      options,
    );
  }

  #trimBindingsLru(): void {
    while (this.#byBinding.size > MAX_LEDGER_BINDINGS) {
      const oldest = this.#byBinding.keys().next().value;
      if (oldest === undefined) break;
      this.#dropUnpersistedTrackingForMap(this.#byBinding.get(oldest));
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
