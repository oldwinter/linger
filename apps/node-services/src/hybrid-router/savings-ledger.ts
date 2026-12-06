import { randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { isNodeError, isRecord } from "@linger/service-kit";
import { createJsonLogger, type JsonLogger } from "@linger/service-kit/node";

import {
  hasAsciiControlChars,
  HYBRID_TASK_KINDS,
  isDangerousKey,
  isHybridTaskKind,
  type HybridTaskKind,
  type ModelPricingRate,
  type SavingsCockpitSnapshot,
  type TaskSavingsBreakdown,
  type TokenUsageRecord,
} from "./types.js";

/** Configurable reference cloud pricing table (USD per 1M tokens). */
export const DEFAULT_CLOUD_PRICING_TABLE: Readonly<
  Record<string, ModelPricingRate>
> = {
  "claude-sonnet-4-5": {
    modelId: "claude-sonnet-4-5",
    displayName: "Claude Sonnet 4.5",
    inputUsdPerMillion: 3.0,
    outputUsdPerMillion: 15.0,
    cachedInputUsdPerMillion: 0.3,
  },
  "claude-opus-4-1": {
    modelId: "claude-opus-4-1",
    displayName: "Claude Opus 4.1",
    inputUsdPerMillion: 15.0,
    outputUsdPerMillion: 75.0,
    cachedInputUsdPerMillion: 1.5,
  },
  "gpt-5": {
    modelId: "gpt-5",
    displayName: "GPT-5",
    inputUsdPerMillion: 2.5,
    outputUsdPerMillion: 10.0,
    cachedInputUsdPerMillion: 0.25,
  },
  "gpt-4.1-mini": {
    modelId: "gpt-4.1-mini",
    displayName: "GPT-4.1 Mini",
    inputUsdPerMillion: 0.4,
    outputUsdPerMillion: 1.6,
    cachedInputUsdPerMillion: 0.1,
  },
};

export interface SavingsLedgerOptions {
  /** Absolute or resolved path to persist ledger state atomically. Omit for in-memory only. */
  readonly stateFilePath?: string;
  readonly pricingTable?: Readonly<Record<string, ModelPricingRate>>;
  readonly defaultReferenceModelId?: string;
  /** Maximum UTC monthly buckets retained in memory and on disk (default 36). */
  readonly maxRetainedMonths?: number;
  /** Maximum pricing table entries permitted (default 64). */
  readonly maxPricingModels?: number;
  readonly logger?: JsonLogger;
  readonly now?: () => number;
}

interface MutableTaskCounters {
  localCalls: number;
  cloudCalls: number;
  escalatedCalls: number;
  localInputTokens: number;
  localOutputTokens: number;
  cloudInputTokens: number;
  cloudOutputTokens: number;
  savedUsd: number;
  cloudSpentUsd: number;
}

interface MonthlyBucket {
  tasks: Record<HybridTaskKind, MutableTaskCounters>;
  updatedAt: string;
}

interface PersistedLedgerState {
  readonly version: 1;
  readonly defaultReferenceModelId: string;
  readonly months: Record<string, MonthlyBucket>;
}

const ONE_MILLION = 1_000_000;
const MONTH_KEY_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/u;
const DEFAULT_MAX_RETAINED_MONTHS = 36;
const DEFAULT_MAX_PRICING_MODELS = 64;
const MAX_LEDGER_FILE_BYTES = 4 * 1024 * 1024;
const MAX_MODEL_ID_LENGTH = 128;

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function validateModelId(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_MODEL_ID_LENGTH ||
    hasAsciiControlChars(trimmed) ||
    isDangerousKey(trimmed)
  ) {
    throw new Error(`Invalid ${label}`);
  }
  return trimmed;
}

function validatePricingRate(rate: ModelPricingRate): ModelPricingRate {
  const modelId = validateModelId(rate.modelId, "modelId");
  const displayName = rate.displayName.trim().slice(0, 128) || modelId;
  if (
    !Number.isFinite(rate.inputUsdPerMillion) ||
    rate.inputUsdPerMillion < 0 ||
    !Number.isFinite(rate.outputUsdPerMillion) ||
    rate.outputUsdPerMillion < 0 ||
    (rate.cachedInputUsdPerMillion !== undefined &&
      (!Number.isFinite(rate.cachedInputUsdPerMillion) ||
        rate.cachedInputUsdPerMillion < 0))
  ) {
    throw new Error("Pricing rates must be finite non-negative numbers");
  }
  return {
    modelId,
    displayName,
    inputUsdPerMillion: rate.inputUsdPerMillion,
    outputUsdPerMillion: rate.outputUsdPerMillion,
    ...(rate.cachedInputUsdPerMillion !== undefined
      ? { cachedInputUsdPerMillion: rate.cachedInputUsdPerMillion }
      : {}),
  };
}

/** Computes USD cost for a token usage tuple under the given pricing rate. */
export function computeTokenCostUsd(
  usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedInputTokens?: number;
  },
  rate: ModelPricingRate,
): number {
  const safeInput =
    typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens)
      ? Math.max(0, usage.inputTokens)
      : 0;
  const safeCached =
    typeof usage.cachedInputTokens === "number" &&
    Number.isFinite(usage.cachedInputTokens)
      ? Math.max(0, usage.cachedInputTokens)
      : 0;
  const safeOutput =
    typeof usage.outputTokens === "number" &&
    Number.isFinite(usage.outputTokens)
      ? Math.max(0, usage.outputTokens)
      : 0;
  const inputRate =
    Number.isFinite(rate.inputUsdPerMillion) && rate.inputUsdPerMillion >= 0
      ? rate.inputUsdPerMillion
      : 0;
  const outputRate =
    Number.isFinite(rate.outputUsdPerMillion) && rate.outputUsdPerMillion >= 0
      ? rate.outputUsdPerMillion
      : 0;
  const cachedRate =
    rate.cachedInputUsdPerMillion !== undefined &&
    Number.isFinite(rate.cachedInputUsdPerMillion) &&
    rate.cachedInputUsdPerMillion >= 0
      ? rate.cachedInputUsdPerMillion
      : inputRate * 0.1;

  const cachedInput = Math.min(safeInput, safeCached);
  const uncachedInput = safeInput - cachedInput;

  const usd =
    (uncachedInput / ONE_MILLION) * inputRate +
    (cachedInput / ONE_MILLION) * cachedRate +
    (safeOutput / ONE_MILLION) * outputRate;
  return Number.isFinite(usd) ? roundUsd(usd) : 0;
}

/** Formats a timestamp (epoch ms) into a UTC YYYY-MM month key. */
export function monthKeyFromTimestamp(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    throw new Error("Timestamp must be a finite epoch millisecond value");
  }
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) {
    throw new Error("Timestamp produces an invalid date");
  }
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${String(year).padStart(4, "0")}-${month}`;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function roundSnapshotUsd(value: number): number {
  return Math.round(value * 100) / 100;
}

function roundPct(value: number): number {
  return Math.round(value * 10) / 10;
}

function emptyTaskCounters(): MutableTaskCounters {
  return {
    localCalls: 0,
    cloudCalls: 0,
    escalatedCalls: 0,
    localInputTokens: 0,
    localOutputTokens: 0,
    cloudInputTokens: 0,
    cloudOutputTokens: 0,
    savedUsd: 0,
    cloudSpentUsd: 0,
  };
}

function emptyMonthlyBucket(updatedAt: string): MonthlyBucket {
  const tasks = Object.create(null) as Record<
    HybridTaskKind,
    MutableTaskCounters
  >;
  for (const kind of HYBRID_TASK_KINDS) {
    tasks[kind] = emptyTaskCounters();
  }
  return { tasks, updatedAt };
}

function readNonNegativeNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function parseMonthlyBucket(raw: unknown, fallbackIso: string): MonthlyBucket {
  const bucket = emptyMonthlyBucket(fallbackIso);
  if (!isRecord(raw)) {
    return bucket;
  }
  if (typeof raw.updatedAt === "string" && raw.updatedAt.length > 0) {
    bucket.updatedAt = raw.updatedAt;
  }
  if (!isRecord(raw.tasks)) {
    return bucket;
  }
  for (const [key, entry] of Object.entries(raw.tasks)) {
    if (!isHybridTaskKind(key) || !isRecord(entry)) {
      continue;
    }
    bucket.tasks[key] = {
      localCalls: Math.floor(readNonNegativeNumber(entry.localCalls)),
      cloudCalls: Math.floor(readNonNegativeNumber(entry.cloudCalls)),
      escalatedCalls: Math.floor(readNonNegativeNumber(entry.escalatedCalls)),
      localInputTokens: Math.floor(
        readNonNegativeNumber(entry.localInputTokens),
      ),
      localOutputTokens: Math.floor(
        readNonNegativeNumber(entry.localOutputTokens),
      ),
      cloudInputTokens: Math.floor(
        readNonNegativeNumber(entry.cloudInputTokens),
      ),
      cloudOutputTokens: Math.floor(
        readNonNegativeNumber(entry.cloudOutputTokens),
      ),
      savedUsd: roundUsd(readNonNegativeNumber(entry.savedUsd)),
      cloudSpentUsd: roundUsd(readNonNegativeNumber(entry.cloudSpentUsd)),
    };
  }
  return bucket;
}

/**
 * Maintains bounded per-task-kind and monthly token savings counters for locally
 * offloaded inference, persists atomically to JSON, and produces cockpit summaries.
 */
export class SavingsLedger {
  readonly #stateFilePath: string | undefined;
  readonly #pricingTable = new Map<string, ModelPricingRate>();
  readonly #maxRetainedMonths: number;
  readonly #maxPricingModels: number;
  #defaultReferenceModelId: string;
  readonly #months = new Map<string, MonthlyBucket>();
  readonly #logger: JsonLogger;
  readonly #now: () => number;
  #persistQueue: Promise<void> = Promise.resolve();

  constructor(options: SavingsLedgerOptions = {}) {
    if (options.stateFilePath !== undefined) {
      const trimmedPath = options.stateFilePath.trim();
      if (trimmedPath.length === 0 || hasAsciiControlChars(trimmedPath)) {
        throw new Error("Invalid savings ledger stateFilePath");
      }
      this.#stateFilePath = path.resolve(trimmedPath);
    } else {
      this.#stateFilePath = undefined;
    }
    this.#maxRetainedMonths = clampFiniteInt(
      options.maxRetainedMonths,
      DEFAULT_MAX_RETAINED_MONTHS,
      1,
      240,
    );
    this.#maxPricingModels = clampFiniteInt(
      options.maxPricingModels,
      DEFAULT_MAX_PRICING_MODELS,
      4,
      256,
    );
    this.#logger =
      options.logger ?? createJsonLogger({ service: "hybrid-router" });
    this.#now = options.now ?? Date.now;

    for (const [id, rate] of Object.entries(DEFAULT_CLOUD_PRICING_TABLE)) {
      this.#pricingTable.set(id, { ...rate });
    }
    if (options.pricingTable) {
      for (const [, rate] of Object.entries(options.pricingTable)) {
        if (this.#pricingTable.size >= this.#maxPricingModels) break;
        const validated = validatePricingRate(rate);
        this.#pricingTable.set(validated.modelId, validated);
      }
    }

    const requestedModel =
      options.defaultReferenceModelId ?? "claude-sonnet-4-5";
    this.#defaultReferenceModelId = this.#pricingTable.has(requestedModel)
      ? requestedModel
      : "claude-sonnet-4-5";
  }

  /** Loads persisted ledger counters from stateFilePath if present. */
  async load(): Promise<void> {
    if (!this.#stateFilePath) {
      return;
    }
    try {
      const stat = await lstat(this.#stateFilePath);
      if (stat.isSymbolicLink()) {
        this.#logger.log("warn", "savings_ledger.symlink_rejected", {
          state_file: this.#stateFilePath,
        });
        return;
      }
      if (stat.size > MAX_LEDGER_FILE_BYTES) {
        this.#logger.log("warn", "savings_ledger.oversized_state_reset", {
          state_file: this.#stateFilePath,
          size_bytes: stat.size,
        });
        return;
      }

      const rawText = await readFile(this.#stateFilePath, "utf8");
      const parsed: unknown = JSON.parse(rawText);
      if (!isRecord(parsed) || !isRecord(parsed.months)) {
        this.#logger.log("warn", "savings_ledger.invalid_state_reset", {
          state_file: this.#stateFilePath,
        });
        return;
      }
      if (
        typeof parsed.defaultReferenceModelId === "string" &&
        !isDangerousKey(parsed.defaultReferenceModelId) &&
        this.#pricingTable.has(parsed.defaultReferenceModelId)
      ) {
        this.#defaultReferenceModelId = parsed.defaultReferenceModelId;
      }
      const fallbackIso = new Date(this.#now()).toISOString();
      this.#months.clear();
      const validMonthKeys = Object.keys(parsed.months)
        .filter((key) => MONTH_KEY_PATTERN.test(key) && !isDangerousKey(key))
        .sort();
      const retainedKeys =
        validMonthKeys.length > this.#maxRetainedMonths
          ? validMonthKeys.slice(
              validMonthKeys.length - this.#maxRetainedMonths,
            )
          : validMonthKeys;
      for (const monthKey of retainedKeys) {
        this.#months.set(
          monthKey,
          parseMonthlyBucket(parsed.months[monthKey], fallbackIso),
        );
      }
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        return;
      }
      this.#logger.log("warn", "savings_ledger.load_failed", {
        state_file: this.#stateFilePath,
        error,
      });
    }
  }

  /** Records one completed local or cloud model call and persists atomically. */
  async record(entry: TokenUsageRecord): Promise<SavingsCockpitSnapshot> {
    if (!isHybridTaskKind(entry.taskKind)) {
      throw new Error("Unsupported taskKind for savings ledger entry");
    }
    if (entry.executedOn !== "local" && entry.executedOn !== "cloud") {
      throw new Error("executedOn must be local or cloud");
    }
    if (
      !Number.isFinite(entry.inputTokens) ||
      !Number.isFinite(entry.outputTokens) ||
      (entry.cachedInputTokens !== undefined &&
        !Number.isFinite(entry.cachedInputTokens))
    ) {
      throw new Error("Token usage counts must be finite numbers");
    }

    const ts = entry.timestamp ?? this.#now();
    const monthKey = monthKeyFromTimestamp(ts);
    const isoNow = new Date(ts).toISOString();

    let bucket = this.#months.get(monthKey);
    if (!bucket) {
      bucket = emptyMonthlyBucket(isoNow);
      this.#months.set(monthKey, bucket);
      this.#pruneOldMonths();
    }

    const counters = bucket.tasks[entry.taskKind];
    const inputTokens = Math.min(
      Number.MAX_SAFE_INTEGER,
      Math.max(0, Math.floor(entry.inputTokens)),
    );
    const outputTokens = Math.min(
      Number.MAX_SAFE_INTEGER,
      Math.max(0, Math.floor(entry.outputTokens)),
    );
    const cachedInputTokens = Math.min(
      inputTokens,
      Math.max(0, Math.floor(entry.cachedInputTokens ?? 0)),
    );

    const rate = this.#resolveRate(entry.referenceCloudModelId);
    const equivUsd = computeTokenCostUsd(
      { inputTokens, outputTokens, cachedInputTokens },
      rate,
    );

    if (entry.executedOn === "local") {
      counters.localCalls += 1;
      counters.localInputTokens += inputTokens;
      counters.localOutputTokens += outputTokens;
      counters.savedUsd = roundUsd(counters.savedUsd + equivUsd);
    } else {
      counters.cloudCalls += 1;
      if (entry.escalatedFromLocal) {
        counters.escalatedCalls += 1;
      }
      counters.cloudInputTokens += inputTokens;
      counters.cloudOutputTokens += outputTokens;
      counters.cloudSpentUsd = roundUsd(counters.cloudSpentUsd + equivUsd);
    }
    bucket.updatedAt = isoNow;

    this.#logger.log("debug", "savings_ledger.recorded", {
      month_key: monthKey,
      task_kind: entry.taskKind,
      executed_on: entry.executedOn,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      reference_model: rate.modelId,
      equivalent_usd: equivUsd,
      escalated: entry.escalatedFromLocal === true,
    });

    await this.#enqueuePersist();
    return this.getSnapshot(monthKey);
  }

  /** Returns the cockpit summary snapshot for monthKey (defaults to current UTC month). */
  getSnapshot(monthKey?: string): SavingsCockpitSnapshot {
    const resolvedMonth =
      monthKey !== undefined && MONTH_KEY_PATTERN.test(monthKey)
        ? monthKey
        : monthKeyFromTimestamp(this.#now());
    const bucket = this.#months.get(resolvedMonth);

    let totalSavedUsd = 0;
    let totalCloudSpentUsd = 0;
    let totalLocalTokens = 0;
    let totalCloudTokens = 0;
    let totalLocalCalls = 0;
    let totalCloudCalls = 0;
    let totalEscalatedCalls = 0;

    const perTask: TaskSavingsBreakdown[] = HYBRID_TASK_KINDS.map((kind) => {
      const c = bucket?.tasks[kind] ?? emptyTaskCounters();
      totalSavedUsd += c.savedUsd;
      totalCloudSpentUsd += c.cloudSpentUsd;
      totalLocalTokens += c.localInputTokens + c.localOutputTokens;
      totalCloudTokens += c.cloudInputTokens + c.cloudOutputTokens;
      totalLocalCalls += c.localCalls;
      totalCloudCalls += c.cloudCalls;
      totalEscalatedCalls += c.escalatedCalls;
      return {
        taskKind: kind,
        localCalls: c.localCalls,
        cloudCalls: c.cloudCalls,
        escalatedCalls: c.escalatedCalls,
        localInputTokens: c.localInputTokens,
        localOutputTokens: c.localOutputTokens,
        cloudInputTokens: c.cloudInputTokens,
        cloudOutputTokens: c.cloudOutputTokens,
        savedUsd: roundSnapshotUsd(c.savedUsd),
        cloudSpentUsd: roundSnapshotUsd(c.cloudSpentUsd),
      };
    });

    const totalTokens = totalLocalTokens + totalCloudTokens;
    const totalCalls = totalLocalCalls + totalCloudCalls;
    const offloadRatioPct =
      totalTokens > 0
        ? roundPct((totalLocalTokens / totalTokens) * 100)
        : totalCalls > 0
          ? roundPct((totalLocalCalls / totalCalls) * 100)
          : 0;

    return {
      monthKey: resolvedMonth,
      referenceModelId: this.#defaultReferenceModelId,
      month_saved_usd: roundSnapshotUsd(totalSavedUsd),
      total_saved_tokens: totalLocalTokens,
      local_offload_ratio_pct: offloadRatioPct,
      month_cloud_spent_usd: roundSnapshotUsd(totalCloudSpentUsd),
      total_local_calls: totalLocalCalls,
      total_cloud_calls: totalCloudCalls,
      total_escalated_calls: totalEscalatedCalls,
      per_task: perTask,
      updated_at: bucket?.updatedAt ?? new Date(this.#now()).toISOString(),
    };
  }

  /** Registers or overrides a reference cloud model pricing rate. */
  setPricingRate(rate: ModelPricingRate): void {
    const validated = validatePricingRate(rate);
    if (
      !this.#pricingTable.has(validated.modelId) &&
      this.#pricingTable.size >= this.#maxPricingModels
    ) {
      throw new Error(
        `Pricing table capacity reached (${String(this.#maxPricingModels)})`,
      );
    }
    this.#pricingTable.set(validated.modelId, validated);
  }

  /** Lists all configured reference cloud pricing rates. */
  listPricingRates(): readonly ModelPricingRate[] {
    return [...this.#pricingTable.values()].map((rate) => ({ ...rate }));
  }

  /** Switches the default cloud reference model used for future savings calculations. */
  async setDefaultReferenceModel(modelId: string): Promise<void> {
    const safeModelId = validateModelId(modelId, "reference cloud model");
    if (!this.#pricingTable.has(safeModelId)) {
      throw new Error("Unknown reference cloud pricing model");
    }
    if (this.#defaultReferenceModelId === safeModelId) {
      return;
    }
    this.#defaultReferenceModelId = safeModelId;
    await this.#enqueuePersist();
  }

  /** Resets counters for a single month (defaults to current UTC month) and persists. */
  async resetMonth(monthKey?: string): Promise<void> {
    const resolvedMonth =
      monthKey !== undefined
        ? MONTH_KEY_PATTERN.test(monthKey)
          ? monthKey
          : (() => {
              throw new Error("Invalid monthKey format; expected YYYY-MM");
            })()
        : monthKeyFromTimestamp(this.#now());
    this.#months.delete(resolvedMonth);
    await this.#enqueuePersist();
  }

  #pruneOldMonths(): void {
    if (this.#months.size <= this.#maxRetainedMonths) return;
    const sortedKeys = [...this.#months.keys()].sort();
    const removeCount = sortedKeys.length - this.#maxRetainedMonths;
    for (let i = 0; i < removeCount; i += 1) {
      const key = sortedKeys[i];
      if (key !== undefined) {
        this.#months.delete(key);
      }
    }
  }

  #resolveRate(modelId?: string): ModelPricingRate {
    if (modelId && !isDangerousKey(modelId)) {
      const explicit = this.#pricingTable.get(modelId);
      if (explicit) return explicit;
    }
    return (
      this.#pricingTable.get(this.#defaultReferenceModelId) ??
      DEFAULT_CLOUD_PRICING_TABLE["claude-sonnet-4-5"]!
    );
  }

  #serializeState(): PersistedLedgerState {
    const months = Object.create(null) as Record<string, MonthlyBucket>;
    for (const [key, bucket] of this.#months.entries()) {
      if (!MONTH_KEY_PATTERN.test(key) || isDangerousKey(key)) continue;
      const tasks = Object.create(null) as Record<
        HybridTaskKind,
        MutableTaskCounters
      >;
      for (const kind of HYBRID_TASK_KINDS) {
        tasks[kind] = { ...bucket.tasks[kind] };
      }
      months[key] = { tasks, updatedAt: bucket.updatedAt };
    }
    return {
      version: 1,
      defaultReferenceModelId: this.#defaultReferenceModelId,
      months,
    };
  }

  #enqueuePersist(): Promise<void> {
    if (!this.#stateFilePath) {
      return Promise.resolve();
    }
    const targetPath = this.#stateFilePath;
    const next = this.#persistQueue.then(async () => {
      try {
        const existingStat = await lstat(targetPath);
        if (existingStat.isSymbolicLink()) {
          throw new Error("Savings ledger stateFilePath must not be a symlink");
        }
      } catch (error) {
        if (!isNodeError(error, "ENOENT")) {
          throw error;
        }
      }

      const payload = `${JSON.stringify(this.#serializeState(), null, 2)}\n`;
      if (Buffer.byteLength(payload, "utf8") > MAX_LEDGER_FILE_BYTES) {
        throw new Error(
          `Serialized savings ledger exceeds limit of ${String(MAX_LEDGER_FILE_BYTES)} bytes`,
        );
      }
      const dir = path.dirname(targetPath);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmpPath = path.join(
        dir,
        `.${path.basename(targetPath)}.${randomUUID()}.tmp`,
      );
      try {
        await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
        await rename(tmpPath, targetPath);
      } catch (error) {
        await unlink(tmpPath).catch(() => undefined);
        throw error;
      }
    });
    // Keep the queue alive even if one persist attempt fails.
    this.#persistQueue = next.catch(() => undefined);
    return next;
  }
}

export function createSavingsLedger(
  options: SavingsLedgerOptions = {},
): SavingsLedger {
  return new SavingsLedger(options);
}
