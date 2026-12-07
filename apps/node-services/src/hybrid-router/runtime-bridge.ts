import { managedPiModelSource } from "@linger/service-kit/local-pi-model";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import { isModelCallKind, type RunKind } from "../model-tasks.js";
import type { ModelCallUsageReport } from "../runtime-model-call.js";
import {
  hasNonZeroUsageCounts,
  normalizeCompactionResultToRunUsage,
  normalizeModelInvokeUsageToRunUsage,
  type SessionCompactUsageReport,
  type UsageLocalRuntimeType,
  type UsageTotalsEntry,
} from "../usage-totals.js";
import { resolveHybridTaskKind, type HybridTaskRouter } from "./router.js";
import type { SavingsLedger } from "./savings-ledger.js";
import {
  hasAsciiControlChars,
  isDangerousKey,
  sanitizeRouterErrorMessage,
  type HybridTaskKind,
  type TokenUsageRecord,
} from "./types.js";

const DEFAULT_MAX_PENDING_RECORDS = 512;
const MAX_MODEL_ID_LENGTH = 128;
const MAX_REPORTED_MODEL_BYTES = 2 * 1024 ** 4; // 2 TiB upper sanity bound

const DIRECT_LOCAL_MODEL_PREFIXES = [
  "omlx/",
  "omlx:",
  "local/",
  "local:",
] as const;

export interface LocalRuntimeAvailabilitySnapshot {
  readonly localModelAvailable: boolean;
  readonly memoryArbiterYielded: boolean;
  readonly effectiveLocalAvailable: boolean;
  readonly privacyAirlockEnabled: boolean;
  readonly activeLocalModelId: string | null;
  readonly activeLocalModelBytes: number;
  readonly updatedAt: string;
}

export interface LocalRuntimeAvailabilityPatch {
  readonly localModelAvailable?: boolean;
  readonly memoryArbiterYielded?: boolean;
  readonly privacyAirlockEnabled?: boolean;
  readonly activeLocalModelId?: string | null;
  readonly activeLocalModelBytes?: number | null;
}

export interface RunOperationUsageInput {
  readonly runtimeType: UsageLocalRuntimeType;
  readonly runKind?: RunKind;
  readonly effort?: "none" | "low" | "medium" | "high";
  readonly usage?: readonly Record<string, unknown>[];
}

export interface HybridRouterRuntimeBridgeOptions {
  readonly router: HybridTaskRouter;
  readonly ledger: SavingsLedger;
  readonly logger?: JsonLogger;
  readonly now?: () => number;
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
): "local" | "cloud" {
  const normalized = (model ?? "").trim().toLowerCase();
  if (normalized.length > 0) {
    const piSource = managedPiModelSource(normalized);
    if (piSource === "byok") {
      return "cloud";
    }
    if (piSource === "local") {
      return "local";
    }
    if (
      DIRECT_LOCAL_MODEL_PREFIXES.some((prefix) =>
        normalized.startsWith(prefix),
      )
    ) {
      return "local";
    }
  }
  if (
    runtimeType === "codex" ||
    runtimeType === "claude" ||
    runtimeType === "antigravity" ||
    runtimeType === "gemini"
  ) {
    return "cloud";
  }
  return "cloud";
}

function readNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.floor(value));
}

function parseRawRunUsageEntry(
  raw: Record<string, unknown>,
  fallbackRuntime: UsageLocalRuntimeType,
): UsageTotalsEntry | null {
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
    !hasAsciiControlChars(modelRaw)
      ? modelRaw
      : fallbackRuntime;
  return {
    provider: "unknown",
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
  readonly entry: UsageTotalsEntry;
  readonly timestamp: number;
}): TokenUsageRecord | null {
  const totalInputTokens =
    params.entry.input + params.entry.cache_read + params.entry.cache_write;
  const outputTokens = params.entry.output;
  if (totalInputTokens <= 0 && outputTokens <= 0) {
    return null;
  }
  const executedOn = classifyExecutionTarget(
    params.runtimeType,
    params.entry.model,
  );
  return {
    taskKind: params.taskKind,
    executedOn,
    inputTokens: totalInputTokens,
    outputTokens,
    ...(params.entry.cache_read > 0
      ? { cachedInputTokens: params.entry.cache_read }
      : {}),
    ...(executedOn === "local" ? { localModelId: params.entry.model } : {}),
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
 * Daemon memory-arbiter availability signals to HybridTaskRouter and SavingsLedger.
 */
export class HybridRouterRuntimeBridge {
  readonly #router: HybridTaskRouter;
  readonly #ledger: SavingsLedger;
  readonly #logger: JsonLogger;
  readonly #now: () => number;
  readonly #maxPendingRecords: number;
  readonly #onAvailabilityChange?: (
    snapshot: LocalRuntimeAvailabilitySnapshot,
  ) => void;

  #localModelAvailable: boolean;
  #memoryArbiterYielded = false;
  #privacyAirlockEnabled: boolean;
  #activeLocalModelId: string | null = null;
  #activeLocalModelBytes = 0;
  #updatedAt: string;
  #pendingCount = 0;
  #droppedCount = 0;
  #recordQueue: Promise<void> = Promise.resolve();

  constructor(options: HybridRouterRuntimeBridgeOptions) {
    this.#router = options.router;
    this.#ledger = options.ledger;
    this.#logger =
      options.logger ??
      createJsonLogger({ service: "node-services" }).child({
        role: "hybrid-router",
        component: "runtime-bridge",
      });
    this.#now = options.now ?? Date.now;
    this.#maxPendingRecords =
      options.maxPendingRecords !== undefined &&
      Number.isFinite(options.maxPendingRecords)
        ? Math.max(1, Math.min(8_192, Math.trunc(options.maxPendingRecords)))
        : DEFAULT_MAX_PENDING_RECORDS;
    this.#onAvailabilityChange = options.onAvailabilityChange;

    const initialConfig = this.#router.getConfig();
    this.#localModelAvailable = initialConfig.localModelAvailable;
    this.#privacyAirlockEnabled = initialConfig.privacyAirlockEnabled;
    this.#updatedAt = new Date(this.#now()).toISOString();
  }

  get droppedRecords(): number {
    return this.#droppedCount;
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

  /**
   * Synchronizes local engine / MemoryArbiter availability into HybridTaskRouter.
   * When `memoryArbiterYielded` is true (e.g. mflux/Wan2.1 soft-yield or exclusive
   * lease on 24 GB Mac), effective local availability immediately flips false so
   * interactive tasks fail over to cloud with Airlock instead of stalling.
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
    this.#activeLocalModelId = nextModelId;
    this.#activeLocalModelBytes = nextModelBytes;
    if (patch.localModelAvailable !== undefined) {
      this.#localModelAvailable = Boolean(patch.localModelAvailable);
    }
    if (patch.memoryArbiterYielded !== undefined) {
      this.#memoryArbiterYielded = Boolean(patch.memoryArbiterYielded);
    }
    if (patch.privacyAirlockEnabled !== undefined) {
      this.#privacyAirlockEnabled = Boolean(patch.privacyAirlockEnabled);
      this.#router.setPrivacyAirlockEnabled(this.#privacyAirlockEnabled);
    }

    const effectiveLocal =
      this.#localModelAvailable && !this.#memoryArbiterYielded;
    this.#router.setLocalModelAvailable(effectiveLocal);
    this.#updatedAt = new Date(this.#now()).toISOString();

    const snapshot = this.getAvailability();
    this.#logger.log("info", "hybrid_router.availability_updated", {
      local_model_available: snapshot.localModelAvailable,
      memory_arbiter_yielded: snapshot.memoryArbiterYielded,
      effective_local_available: snapshot.effectiveLocalAvailable,
      privacy_airlock_enabled: snapshot.privacyAirlockEnabled,
      active_local_model_id: snapshot.activeLocalModelId,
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
      if (record) {
        this.#enqueueRecord(record);
      }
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
        if (record) {
          this.#enqueueRecord(record);
        }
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
        if (record) {
          this.#enqueueRecord(record);
        }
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
