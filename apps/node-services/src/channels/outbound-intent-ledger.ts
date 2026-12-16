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
  syncAuthoritativeBindingCooldown,
  type ActiveDbIntentSnapshot,
  type AuthoritativeBindingReadResult,
  type AuthoritativeReadbackApplyResult,
  type ForeignOutboundIntentWatch,
  type IntentLedgerFlushDeps,
  type IntentLedgerFlushOptions,
  type IntentLedgerRunnerTarget,
  type PendingOutboundIntentSettlement,
  type PendingOutboundIntentSettlementKind,
  type PendingOutboundIntentState,
  type RecordPendingOutboundIntentInput,
  type SettlePendingIntentsDeps,
} from "./outbound-intent-ledger-readback.js";
import {
  loadOutboundIntentLedgerFile,
  saveOutboundIntentLedgerFile,
  type PersistedOutboundIntentEntry,
  type PersistedOwnConflictFallback,
} from "./outbound-intent-ledger-store.js";
import {
  stripTransientOutboundProgressFields,
  type OutboundEventProgress,
  type OutboundInFlightIntent,
} from "./outbound-progress.js";
import type { InternalIMChannelBinding } from "./teamhub-client.js";

export {
  applyAuthoritativeBindingReadback,
  buildOutboundIntentSettlementReport,
  extractActiveDbIntentFromBinding,
  readAuthoritativeBindingForIntentReconcile,
  reportStatusDetailedOrFallback,
  syncAuthoritativeBindingCooldown,
  type ActiveDbIntentSnapshot,
  type AuthoritativeBindingReadResult,
  type AuthoritativeReadbackApplyResult,
  type ForeignOutboundIntentWatch,
  type IntentLedgerFlushDeps,
  type IntentLedgerFlushOptions,
  type IntentLedgerRunnerTarget,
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
const FOREIGN_INTENT_WATCH_KEY = "__foreign_intent_watch__";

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
  ): void {
    this.#recordPendingInternal(input, true);
  }

  #recordPendingInternal(
    input: RecordPendingOutboundIntentInput,
    allowReplaceOwnNeedsReadback: boolean,
  ): void {
    const bindingId = input.bindingId.trim();
    const intentId = input.intentId.trim();
    if (!bindingId || !intentId) return;
    let perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) {
      perBinding = new Map();
      this.#byBinding.set(bindingId, perBinding);
      this.#trimBindingsLru();
    } else {
      if (perBinding.has(FOREIGN_INTENT_WATCH_KEY)) {
        // Never revert a binding in read-only foreign-intent watch back to writes.
        return;
      }
      // Refresh LRU order.
      this.#byBinding.delete(bindingId);
      this.#byBinding.set(bindingId, perBinding);
    }
    const existing = perBinding.get(intentId);
    if (existing?.state === "needs_readback" && !allowReplaceOwnNeedsReadback) {
      // Once 409 conflicted, NEVER revert this intentId back to pending_write
      // without authoritative read-back proving DB still holds our own intentId.
      return;
    }
    const entry: PendingOutboundIntentSettlement = {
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
    perBinding.delete(intentId);
    perBinding.set(intentId, entry);
    while (perBinding.size > MAX_INTENTS_PER_BINDING) {
      const oldest = perBinding.keys().next().value;
      if (oldest === undefined) break;
      perBinding.delete(oldest);
    }
    this.persistSnapshot();
  }

  markConflictNeedsReadback(params: {
    readonly bindingId: string;
    readonly intentId?: string | undefined;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
    readonly ownFallback?: PersistedOwnConflictFallback | undefined;
  }): void {
    const bindingId = params.bindingId.trim();
    const intentId = params.intentId?.trim() || CONFLICT_READBACK_KEY;
    if (!bindingId) return;
    let perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) {
      perBinding = new Map();
      this.#byBinding.set(bindingId, perBinding);
      this.#trimBindingsLru();
    } else if (perBinding.has(FOREIGN_INTENT_WATCH_KEY)) {
      return;
    }
    const existing = perBinding.get(intentId);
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
    // Once this binding encounters a 409 intent CAS conflict, clear any older
    // `pending_write` entries on the same binding so no stale write can run
    // before authoritative read-back reconciles TeamHub state.
    for (const [key, item] of perBinding) {
      if (key !== intentId && item.state === "pending_write") {
        perBinding.delete(key);
      }
    }
    const ownFallback = params.ownFallback ?? existing?.ownFallback;
    perBinding.set(intentId, {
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
    });
    this.persistSnapshot();
  }

  /**
   * Transitions `bindingId` into read-only foreign-intent watch, replacing any
   * superseded local `pending_write` / `needs_readback` entries for this
   * binding and atomically persisting the read-only watch to disk so cold
   * restarts keep watching `foreignIntentId` without ever promoting it to
   * `ambiguousDelivery`.
   */
  markForeignIntentWatch(params: {
    readonly bindingId: string;
    readonly foreignIntentId?: string | undefined;
    readonly conflictedIntentId?: string | undefined;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
  }): void {
    const bindingId = params.bindingId.trim();
    if (!bindingId) return;
    const existing = this.getForeignIntentWatch(bindingId);
    const foreignIntentId = params.foreignIntentId?.trim() || undefined;
    const watchPolls =
      existing &&
      existing.foreignIntentId === foreignIntentId &&
      existing.roomId === params.roomId &&
      existing.roomEpoch === params.roomEpoch
        ? (existing.watchPolls ?? 0) + 1
        : 0;
    const perBinding = new Map<string, PendingOutboundIntentSettlement>();
    perBinding.set(FOREIGN_INTENT_WATCH_KEY, {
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
    });
    this.#byBinding.delete(bindingId);
    this.#byBinding.set(bindingId, perBinding);
    this.#trimBindingsLru();
    this.persistSnapshot();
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
    const belongsToOlderRoom = Boolean(newRoomId && watch.roomId !== newRoomId);
    const belongsToOlderEpoch =
      newRoomEpoch !== undefined &&
      watch.roomEpoch !== undefined &&
      watch.roomEpoch < newRoomEpoch;
    if (belongsToOlderRoom || belongsToOlderEpoch) {
      this.clearBinding(bindingId);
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

  clearIntent(bindingId: string, intentId: string): void {
    const perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) return;
    const deleted = perBinding.delete(intentId);
    if (perBinding.size === 0) {
      this.#byBinding.delete(bindingId);
    }
    if (deleted) {
      this.persistSnapshot();
    }
  }

  clearBinding(bindingId: string): void {
    if (this.#byBinding.delete(bindingId)) {
      this.persistSnapshot();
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
   * Atomically flushes all unsettled entries (`pending_write`, `foreign_watch`,
   * and `needs_readback`) to the configured credential-free local handoff file
   * (or deletes the file when 0 unsettled entries remain).
   */
  persistSnapshot(): void {
    if (!this.#persistPath) return;
    const entries: PersistedOutboundIntentEntry[] = [];
    for (const perBinding of this.#byBinding.values()) {
      for (const entry of perBinding.values()) {
        if (entry.state === "foreign_intent_watch") {
          entries.push({
            kind: "foreign_watch",
            bindingId: entry.bindingId,
            roomId: entry.roomId,
            roomSeq: entry.roomSeq,
            ...(entry.roomEpoch !== undefined
              ? { roomEpoch: entry.roomEpoch }
              : {}),
            ...(entry.foreignIntentId
              ? { observedIntentId: entry.foreignIntentId }
              : {}),
            ...(entry.intentId !== FOREIGN_INTENT_WATCH_KEY
              ? { conflictedIntentId: entry.intentId }
              : {}),
            updatedAt: entry.updatedAt,
          });
          continue;
        }
        if (entry.state === "needs_readback") {
          entries.push({
            kind: "needs_readback",
            bindingId: entry.bindingId,
            roomId: entry.roomId,
            roomSeq: entry.roomSeq,
            ...(entry.roomEpoch !== undefined
              ? { roomEpoch: entry.roomEpoch }
              : {}),
            ...(entry.intentId !== CONFLICT_READBACK_KEY
              ? { conflictedIntentId: entry.intentId }
              : {}),
            ...(entry.ownFallback ? { ownFallback: entry.ownFallback } : {}),
            updatedAt: entry.updatedAt,
          });
          continue;
        }
        entries.push({
          bindingId: entry.bindingId,
          roomId: entry.roomId,
          ...(entry.roomEpoch !== undefined
            ? { roomEpoch: entry.roomEpoch }
            : {}),
          intentId: entry.intentId,
          kind: entry.kind,
          confirmedProgress: entry.confirmedProgress,
          ...(entry.advanceWatermarkSeq !== undefined
            ? { advanceWatermarkSeq: entry.advanceWatermarkSeq }
            : {}),
          ...(entry.clearOutboundProgress
            ? { clearOutboundProgress: true }
            : {}),
          ...(entry.closedDecisionId
            ? { closedDecisionId: entry.closedDecisionId }
            : {}),
          ...(entry.clearTransition ? { clearTransition: true } : {}),
          ...(entry.clearStaleQuestionDelivery
            ? { clearStaleQuestionDelivery: true }
            : {}),
          ...(entry.clearActiveCardRef ? { clearActiveCardRef: true } : {}),
          ...(entry.failureReport
            ? { failureReport: entry.failureReport }
            : {}),
          updatedAt: entry.updatedAt,
        });
      }
    }
    saveOutboundIntentLedgerFile(this.#persistPath, entries, this.#logger);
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
        this.clearIntent(bindingId, entry.intentId);
        continue;
      }

      if (entry.state === "pending_write") {
        const report = buildOutboundIntentSettlementReport(entry);
        const outcome = await reportStatusDetailedOrFallback(
          deps.teamHub,
          bindingId,
          report,
          AbortSignal.timeout(DEFAULT_FLUSH_ATTEMPT_TIMEOUT_MS),
        );
        if (outcome.ok) {
          this.clearIntent(bindingId, entry.intentId);
          if (
            runner.roomId === entry.roomId &&
            (entry.roomEpoch === undefined ||
              runner.outboundRoomEpoch === undefined ||
              runner.outboundRoomEpoch === entry.roomEpoch)
          ) {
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
          this.clearBinding(bindingId);
          runner.foreignIntentWatch = undefined;
          deps.reconcileBestEffort?.();
          return false;
        }
        if (outcome.reason === "uncertain") {
          deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
          return false;
        }
        // 409 conflict (or 400 invalid): stop ALL writes immediately and
        // transition to read-only authoritative read-back reconciliation.
        this.markConflictNeedsReadback({
          bindingId,
          intentId: entry.intentId,
          roomId: entry.roomId,
          roomSeq: entry.roomSeq,
          roomEpoch: entry.roomEpoch,
        });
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
      const readRes = await readAuthoritativeBindingForIntentReconcile(
        deps.teamHub,
        bindingId,
      );
      if (readRes.status === "error") {
        deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
        return false;
      }
      if (readRes.status === "missing") {
        this.clearBinding(bindingId);
        runner.foreignIntentWatch = undefined;
        deps.reconcileBestEffort?.();
        return false;
      }
      const conflictedIntentId =
        entry.state === "foreign_intent_watch" ||
        entry.intentId === CONFLICT_READBACK_KEY
          ? undefined
          : entry.intentId;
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
          conflictedRoomId: entry.roomId,
          conflictedRoomEpoch: entry.roomEpoch,
          ownedIntentIds,
        },
      );
      if (applied.roomChanged) {
        if (applied.foreignIntentDetected) {
          this.markForeignIntentWatch({
            bindingId,
            foreignIntentId: applied.foreignIntent?.intentId,
            conflictedIntentId,
            roomId: applied.foreignIntent?.roomId ?? entry.roomId,
            roomSeq: applied.foreignIntent?.roomSeq ?? entry.roomSeq,
            roomEpoch:
              applied.foreignRoomEpoch ??
              runner.foreignIntentWatch?.roomEpoch ??
              entry.roomEpoch,
          });
          const pollDelayMs = this.nextForeignIntentWatchDelayMs(bindingId);
          deps.logger.log("warn", "channels.outbound_foreign_intent_watch", {
            binding_id: bindingId,
            ...(conflictedIntentId
              ? { conflicted_intent_id: conflictedIntentId }
              : {}),
            ...(applied.foreignIntent?.intentId
              ? { foreign_intent_id: applied.foreignIntent.intentId }
              : {}),
            room_seq: applied.foreignIntent?.roomSeq ?? entry.roomSeq,
            next_poll_ms: pollDelayMs,
          });
          deps.reconcileBestEffort?.();
          deps.scheduleRetry?.(pollDelayMs);
          return false;
        }
        this.clearBinding(bindingId);
        deps.reconcileBestEffort?.();
        return false;
      }
      if (applied.ownConflictedIntentDetected && applied.ownIntent) {
        const settledOwn = await this.#settleOwnConflictedIntentFromReadback(
          runner,
          entry,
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
        this.markForeignIntentWatch({
          bindingId,
          foreignIntentId: applied.foreignIntent?.intentId,
          conflictedIntentId,
          roomId: applied.foreignIntent?.roomId ?? entry.roomId,
          roomSeq: applied.foreignIntent?.roomSeq ?? entry.roomSeq,
          roomEpoch:
            applied.foreignRoomEpoch ??
            runner.foreignIntentWatch?.roomEpoch ??
            entry.roomEpoch,
        });
        const pollDelayMs = this.nextForeignIntentWatchDelayMs(bindingId);
        deps.logger.log("warn", "channels.outbound_foreign_intent_watch", {
          binding_id: bindingId,
          ...(conflictedIntentId
            ? { conflicted_intent_id: conflictedIntentId }
            : {}),
          ...(applied.foreignIntent?.intentId
            ? { foreign_intent_id: applied.foreignIntent.intentId }
            : {}),
          room_seq: applied.foreignIntent?.roomSeq ?? entry.roomSeq,
          next_poll_ms: pollDelayMs,
        });
        deps.scheduleRetry?.(pollDelayMs);
        return false;
      }
      this.clearIntent(
        bindingId,
        entry.state === "foreign_intent_watch"
          ? FOREIGN_INTENT_WATCH_KEY
          : entry.intentId,
      );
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

  async #settleOwnConflictedIntentFromReadback(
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
    const dbPendingDecisionId =
      typeof binding.pending_card?.decisionId === "string"
        ? binding.pending_card.decisionId.trim()
        : undefined;
    const dbRef =
      binding.adapter_state?.active_card_ref &&
      typeof binding.adapter_state.active_card_ref === "object"
        ? (binding.adapter_state.active_card_ref as Record<string, unknown>)
        : undefined;
    const dbRefDecisionId =
      typeof dbRef?.decisionId === "string"
        ? dbRef.decisionId.trim()
        : undefined;
    let closedDecisionId: string | undefined;
    if (fallback?.decisionId) {
      if (!dbPendingDecisionId || dbPendingDecisionId !== fallback.decisionId) {
        closedDecisionId = fallback.decisionId;
      } else if (deps.teamHub.checkDecisionOpen) {
        const openState = await deps.teamHub.checkDecisionOpen(
          bindingId,
          fallback.decisionId,
        );
        if (openState === "error") {
          deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
          return false;
        }
        if (openState === "closed") {
          closedDecisionId = fallback.decisionId;
        }
      }
    }
    const clearActiveCardRef = Boolean(
      closedDecisionId && dbRefDecisionId === closedDecisionId,
    );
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
      ...(fallback?.clearOutboundProgress
        ? { clearOutboundProgress: true }
        : {}),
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
      AbortSignal.timeout(DEFAULT_FLUSH_ATTEMPT_TIMEOUT_MS),
    );
    if (outcome.ok) {
      this.clearIntent(bindingId, entry.intentId);
      if (runner.roomId === ownIntent.roomId) {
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
      }
      return true;
    }
    if (outcome.reason === "not_found") {
      this.clearBinding(bindingId);
      runner.foreignIntentWatch = undefined;
      deps.reconcileBestEffort?.();
      return false;
    }
    if (outcome.reason === "uncertain") {
      this.promoteOwnConflictToPendingWrite(settlementInput);
      deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
      return false;
    }
    deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
    return false;
  }

  #hydrateFromDisk(): void {
    if (!this.#persistPath) return;
    const loaded = loadOutboundIntentLedgerFile(
      this.#persistPath,
      this.#logger,
    );
    for (const item of loaded) {
      let perBinding = this.#byBinding.get(item.bindingId);
      if (!perBinding) {
        perBinding = new Map();
        this.#byBinding.set(item.bindingId, perBinding);
        this.#trimBindingsLru();
      }
      switch (item.kind) {
        case "foreign_watch": {
          perBinding.clear();
          perBinding.set(FOREIGN_INTENT_WATCH_KEY, {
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
            ...(item.failureReport
              ? { failureReport: item.failureReport }
              : {}),
            updatedAt: item.updatedAt,
          });
          while (perBinding.size > MAX_INTENTS_PER_BINDING) {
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
      if (entry.state !== "pending_write") {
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
        if (outcome.ok) {
          this.clearIntent(bindingId, entry.intentId);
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
          this.clearIntent(bindingId, entry.intentId);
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
      if (!settled) {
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
