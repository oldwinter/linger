import { sleep } from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";

import { isRateLimitRuntimeErrorCode, type ChannelAdapter } from "./adapter.js";
import {
  loadOutboundIntentLedgerFile,
  saveOutboundIntentLedgerFile,
  type PersistedOutboundIntentEntry,
} from "./outbound-intent-ledger-store.js";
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

const MAX_LEDGER_BINDINGS = 10_000;
const MAX_INTENTS_PER_BINDING = 8;
const DEFAULT_FLUSH_MAX_ATTEMPTS = 3;
const DEFAULT_FLUSH_RETRY_BASE_MS = 50;
const DEFAULT_FLUSH_MAX_TOTAL_MS = 2_500;
const DEFAULT_FLUSH_ATTEMPT_TIMEOUT_MS = 1_500;
const DEFAULT_READBACK_TIMEOUT_MS = 2_500;
const LEDGER_RETRY_DELAY_MS = 250;
const MAX_FOREIGN_INTENT_WATCH_POLL_MS = 2_000;
const FOREIGN_INTENT_WATCH_KEY = "__foreign_intent_watch__";
const CONFLICT_READBACK_KEY = "__conflict_readback__";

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
  readonly syncedCooldownUntilMs?: number | undefined;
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
    | "failureReport"
  >,
): InternalIMChannelStatusReport {
  const cleanProgress = stripTransientOutboundProgressFields(
    entry.confirmedProgress,
  );
  return {
    outbound_room_id: entry.roomId,
    expected_outbound_room_id: entry.roomId,
    ...(entry.roomEpoch !== undefined
      ? { expected_outbound_room_epoch: entry.roomEpoch }
      : {}),
    expected_outbound_intent_id: entry.intentId,
    ...(entry.failureReport?.runtimeStatus
      ? { runtime_status: entry.failureReport.runtimeStatus }
      : {}),
    ...(entry.failureReport?.errorCode
      ? { runtime_error_code: entry.failureReport.errorCode }
      : {}),
    ...(entry.failureReport?.cooldownUntil
      ? { cooldown_until: entry.failureReport.cooldownUntil }
      : {}),
    adapter_state_patch: {
      ...entry.adapterStatePatch,
      outbound_progress: serializeOutboundEventProgress(cleanProgress),
    },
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
  },
): AuthoritativeReadbackApplyResult {
  const dbRoomId = binding.another_me_room_id || binding.outbound_room_id;
  const dbEpoch =
    typeof binding.outbound_room_epoch === "number" &&
    Number.isSafeInteger(binding.outbound_room_epoch) &&
    binding.outbound_room_epoch >= 0
      ? binding.outbound_room_epoch
      : undefined;
  const roomChanged = Boolean(
    (dbRoomId && runner.roomId && dbRoomId !== runner.roomId) ||
    (dbEpoch !== undefined &&
      runner.outboundRoomEpoch !== undefined &&
      dbEpoch > runner.outboundRoomEpoch),
  );
  if (roomChanged) {
    runner.foreignIntentWatch = undefined;
    if (
      runner.outboundProgress?.checkpointPersistPending ||
      runner.outboundProgress?.inFlightIntent
    ) {
      runner.outboundProgress = undefined;
      runner.armedCardProgressKey = undefined;
    }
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
    const foreignIntent = activeDbProgress.inFlightIntent;
    runner.outboundProgress = undefined;
    runner.armedCardProgressKey = undefined;
    runner.foreignIntentWatch = {
      ...(foreignIntent.intentId ? { intentId: foreignIntent.intentId } : {}),
      ...(options?.conflictedIntentId
        ? { conflictedIntentId: options.conflictedIntentId }
        : {}),
      roomId: foreignIntent.roomId,
      roomSeq: foreignIntent.roomSeq,
      ...(dbEpoch !== undefined ? { roomEpoch: dbEpoch } : {}),
    };
    return {
      roomChanged: false,
      safeToContinue: false,
      foreignIntentDetected: true,
      foreignIntent,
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
    if (existing?.state === "needs_readback") {
      // Once 409 conflicted, NEVER revert this intentId back to pending_write.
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
    perBinding.set(intentId, {
      kind: existing?.kind ?? "zero_post_revoke",
      state: "needs_readback",
      bindingId,
      intentId,
      roomId: params.roomId,
      roomSeq: params.roomSeq,
      roomEpoch: params.roomEpoch,
      confirmedProgress: placeholderProgress,
      updatedAt: Date.now(),
    });
    this.persistSnapshot();
  }

  /**
   * Transitions `bindingId` into read-only foreign-intent watch, clearing any
   * superseded local `pending_write` / `needs_readback` entries for this
   * binding (and removing them from disk) so zero writes or CAS clears occur
   * until the foreign writer's intent settles in TeamHub.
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
      existing && existing.foreignIntentId === foreignIntentId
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

  getForeignIntentWatch(
    bindingId: string,
  ): PendingOutboundIntentSettlement | undefined {
    return this.#byBinding.get(bindingId)?.get(FOREIGN_INTENT_WATCH_KEY);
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
   * Atomically flushes all current `pending_write` entries to the configured
   * local handoff file (or deletes the file when 0 pending writes remain).
   */
  persistSnapshot(): void {
    if (!this.#persistPath) return;
    const entries: PersistedOutboundIntentEntry[] = [];
    for (const perBinding of this.#byBinding.values()) {
      for (const entry of perBinding.values()) {
        if (entry.state !== "pending_write") continue;
        entries.push({
          bindingId: entry.bindingId,
          roomId: entry.roomId,
          ...(entry.roomEpoch !== undefined
            ? { roomEpoch: entry.roomEpoch }
            : {}),
          intentId: entry.intentId,
          kind: entry.kind,
          confirmedProgress: entry.confirmedProgress,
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
        entry.state !== "foreign_intent_watch" &&
        runner.outboundRoomEpochConfirmed === true &&
        entry.roomEpoch !== undefined &&
        runner.outboundRoomEpoch !== undefined &&
        runner.outboundRoomEpoch > entry.roomEpoch
      ) {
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
              runner.outboundRoomEpoch === entry.roomEpoch) &&
            runner.outboundSeq < entry.roomSeq
          ) {
            runner.outboundProgress = entry.confirmedProgress;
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

      // `needs_readback` / `foreign_intent_watch`: zero further writes;
      // verify authoritative TeamHub state read-only until any foreign intent clears.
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
      const applied = applyAuthoritativeBindingReadback(
        runner,
        readRes.binding,
        { conflictedIntentId },
      );
      if (applied.roomChanged) {
        this.clearBinding(bindingId);
        deps.reconcileBestEffort?.();
        return false;
      }
      if (applied.foreignIntentDetected) {
        this.markForeignIntentWatch({
          bindingId,
          foreignIntentId: applied.foreignIntent?.intentId,
          conflictedIntentId,
          roomId: applied.foreignIntent?.roomId ?? entry.roomId,
          roomSeq: applied.foreignIntent?.roomSeq ?? entry.roomSeq,
          roomEpoch: runner.foreignIntentWatch?.roomEpoch ?? entry.roomEpoch,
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
      perBinding.set(item.intentId, {
        kind: item.kind,
        state: "pending_write",
        bindingId: item.bindingId,
        intentId: item.intentId,
        roomId: item.roomId,
        roomSeq: item.confirmedProgress.roomSeq,
        roomEpoch: item.roomEpoch,
        confirmedProgress: item.confirmedProgress,
        ...(item.failureReport ? { failureReport: item.failureReport } : {}),
        updatedAt: item.updatedAt,
      });
      while (perBinding.size > MAX_INTENTS_PER_BINDING) {
        const oldest = perBinding.keys().next().value;
        if (oldest === undefined) break;
        perBinding.delete(oldest);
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

/**
 * Stops all further writes on an HTTP 409 `expected_outbound_intent_id` CAS
 * conflict, marks the intent as `needs_readback` in the cross-runner ledger,
 * and immediately reconciles local runner progress against TeamHub's
 * authoritative binding snapshot. If DB holds another writer's live intent
 * (`tok2`), enters read-only foreign-intent watch instead of copying `tok2`
 * onto `runner.outboundProgress`.
 */
export async function handleOutboundIntentConflict(
  runner: IntentLedgerRunnerTarget,
  deps: {
    readonly teamHub: Pick<
      ChannelsTeamHubClient,
      "listEnabledBindings" | "listEnabledBindingsSnapshot"
    >;
    readonly logger: JsonLogger;
    readonly intentLedger?: OutboundIntentRecoveryLedger;
    readonly reconcileBestEffort?: () => void;
    readonly scheduleRetry?: (delayMs: number) => void;
  },
  conflict: {
    readonly intentId?: string | undefined;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
    readonly source: string;
  },
): Promise<void> {
  deps.intentLedger?.markConflictNeedsReadback({
    bindingId: runner.bindingId,
    intentId: conflict.intentId,
    roomId: conflict.roomId,
    roomSeq: conflict.roomSeq,
    roomEpoch: conflict.roomEpoch,
  });
  deps.logger.log("warn", "channels.outbound_intent_cas_conflict", {
    binding_id: runner.bindingId,
    source: conflict.source,
    room_seq: conflict.roomSeq,
    ...(conflict.intentId ? { intent_id: conflict.intentId } : {}),
  });
  const readRes = await readAuthoritativeBindingForIntentReconcile(
    deps.teamHub,
    runner.bindingId,
  );
  if (readRes.status === "found") {
    const applied = applyAuthoritativeBindingReadback(runner, readRes.binding, {
      conflictedIntentId: conflict.intentId,
    });
    if (applied.roomChanged) {
      deps.intentLedger?.clearBinding(runner.bindingId);
      deps.reconcileBestEffort?.();
      return;
    }
    if (applied.foreignIntentDetected) {
      deps.intentLedger?.markForeignIntentWatch({
        bindingId: runner.bindingId,
        foreignIntentId: applied.foreignIntent?.intentId,
        conflictedIntentId: conflict.intentId,
        roomId: applied.foreignIntent?.roomId ?? conflict.roomId,
        roomSeq: applied.foreignIntent?.roomSeq ?? conflict.roomSeq,
        roomEpoch: runner.foreignIntentWatch?.roomEpoch ?? conflict.roomEpoch,
      });
      const pollDelayMs =
        deps.intentLedger?.nextForeignIntentWatchDelayMs(runner.bindingId) ??
        LEDGER_RETRY_DELAY_MS;
      deps.logger.log("warn", "channels.outbound_foreign_intent_watch", {
        binding_id: runner.bindingId,
        source: conflict.source,
        ...(conflict.intentId
          ? { conflicted_intent_id: conflict.intentId }
          : {}),
        ...(applied.foreignIntent?.intentId
          ? { foreign_intent_id: applied.foreignIntent.intentId }
          : {}),
        room_seq: applied.foreignIntent?.roomSeq ?? conflict.roomSeq,
        next_poll_ms: pollDelayMs,
      });
      deps.scheduleRetry?.(pollDelayMs);
      return;
    }
    deps.intentLedger?.clearIntent(
      runner.bindingId,
      conflict.intentId?.trim() || CONFLICT_READBACK_KEY,
    );
    if (
      applied.syncedCooldownUntilMs !== undefined &&
      applied.syncedCooldownUntilMs > Date.now()
    ) {
      deps.scheduleRetry?.(
        Math.max(applied.syncedCooldownUntilMs - Date.now(), 250),
      );
      return;
    }
    if (!applied.safeToContinue) {
      deps.reconcileBestEffort?.();
    }
    return;
  }
  if (readRes.status === "missing") {
    deps.intentLedger?.clearBinding(runner.bindingId);
    runner.foreignIntentWatch = undefined;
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
    return;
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
  const readRes = await readAuthoritativeBindingForIntentReconcile(
    deps.teamHub,
    runner.bindingId,
  );
  if (readRes.status === "error") {
    deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
    return false;
  }
  if (readRes.status === "missing") {
    runner.foreignIntentWatch = undefined;
    deps.reconcileBestEffort?.();
    return false;
  }
  const applied = applyAuthoritativeBindingReadback(runner, readRes.binding, {
    conflictedIntentId: watch.conflictedIntentId,
  });
  if (applied.roomChanged) {
    deps.reconcileBestEffort?.();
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
