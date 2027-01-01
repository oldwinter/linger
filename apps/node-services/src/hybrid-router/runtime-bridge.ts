import { isRecord } from "@linger/service-kit";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import { isModelCallKind, type RunKind } from "../model-tasks.js";
import type { ModelCallUsageReport } from "../runtime-model-call-teamhub.js";
import {
  hasNonZeroUsageCounts,
  normalizeCompactionResultToRunUsage,
  normalizeModelInvokeUsageToRunUsage,
  type SessionCompactUsageReport,
  type UsageLocalRuntimeType,
  type UsageTotalsEntry,
} from "../usage-totals.js";
import {
  AvailabilityOrderingGuard,
  DEFAULT_YIELD_LEASE_TTL_MS,
  enforceMonotonicPrivacyPosture,
  eventToAvailabilityPatch,
  parseAvailabilityPushEvent,
  resolvePrivacyModePair,
  type AvailabilityEventApplyResult,
  type AvailabilityEventListener,
  type AvailabilityEventSource,
  type AvailabilityOrderingSnapshot,
  type AvailabilityPushEventInput,
  type LocalRuntimeAvailabilityPatch,
  type LocalRuntimeAvailabilitySnapshot,
  type PrivacyAirlockRoutingMode,
} from "./availability-events.js";
import {
  assertOptionalBooleanField,
  classifyExecutionTargetHardened,
  saturatingAddSafeInt,
} from "./hardening-lingerx.js";
import type { SavingsLedger } from "./savings-ledger.js";
import {
  evaluateTaskTierPolicy,
  type TaskTierPolicyRequestInput,
  type TaskTierRoutingDecision,
} from "./task-tier-policy.js";
import {
  hasAsciiControlChars,
  isDangerousKey,
  resolveHybridTaskKind,
  sanitizeLogIdentifier,
  sanitizeRouterErrorMessage,
  type HybridReasoningEffort,
  type HybridTaskKind,
  type TokenUsageRecord,
} from "./types.js";

export type {
  LocalRuntimeAvailabilityPatch,
  LocalRuntimeAvailabilitySnapshot,
} from "./availability-events.js";

const DEFAULT_MAX_PENDING_RECORDS = 512;
const MAX_MODEL_ID_LENGTH = 128;
const MAX_REPORTED_MODEL_BYTES = 2 * 1024 ** 4; // 2 TiB upper sanity bound

export interface LocalRuntimePrivacyPosture {
  readonly privacyAirlockEnabled: boolean;
  readonly privacyAirlockMode: PrivacyAirlockRoutingMode;
  readonly airGapped: boolean;
}

export interface RunOperationUsageInput {
  readonly runtimeType: UsageLocalRuntimeType;
  readonly runKind?: RunKind;
  readonly effort?: HybridReasoningEffort;
  readonly usage?: readonly Record<string, unknown>[];
}

export interface ReconcilePolledAvailabilityParams {
  readonly localModelAvailable: boolean;
  readonly activeLocalModelId: string | null;
  readonly activeLocalModelBytes: number;
  readonly probedMemoryArbiterYielded?: boolean;
  readonly pollStartedArbiterGeneration: number;
  readonly pollStartedLocalGeneration: number;
  readonly pollStartedAtMs: number;
  readonly observedAtMs?: number;
  readonly pollStartedMonotonicMs?: number;
  readonly observedMonotonicMs?: number;
  readonly hasSyncedOnce: boolean;
  readonly writeAvailability?: (
    patch: LocalRuntimeAvailabilityPatch,
  ) => LocalRuntimeAvailabilitySnapshot;
}

export interface HybridRouterRuntimeBridgeOptions {
  readonly ledger: SavingsLedger;
  readonly localModelAvailable?: boolean;
  readonly privacyAirlockEnabled?: boolean;
  readonly privacyAirlockMode?: PrivacyAirlockRoutingMode;
  readonly airGapped?: boolean;
  readonly defaultYieldLeaseTtlMs?: number;
  readonly logger?: JsonLogger;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  /** Hard bound on queued fire-and-forget ledger writes under burst load (default 512). */
  readonly maxPendingRecords?: number;
  /** Optional listener invoked when live local model availability or memory changes. */
  readonly onAvailabilityChange?: (
    snapshot: LocalRuntimeAvailabilitySnapshot,
  ) => void;
}

/**
 * Classifies whether a model invocation executed locally on the user's host
 * (e.g. Pi managed local library / oMLX) or on a remote cloud provider (BYOK
 * or cloud subscription runtimes).
 */
export function classifyExecutionTarget(
  runtimeType: UsageLocalRuntimeType,
  model?: string,
  provider?: string,
): "local" | "cloud" {
  return classifyExecutionTargetHardened(runtimeType, model, provider);
}

function readNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

type BridgeUsageEntry = Omit<UsageTotalsEntry, "provider"> & {
  readonly provider: string;
};

function parseRawRunUsageEntry(
  raw: unknown,
  fallbackRuntime: UsageLocalRuntimeType,
): BridgeUsageEntry | null {
  if (!isRecord(raw)) return null;
  const input = readNonNegativeInt(raw.input);
  const cacheRead = readNonNegativeInt(raw.cache_read);
  const cacheWrite = readNonNegativeInt(raw.cache_write);
  const output = readNonNegativeInt(raw.output);
  if (input === 0 && cacheRead === 0 && cacheWrite === 0 && output === 0) {
    return null;
  }
  const modelRaw = typeof raw.model === "string" ? raw.model.trim() : "";
  const model =
    modelRaw.length > 0 &&
    modelRaw.length <= MAX_MODEL_ID_LENGTH &&
    !hasAsciiControlChars(modelRaw) &&
    !isDangerousKey(modelRaw)
      ? modelRaw
      : fallbackRuntime;
  let provider = "unknown";
  if (raw.provider !== undefined) {
    const providerRaw =
      typeof raw.provider === "string" ? raw.provider.trim() : "";
    if (
      providerRaw.length > 0 &&
      providerRaw.length <= MAX_MODEL_ID_LENGTH &&
      !hasAsciiControlChars(providerRaw) &&
      !isDangerousKey(providerRaw)
    ) {
      provider = providerRaw;
    } else if (providerRaw.length > 0 || typeof raw.provider !== "string") {
      provider = "cloud";
    }
  }
  return {
    provider,
    model,
    input,
    cache_read: cacheRead,
    cache_write: cacheWrite,
    output,
  };
}

function toTokenUsageRecord(params: {
  readonly taskKind: HybridTaskKind;
  readonly runtimeType: UsageLocalRuntimeType;
  readonly entry: BridgeUsageEntry;
  readonly timestamp: number;
}): TokenUsageRecord | null {
  const totalInputTokens = saturatingAddSafeInt(
    saturatingAddSafeInt(params.entry.input, params.entry.cache_read),
    params.entry.cache_write,
  );
  const outputTokens = params.entry.output;
  if (totalInputTokens <= 0 && outputTokens <= 0) return null;
  const executedOn = classifyExecutionTarget(
    params.runtimeType,
    params.entry.model,
    params.entry.provider,
  );
  return {
    taskKind: params.taskKind,
    executedOn,
    inputTokens: totalInputTokens,
    outputTokens,
    ...(params.entry.cache_read > 0
      ? { cachedInputTokens: params.entry.cache_read }
      : {}),
    ...(params.entry.cache_write > 0
      ? { cacheWriteTokens: params.entry.cache_write }
      : {}),
    ...(executedOn === "local"
      ? { localModelId: params.entry.model }
      : params.entry.model
        ? { referenceCloudModelId: params.entry.model }
        : {}),
    timestamp: params.timestamp,
  };
}

function resolveTaskKindFromModelCallKind(rawKind: string): HybridTaskKind {
  const trimmed = rawKind.trim();
  if (trimmed === "title" || trimmed === "title_generation") {
    return "title_generation";
  }
  if (isModelCallKind(trimmed)) {
    return resolveHybridTaskKind({ modelCallKind: trimmed });
  }
  return "background_memory";
}

function sanitizeOptionalModelId(
  raw: string | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_MODEL_ID_LENGTH ||
    hasAsciiControlChars(trimmed) ||
    isDangerousKey(trimmed)
  ) {
    throw new Error("activeLocalModelId must be a valid model identifier");
  }
  return trimmed;
}

/**
 * Fail-safe runtime bridge connecting live Node Services model execution and
 * oMLX / MemoryArbiter availability signals to SavingsLedger and listeners.
 */
export class HybridRouterRuntimeBridge {
  readonly #ledger: SavingsLedger;
  readonly #logger: JsonLogger;
  readonly #now: () => number;
  readonly #monotonicNow?: () => number;
  readonly #maxPendingRecords: number;
  readonly #ordering: AvailabilityOrderingGuard;
  readonly #eventListeners = new Set<AvailabilityEventListener>();
  readonly #onAvailabilityChange?: (
    snapshot: LocalRuntimeAvailabilitySnapshot,
  ) => void;

  #localModelAvailable: boolean;
  #memoryArbiterYielded = false;
  #privacyAirlockEnabled: boolean;
  #privacyAirlockMode: PrivacyAirlockRoutingMode;
  #airGapped: boolean;
  #activeLocalModelId: string | null = null;
  #activeLocalModelBytes = 0;
  #updatedAt: string;
  #suppressDirectOrderingHook = false;
  #pendingCount = 0;
  #droppedCount = 0;
  #recordQueue: Promise<void> = Promise.resolve();

  constructor(options: HybridRouterRuntimeBridgeOptions) {
    this.#ledger = options.ledger;
    this.#logger =
      options.logger ??
      createJsonLogger({ service: "node-services" }).child({
        role: "hybrid-router",
        component: "runtime-bridge",
      });
    this.#now = options.now ?? Date.now;
    this.#monotonicNow =
      options.monotonicNow ??
      (options.now === undefined ? () => performance.now() : undefined);
    this.#maxPendingRecords =
      options.maxPendingRecords !== undefined &&
      Number.isFinite(options.maxPendingRecords)
        ? Math.max(1, Math.min(8_192, Math.trunc(options.maxPendingRecords)))
        : DEFAULT_MAX_PENDING_RECORDS;
    this.#ordering = new AvailabilityOrderingGuard({
      defaultYieldLeaseTtlMs:
        options.defaultYieldLeaseTtlMs ?? DEFAULT_YIELD_LEASE_TTL_MS,
      ...(this.#monotonicNow ? { monotonicNow: this.#monotonicNow } : {}),
    });
    this.#onAvailabilityChange = options.onAvailabilityChange;

    this.#localModelAvailable =
      assertOptionalBooleanField(
        options.localModelAvailable,
        "localModelAvailable",
      ) ?? true;
    const initialEnabled =
      assertOptionalBooleanField(
        options.privacyAirlockEnabled,
        "privacyAirlockEnabled",
      ) ?? true;
    const initialPrivacy = resolvePrivacyModePair(
      initialEnabled,
      initialEnabled ? "standard" : "off",
      initialEnabled,
      options.privacyAirlockMode,
    );
    this.#privacyAirlockMode = initialPrivacy.mode;
    this.#privacyAirlockEnabled = initialPrivacy.enabled;
    this.#airGapped =
      assertOptionalBooleanField(options.airGapped, "airGapped") ?? false;
    this.#updatedAt = new Date(this.#now()).toISOString();
  }

  get droppedRecords(): number {
    return this.#droppedCount;
  }

  nowMs(): number {
    return this.#now();
  }

  monotonicNowMs(): number | undefined {
    return this.#monotonicNow?.();
  }

  getAvailabilityOrdering(): AvailabilityOrderingSnapshot {
    return this.#ordering.getSnapshot();
  }

  getPrivacyPosture(): LocalRuntimePrivacyPosture {
    return {
      privacyAirlockEnabled: this.#privacyAirlockEnabled,
      privacyAirlockMode: this.#privacyAirlockMode,
      airGapped: this.#airGapped,
    };
  }

  getAvailability(): LocalRuntimeAvailabilitySnapshot {
    const effectiveLocalAvailable =
      this.#localModelAvailable && !this.#memoryArbiterYielded;
    return {
      localModelAvailable: this.#localModelAvailable,
      memoryArbiterYielded: this.#memoryArbiterYielded,
      effectiveLocalAvailable,
      privacyAirlockEnabled: this.#privacyAirlockEnabled,
      activeLocalModelId: this.#activeLocalModelId,
      activeLocalModelBytes: this.#activeLocalModelBytes,
      updatedAt: this.#updatedAt,
    };
  }

  /** Subscribes an in-process listener to availability push transitions. */
  onAvailabilityEvent(listener: AvailabilityEventListener): () => void {
    this.#eventListeners.add(listener);
    return () => {
      this.#eventListeners.delete(listener);
    };
  }

  /**
   * Publishes an event-driven MemoryArbiter / availability push transition
   * (`<1ms` in-process propagation) guarded by monotonic sequence/timestamp/generation.
   */
  publishAvailabilityEvent(
    rawInput: AvailabilityPushEventInput,
    source: AvailabilityEventSource = "in_process",
  ): AvailabilityEventApplyResult {
    const parsed = parseAvailabilityPushEvent(rawInput);
    if (!parsed.ok) {
      throw new Error(parsed.message);
    }
    const event = parsed.event;
    const nowMs = this.#now();
    const verdict = this.#ordering.acceptEvent(event, nowMs);
    if (!verdict.accept) {
      const staleResult: AvailabilityEventApplyResult = {
        applied: false,
        source,
        staleReason: verdict.staleReason,
        event,
        ordering: this.#ordering.getSnapshot(),
        availability: this.getAvailability(),
      };
      this.#notifyEventListeners(staleResult);
      return staleResult;
    }

    this.#suppressDirectOrderingHook = true;
    let snapshot: LocalRuntimeAvailabilitySnapshot;
    try {
      // Push telemetry events enforce a monotonic host security floor: they may
      // tighten posture, never weaken host airGapped or privacyAirlockMode.
      snapshot = this.updateAvailability(
        eventToAvailabilityPatch(event, this.getPrivacyPosture()),
      );
    } finally {
      this.#suppressDirectOrderingHook = false;
    }

    const appliedResult: AvailabilityEventApplyResult = {
      applied: true,
      source,
      event,
      ordering: this.#ordering.getSnapshot(),
      availability: snapshot,
    };
    this.#notifyEventListeners(appliedResult);
    return appliedResult;
  }

  /**
   * Reconciles a periodic oMLX / daemon poll snapshot without overwriting newer
   * pushed `memoryArbiterYielded` events, while expiring stale yield leases.
   */
  reconcilePolledAvailability(
    params: ReconcilePolledAvailabilityParams,
  ): LocalRuntimeAvailabilitySnapshot {
    const nowMs = params.observedAtMs ?? this.#now();
    const evaluation = this.#ordering.evaluatePoll({
      pollStartedArbiterGeneration: params.pollStartedArbiterGeneration,
      pollStartedLocalGeneration: params.pollStartedLocalGeneration,
      pollStartedAtMs: params.pollStartedAtMs,
      nowMs,
      ...(params.pollStartedMonotonicMs !== undefined
        ? { pollStartedMonotonicMs: params.pollStartedMonotonicMs }
        : {}),
      ...(params.observedMonotonicMs !== undefined
        ? { monotonicNowMs: params.observedMonotonicMs }
        : {}),
      currentMemoryArbiterYielded: this.#memoryArbiterYielded,
      probedLocalModelAvailable: params.localModelAvailable,
      ...(params.probedMemoryArbiterYielded !== undefined
        ? { probedMemoryArbiterYielded: params.probedMemoryArbiterYielded }
        : {}),
    });

    const current = this.getAvailability();
    const patch: LocalRuntimeAvailabilityPatch = {
      ...(evaluation.allowLocalModelUpdate
        ? {
            localModelAvailable: params.localModelAvailable,
            activeLocalModelId: params.activeLocalModelId,
            activeLocalModelBytes: params.activeLocalModelBytes,
          }
        : {}),
      ...(evaluation.nextMemoryArbiterYielded !== undefined
        ? { memoryArbiterYielded: evaluation.nextMemoryArbiterYielded }
        : {}),
    };

    const localChanged =
      evaluation.allowLocalModelUpdate &&
      (!params.hasSyncedOnce ||
        current.localModelAvailable !== params.localModelAvailable ||
        current.activeLocalModelId !== params.activeLocalModelId ||
        current.activeLocalModelBytes !== params.activeLocalModelBytes);
    const arbiterChanged =
      evaluation.nextMemoryArbiterYielded !== undefined &&
      current.memoryArbiterYielded !== evaluation.nextMemoryArbiterYielded;

    if (!localChanged && !arbiterChanged) {
      return current;
    }

    const write =
      params.writeAvailability ??
      ((nextPatch) => this.updateAvailability(nextPatch));
    this.#suppressDirectOrderingHook = true;
    try {
      return write(patch);
    } finally {
      this.#suppressDirectOrderingHook = false;
    }
  }

  /**
   * Evaluates deterministic task-tier routing against live runtime availability
   * and Privacy Airlock / Air-Gapped Mode posture.
   */
  decideTaskTierRoute(
    input: TaskTierPolicyRequestInput,
  ): TaskTierRoutingDecision {
    const availability = this.getAvailability();
    const effectivePrivacy = enforceMonotonicPrivacyPosture(
      this.getPrivacyPosture(),
      input,
    );
    return evaluateTaskTierPolicy({
      ...input,
      localModelAvailable: availability.localModelAvailable,
      memoryArbiterYielded: availability.memoryArbiterYielded,
      activeLocalModelId: availability.activeLocalModelId,
      privacyAirlockEnabled: effectivePrivacy.privacyAirlockEnabled,
      privacyAirlockMode: effectivePrivacy.privacyAirlockMode,
      airGapped: effectivePrivacy.airGapped,
    });
  }

  /**
   * Updates live local oMLX / MemoryArbiter availability and notifies listeners
   * (such as the 24 GB Local Arena memory guard).
   */
  updateAvailability(
    patch: LocalRuntimeAvailabilityPatch,
  ): LocalRuntimeAvailabilitySnapshot {
    const nextModelId =
      patch.activeLocalModelId !== undefined
        ? sanitizeOptionalModelId(patch.activeLocalModelId)
        : this.#activeLocalModelId;
    let nextModelBytes = this.#activeLocalModelBytes;
    if (patch.activeLocalModelBytes !== undefined) {
      if (patch.activeLocalModelBytes === null) {
        nextModelBytes = 0;
      } else if (
        typeof patch.activeLocalModelBytes !== "number" ||
        !Number.isFinite(patch.activeLocalModelBytes) ||
        patch.activeLocalModelBytes < 0 ||
        patch.activeLocalModelBytes > MAX_REPORTED_MODEL_BYTES
      ) {
        throw new Error(
          "activeLocalModelBytes must be a finite non-negative byte count",
        );
      } else {
        nextModelBytes = Math.floor(patch.activeLocalModelBytes);
      }
    }
    const nextLocalAvailable = assertOptionalBooleanField(
      patch.localModelAvailable,
      "localModelAvailable",
    );
    const nextMemoryArbiterYielded = assertOptionalBooleanField(
      patch.memoryArbiterYielded,
      "memoryArbiterYielded",
    );
    const nextPrivacyAirlockEnabled = assertOptionalBooleanField(
      patch.privacyAirlockEnabled,
      "privacyAirlockEnabled",
    );
    const nextAirGapped = assertOptionalBooleanField(
      patch.airGapped,
      "airGapped",
    );
    const nextPrivacy = resolvePrivacyModePair(
      this.#privacyAirlockEnabled,
      this.#privacyAirlockMode,
      nextPrivacyAirlockEnabled,
      patch.privacyAirlockMode,
    );

    this.#activeLocalModelId = nextModelId;
    this.#activeLocalModelBytes = nextModelBytes;
    if (nextLocalAvailable !== undefined) {
      this.#localModelAvailable = nextLocalAvailable;
    }
    if (nextMemoryArbiterYielded !== undefined) {
      this.#memoryArbiterYielded = nextMemoryArbiterYielded;
    }
    this.#privacyAirlockEnabled = nextPrivacy.enabled;
    this.#privacyAirlockMode = nextPrivacy.mode;
    if (nextAirGapped !== undefined) {
      this.#airGapped = nextAirGapped;
    }
    if (!this.#suppressDirectOrderingHook) {
      this.#ordering.recordDirectUpdate(patch);
    }

    this.#updatedAt = new Date(this.#now()).toISOString();

    const snapshot = this.getAvailability();
    this.#logger.log("info", "hybrid_router.availability_updated", {
      local_model_available: snapshot.localModelAvailable,
      memory_arbiter_yielded: snapshot.memoryArbiterYielded,
      effective_local_available: snapshot.effectiveLocalAvailable,
      privacy_airlock_enabled: snapshot.privacyAirlockEnabled,
      active_local_model_id: snapshot.activeLocalModelId
        ? sanitizeLogIdentifier(snapshot.activeLocalModelId)
        : null,
      active_local_model_bytes: snapshot.activeLocalModelBytes,
    });
    try {
      this.#onAvailabilityChange?.(snapshot);
    } catch (error) {
      this.#logger.log("warn", "hybrid_router.availability_listener_failed", {
        error: sanitizeRouterErrorMessage(error),
      });
    }
    return snapshot;
  }

  /** Records one live `ModelInvoked` usage report (skips zero-token calls). */
  recordModelInvokeUsage(report: ModelCallUsageReport): void {
    try {
      const entry = normalizeModelInvokeUsageToRunUsage(
        report.runtimeType,
        report.model,
        report.usage,
      );
      if (!hasNonZeroUsageCounts(entry)) return;
      const record = toTokenUsageRecord({
        taskKind: resolveTaskKindFromModelCallKind(report.kind),
        runtimeType: report.runtimeType,
        entry,
        timestamp: this.#now(),
      });
      if (record) this.#enqueueRecord(record);
    } catch (error) {
      this.#logger.log("warn", "hybrid_router.usage_record_skipped", {
        source: "model_invoke",
        error: sanitizeRouterErrorMessage(error),
      });
    }
  }

  /** Records one live session-compaction usage report under `background_memory`. */
  recordSessionCompactUsage(report: SessionCompactUsageReport): void {
    try {
      const entries = normalizeCompactionResultToRunUsage(
        report.runtimeType,
        undefined,
        report,
      );
      const now = this.#now();
      for (const entry of entries) {
        if (!hasNonZeroUsageCounts(entry)) continue;
        const record = toTokenUsageRecord({
          taskKind: "background_memory",
          runtimeType: report.runtimeType,
          entry,
          timestamp: now,
        });
        if (record) this.#enqueueRecord(record);
      }
    } catch (error) {
      this.#logger.log("warn", "hybrid_router.usage_record_skipped", {
        source: "session_compact",
        error: sanitizeRouterErrorMessage(error),
      });
    }
  }

  /** Records live Run operation token usage entries (skips zero-token rows). */
  recordRunOperationUsage(input: RunOperationUsageInput): void {
    if (!input.usage || input.usage.length === 0) return;
    try {
      const taskKind = resolveHybridTaskKind({
        runKind: input.runKind ?? "chat",
        ...(input.effort ? { effort: input.effort } : {}),
      });
      const now = this.#now();
      for (const rawEntry of input.usage) {
        const entry = parseRawRunUsageEntry(rawEntry, input.runtimeType);
        if (!entry) continue;
        const record = toTokenUsageRecord({
          taskKind,
          runtimeType: input.runtimeType,
          entry,
          timestamp: now,
        });
        if (record) this.#enqueueRecord(record);
      }
    } catch (error) {
      this.#logger.log("warn", "hybrid_router.usage_record_skipped", {
        source: "run_operation",
        error: sanitizeRouterErrorMessage(error),
      });
    }
  }

  /** Drains all currently queued ledger writes. */
  async flush(): Promise<void> {
    await this.#recordQueue;
  }

  #notifyEventListeners(result: AvailabilityEventApplyResult): void {
    for (const listener of [...this.#eventListeners]) {
      try {
        listener(result);
      } catch (error) {
        this.#logger.log(
          "warn",
          "hybrid_router.availability_event_listener_failed",
          {
            error: sanitizeRouterErrorMessage(error),
          },
        );
      }
    }
  }

  #enqueueRecord(record: TokenUsageRecord): void {
    if (this.#pendingCount >= this.#maxPendingRecords) {
      this.#droppedCount += 1;
      if (this.#droppedCount === 1 || this.#droppedCount % 100 === 0) {
        this.#logger.log("warn", "hybrid_router.usage_queue_saturated", {
          max_pending_records: this.#maxPendingRecords,
          dropped_total: this.#droppedCount,
        });
      }
      return;
    }
    this.#pendingCount += 1;
    this.#recordQueue = this.#recordQueue
      .then(async () => {
        await this.#ledger.record(record);
      })
      .catch((error: unknown) => {
        this.#logger.log("warn", "hybrid_router.savings_ledger_write_failed", {
          task_kind: record.taskKind,
          executed_on: record.executedOn,
          error: sanitizeRouterErrorMessage(error),
        });
      })
      .finally(() => {
        this.#pendingCount = Math.max(0, this.#pendingCount - 1);
      });
  }
}

export function createHybridRouterRuntimeBridge(
  options: HybridRouterRuntimeBridgeOptions,
): HybridRouterRuntimeBridge {
  return new HybridRouterRuntimeBridge(options);
}
