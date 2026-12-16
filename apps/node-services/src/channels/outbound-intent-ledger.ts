import { sleep } from "@linger/service-kit";
import type { JsonLogger } from "@linger/service-kit/node";

import {
  parseOutboundEventProgress,
  serializeOutboundEventProgress,
  stripTransientOutboundProgressFields,
  type OutboundEventProgress,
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

export type PendingOutboundIntentSettlementKind =
  | "zero_post_revoke"
  | "post_2xx_checkpoint";

export type PendingOutboundIntentState = "pending_write" | "needs_readback";

export interface PendingOutboundIntentSettlement {
  readonly kind: PendingOutboundIntentSettlementKind;
  readonly state: PendingOutboundIntentState;
  readonly bindingId: string;
  readonly intentId: string;
  readonly roomId: string;
  readonly roomSeq: number;
  readonly roomEpoch: number | undefined;
  readonly confirmedProgress: OutboundEventProgress;
  readonly adapterStatePatch?: Record<string, unknown>;
  readonly failureReport?: PendingOutboundFailureReport;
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
  roomId: string | undefined;
  persistedOutboundRoomId?: string | undefined;
  outboundRoomEpoch?: number | undefined;
  outboundRoomEpochConfirmed?: boolean | undefined;
  outboundSeq: number;
  outboundProgress?: OutboundEventProgress | undefined;
  armedCardProgressKey?: string | undefined;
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
 * local outbound intent state after an HTTP 409 CAS conflict.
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
 * Applies an authoritative TeamHub binding snapshot onto a runner after a 409
 * intent CAS conflict, converging local progress/watermark without issuing any
 * overwrite and keeping any newer DB `inFlightIntent` untouched.
 */
export function applyAuthoritativeBindingReadback(
  runner: IntentLedgerRunnerTarget,
  binding: InternalIMChannelBinding,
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
    if (runner.outboundProgress?.checkpointPersistPending) {
      runner.outboundProgress = undefined;
      runner.armedCardProgressKey = undefined;
    }
    return { roomChanged: true, safeToContinue: false };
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
    runner.outboundProgress =
      matchingDbProgress && matchingDbProgress.roomSeq > runner.outboundSeq
        ? matchingDbProgress
        : undefined;
    if (!runner.outboundProgress) {
      runner.armedCardProgressKey = undefined;
    }
    return {
      roomChanged: false,
      safeToContinue:
        !runner.outboundProgress?.inFlightIntent &&
        !runner.outboundProgress?.ambiguousDelivery,
    };
  }

  runner.outboundProgress = matchingDbProgress;
  if (!matchingDbProgress) {
    runner.armedCardProgressKey = undefined;
  }
  if (
    matchingDbProgress?.inFlightIntent ||
    matchingDbProgress?.ambiguousDelivery
  ) {
    return { roomChanged: false, safeToContinue: false };
  }
  return { roomChanged: false, safeToContinue: true };
}

/**
 * Supervisor-level cross-runner ledger of pending `inFlightIntent` revocations
 * (confirmed 0 physical POSTs) and post-2xx clean checkpoints whose TeamHub
 * writes encountered transient errors (e.g. HTTP 503). Survives runner
 * pause/stop/rebuild, flushes under bounded retries on retirement/shutdown,
 * strictly enforces original `expected_outbound_intent_id` CAS, and halts all
 * writes immediately on HTTP 409 in favor of authoritative TeamHub read-back.
 */
export class OutboundIntentRecoveryLedger {
  readonly #byBinding = new Map<
    string,
    Map<string, PendingOutboundIntentSettlement>
  >();
  readonly #inFlightFlushes = new Map<string, Promise<void>>();
  readonly #defaultRetryBaseMs: number;

  constructor(options?: { readonly retryBaseMs?: number }) {
    this.#defaultRetryBaseMs = Math.max(
      1,
      options?.retryBaseMs ?? DEFAULT_FLUSH_RETRY_BASE_MS,
    );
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
    };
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
    readonly intentId: string;
    readonly roomId: string;
    readonly roomSeq: number;
    readonly roomEpoch: number | undefined;
  }): void {
    const bindingId = params.bindingId.trim();
    const intentId = params.intentId.trim();
    if (!bindingId || !intentId) return;
    let perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) {
      perBinding = new Map();
      this.#byBinding.set(bindingId, perBinding);
      this.#trimBindingsLru();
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
    perBinding.set(intentId, {
      kind: existing?.kind ?? "zero_post_revoke",
      state: "needs_readback",
      bindingId,
      intentId,
      roomId: params.roomId,
      roomSeq: params.roomSeq,
      roomEpoch: params.roomEpoch,
      confirmedProgress: placeholderProgress,
    });
  }

  clearIntent(bindingId: string, intentId: string): void {
    const perBinding = this.#byBinding.get(bindingId);
    if (!perBinding) return;
    perBinding.delete(intentId);
    if (perBinding.size === 0) {
      this.#byBinding.delete(bindingId);
    }
  }

  clearBinding(bindingId: string): void {
    this.#byBinding.delete(bindingId);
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
    const entries = this.getPendingForBinding(bindingId).filter(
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
   * reconcile so active runners settle through `settlePendingForRunner`).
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
   * authoritatively reconciled as safe to continue.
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
      return false;
    }
    const entries = this.getPendingForBinding(bindingId);
    if (entries.length === 0) {
      return true;
    }

    for (const entry of entries) {
      if (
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
            if (Number.isFinite(untilMs) && untilMs > Date.now()) {
              deps.scheduleRetry?.(Math.max(untilMs - Date.now(), 250));
              return false;
            }
          }
          continue;
        }
        if (outcome.reason === "not_found") {
          this.clearBinding(bindingId);
          deps.reconcileBestEffort?.();
          return false;
        }
        if (outcome.reason === "uncertain") {
          deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
          return false;
        }
        // 409 conflict (or 400 invalid): stop ALL writes immediately and
        // transition to authoritative read-back reconciliation.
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

      // `needs_readback`: zero further writes; verify authoritative DB state.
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
        deps.reconcileBestEffort?.();
        return false;
      }
      this.clearIntent(bindingId, entry.intentId);
      const applied = applyAuthoritativeBindingReadback(
        runner,
        readRes.binding,
      );
      if (applied.roomChanged) {
        deps.reconcileBestEffort?.();
        return false;
      }
      if (!applied.safeToContinue) {
        deps.reconcileBestEffort?.();
        return false;
      }
    }

    return !this.hasPendingForBinding(bindingId);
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
 * authoritative binding snapshot.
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
  if (conflict.intentId) {
    deps.intentLedger?.markConflictNeedsReadback({
      bindingId: runner.bindingId,
      intentId: conflict.intentId,
      roomId: conflict.roomId,
      roomSeq: conflict.roomSeq,
      roomEpoch: conflict.roomEpoch,
    });
  }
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
    if (conflict.intentId) {
      deps.intentLedger?.clearIntent(runner.bindingId, conflict.intentId);
    }
    const applied = applyAuthoritativeBindingReadback(runner, readRes.binding);
    if (applied.roomChanged || !applied.safeToContinue) {
      deps.reconcileBestEffort?.();
    }
    return;
  }
  if (readRes.status === "missing") {
    if (conflict.intentId) {
      deps.intentLedger?.clearIntent(runner.bindingId, conflict.intentId);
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
    return;
  }
  if (
    runner.outboundProgress?.checkpointPersistPending &&
    (!conflict.intentId ||
      runner.outboundProgress.pendingCheckpointIntentId === conflict.intentId)
  ) {
    runner.outboundProgress = stripTransientOutboundProgressFields(
      runner.outboundProgress,
    );
  }
  deps.scheduleRetry?.(LEDGER_RETRY_DELAY_MS);
}
