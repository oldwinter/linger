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
  assertOptionalBooleanField,
  assertOptionalRecordModelId,
  assertSafeLedgerPaths,
  assertValidMonthYear,
  clampSafeIntCounter,
  quarantineCorruptLedgerFile,
  safeRoundSnapshotUsd,
  safeRoundUsd,
  sanitizePersistedIsoTimestamp,
  saturatingAddSafeInt,
} from "./hardening-lingerx.js";
import {
  hasAsciiControlChars,
  HYBRID_TASK_KINDS,
  isDangerousKey,
  isHybridTaskKind,
  sanitizeRouterErrorMessage,
  type HybridTaskKind,
  type ModelPricingRate,
  type SavingsCockpitSnapshot,
  type TaskSavingsBreakdown,
  type TokenUsageRecord,
} from "./types.js";

/** Version identifier for the built-in reference cloud pricing catalog. */
export const CLOUD_PRICING_CATALOG_VERSION = "2026-12-v1";

/**
 * Expanded versioned reference cloud pricing table (USD per 1M tokens).
 * Kept aligned with TeamHub's `CloudPricingCatalogVersion` (`pricing.go`).
 */
export const DEFAULT_CLOUD_PRICING_TABLE: Readonly<
  Record<string, ModelPricingRate>
> = {
  // Anthropic Claude 4 family (explicit cache read + 1.25x cache write).
  "claude-sonnet-4-5": {
    modelId: "claude-sonnet-4-5",
    displayName: "Claude Sonnet 4.5",
    inputUsdPerMillion: 3.0,
    outputUsdPerMillion: 15.0,
    cachedInputUsdPerMillion: 0.3,
    cacheWriteUsdPerMillion: 3.75,
  },
  "claude-sonnet-4-6": {
    modelId: "claude-sonnet-4-6",
    displayName: "Claude Sonnet 4.6",
    inputUsdPerMillion: 3.0,
    outputUsdPerMillion: 15.0,
    cachedInputUsdPerMillion: 0.3,
    cacheWriteUsdPerMillion: 3.75,
  },
  "claude-opus-4-1": {
    modelId: "claude-opus-4-1",
    displayName: "Claude Opus 4.1",
    inputUsdPerMillion: 15.0,
    outputUsdPerMillion: 75.0,
    cachedInputUsdPerMillion: 1.5,
    cacheWriteUsdPerMillion: 18.75,
  },
  "claude-opus-4-5": {
    modelId: "claude-opus-4-5",
    displayName: "Claude Opus 4.5",
    inputUsdPerMillion: 15.0,
    outputUsdPerMillion: 75.0,
    cachedInputUsdPerMillion: 1.5,
    cacheWriteUsdPerMillion: 18.75,
  },
  "claude-opus-4-6": {
    modelId: "claude-opus-4-6",
    displayName: "Claude Opus 4.6",
    inputUsdPerMillion: 15.0,
    outputUsdPerMillion: 75.0,
    cachedInputUsdPerMillion: 1.5,
    cacheWriteUsdPerMillion: 18.75,
  },
  "claude-haiku-4-5": {
    modelId: "claude-haiku-4-5",
    displayName: "Claude Haiku 4.5",
    inputUsdPerMillion: 0.8,
    outputUsdPerMillion: 4.0,
    cachedInputUsdPerMillion: 0.08,
    cacheWriteUsdPerMillion: 1.0,
  },
  // OpenAI GPT-5 / GPT-4.1 / GPT-4o / o3 / o4-mini families.
  "gpt-5": {
    modelId: "gpt-5",
    displayName: "GPT-5",
    inputUsdPerMillion: 2.5,
    outputUsdPerMillion: 10.0,
    cachedInputUsdPerMillion: 0.25,
    cacheWriteUsdPerMillion: 2.5,
  },
  "gpt-5-mini": {
    modelId: "gpt-5-mini",
    displayName: "GPT-5 Mini",
    inputUsdPerMillion: 0.4,
    outputUsdPerMillion: 1.6,
    cachedInputUsdPerMillion: 0.1,
    cacheWriteUsdPerMillion: 0.4,
  },
  "gpt-4.1": {
    modelId: "gpt-4.1",
    displayName: "GPT-4.1",
    inputUsdPerMillion: 2.0,
    outputUsdPerMillion: 8.0,
    cachedInputUsdPerMillion: 0.5,
    cacheWriteUsdPerMillion: 2.0,
  },
  "gpt-4.1-mini": {
    modelId: "gpt-4.1-mini",
    displayName: "GPT-4.1 Mini",
    inputUsdPerMillion: 0.4,
    outputUsdPerMillion: 1.6,
    cachedInputUsdPerMillion: 0.1,
    cacheWriteUsdPerMillion: 0.4,
  },
  "gpt-4o": {
    modelId: "gpt-4o",
    displayName: "GPT-4o",
    inputUsdPerMillion: 2.5,
    outputUsdPerMillion: 10.0,
    cachedInputUsdPerMillion: 1.25,
    cacheWriteUsdPerMillion: 2.5,
  },
  "gpt-4o-mini": {
    modelId: "gpt-4o-mini",
    displayName: "GPT-4o Mini",
    inputUsdPerMillion: 0.15,
    outputUsdPerMillion: 0.6,
    cachedInputUsdPerMillion: 0.075,
    cacheWriteUsdPerMillion: 0.15,
  },
  o3: {
    modelId: "o3",
    displayName: "OpenAI o3",
    inputUsdPerMillion: 2.0,
    outputUsdPerMillion: 8.0,
    cachedInputUsdPerMillion: 0.5,
    cacheWriteUsdPerMillion: 2.0,
  },
  "o4-mini": {
    modelId: "o4-mini",
    displayName: "OpenAI o4-mini",
    inputUsdPerMillion: 1.1,
    outputUsdPerMillion: 4.4,
    cachedInputUsdPerMillion: 0.275,
    cacheWriteUsdPerMillion: 1.1,
  },
  // Google Gemini 2.5 / 3 / 4 families.
  "gemini-2.5-pro": {
    modelId: "gemini-2.5-pro",
    displayName: "Gemini 2.5 Pro",
    inputUsdPerMillion: 1.25,
    outputUsdPerMillion: 10.0,
    cachedInputUsdPerMillion: 0.3125,
    cacheWriteUsdPerMillion: 1.25,
  },
  "gemini-2.5-flash": {
    modelId: "gemini-2.5-flash",
    displayName: "Gemini 2.5 Flash",
    inputUsdPerMillion: 0.3,
    outputUsdPerMillion: 2.5,
    cachedInputUsdPerMillion: 0.075,
    cacheWriteUsdPerMillion: 0.3,
  },
  "gemini-3-pro": {
    modelId: "gemini-3-pro",
    displayName: "Gemini 3 Pro",
    inputUsdPerMillion: 2.0,
    outputUsdPerMillion: 12.0,
    cachedInputUsdPerMillion: 0.5,
    cacheWriteUsdPerMillion: 2.0,
  },
  "gemini-3-flash": {
    modelId: "gemini-3-flash",
    displayName: "Gemini 3 Flash",
    inputUsdPerMillion: 0.3,
    outputUsdPerMillion: 2.5,
    cachedInputUsdPerMillion: 0.075,
    cacheWriteUsdPerMillion: 0.3,
  },
  "gemini-4-pro": {
    modelId: "gemini-4-pro",
    displayName: "Gemini 4 Pro",
    inputUsdPerMillion: 2.5,
    outputUsdPerMillion: 15.0,
    cachedInputUsdPerMillion: 0.625,
    cacheWriteUsdPerMillion: 2.5,
  },
  "gemini-4-flash": {
    modelId: "gemini-4-flash",
    displayName: "Gemini 4 Flash",
    inputUsdPerMillion: 0.3,
    outputUsdPerMillion: 2.5,
    cachedInputUsdPerMillion: 0.075,
    cacheWriteUsdPerMillion: 0.3,
  },
  // DeepSeek V3 / R1 / Chat / Reasoner families.
  "deepseek-chat": {
    modelId: "deepseek-chat",
    displayName: "DeepSeek Chat (V3)",
    inputUsdPerMillion: 0.27,
    outputUsdPerMillion: 1.1,
    cachedInputUsdPerMillion: 0.07,
    cacheWriteUsdPerMillion: 0.27,
  },
  "deepseek-reasoner": {
    modelId: "deepseek-reasoner",
    displayName: "DeepSeek Reasoner (R1)",
    inputUsdPerMillion: 0.55,
    outputUsdPerMillion: 2.19,
    cachedInputUsdPerMillion: 0.14,
    cacheWriteUsdPerMillion: 0.55,
  },
  // Qwen 3 / 4 / Max / Plus families.
  "qwen-max": {
    modelId: "qwen-max",
    displayName: "Qwen Max",
    inputUsdPerMillion: 1.6,
    outputUsdPerMillion: 6.4,
    cachedInputUsdPerMillion: 0.4,
    cacheWriteUsdPerMillion: 1.6,
  },
  "qwen-plus": {
    modelId: "qwen-plus",
    displayName: "Qwen Plus",
    inputUsdPerMillion: 0.4,
    outputUsdPerMillion: 1.2,
    cachedInputUsdPerMillion: 0.1,
    cacheWriteUsdPerMillion: 0.4,
  },
};

const PRICING_PREFIX_RULES: readonly {
  readonly prefixes: readonly string[];
  readonly targetModelId: string;
}[] = [
  {
    prefixes: ["claude-opus-4", "claude-4-opus", "claude-opus"],
    targetModelId: "claude-opus-4-1",
  },
  {
    prefixes: ["claude-sonnet-4", "claude-4-sonnet", "claude-sonnet"],
    targetModelId: "claude-sonnet-4-5",
  },
  {
    prefixes: ["claude-haiku-4", "claude-4-haiku", "claude-haiku"],
    targetModelId: "claude-haiku-4-5",
  },
  {
    prefixes: ["gpt-5-mini", "gpt-5-nano"],
    targetModelId: "gpt-5-mini",
  },
  {
    prefixes: ["gpt-5", "codex-"],
    targetModelId: "gpt-5",
  },
  {
    prefixes: ["gpt-4-1-mini", "gpt-4-1-nano", "gpt-4.1-mini", "gpt-4.1-nano"],
    targetModelId: "gpt-4.1-mini",
  },
  {
    prefixes: ["gpt-4-1", "gpt-4.1"],
    targetModelId: "gpt-4.1",
  },
  {
    prefixes: ["gpt-4o-mini"],
    targetModelId: "gpt-4o-mini",
  },
  {
    prefixes: ["gpt-4o"],
    targetModelId: "gpt-4o",
  },
  {
    prefixes: ["o4-mini", "o3-mini"],
    targetModelId: "o4-mini",
  },
  {
    prefixes: ["o3"],
    targetModelId: "o3",
  },
  {
    prefixes: ["gemini-4-flash"],
    targetModelId: "gemini-4-flash",
  },
  {
    prefixes: ["gemini-3-flash"],
    targetModelId: "gemini-3-flash",
  },
  {
    prefixes: ["gemini-2-5-flash", "gemini-2.5-flash"],
    targetModelId: "gemini-2.5-flash",
  },
  {
    prefixes: ["gemini-4"],
    targetModelId: "gemini-4-pro",
  },
  {
    prefixes: ["gemini-3"],
    targetModelId: "gemini-3-pro",
  },
  {
    prefixes: ["gemini-2-5", "gemini-2.5"],
    targetModelId: "gemini-2.5-pro",
  },
  {
    prefixes: ["deepseek-reasoner", "deepseek-r1"],
    targetModelId: "deepseek-reasoner",
  },
  {
    prefixes: ["deepseek-chat", "deepseek-v3"],
    targetModelId: "deepseek-chat",
  },
  {
    prefixes: ["qwen-max", "qwen4"],
    targetModelId: "qwen-max",
  },
  {
    prefixes: ["qwen-plus", "qwen3"],
    targetModelId: "qwen-plus",
  },
];

const PRICING_CONTEXT_SUFFIX_RE = /\[[0-9]+[kmg]\]$/u;
const PRICING_DATE_SUFFIX_RE = /-(?:20\d{2}-?\d{2}-?\d{2}|latest)$/u;
const PRICING_NAMESPACE_PREFIXES = new Set([
  "anthropic",
  "openai",
  "google",
  "gemini",
  "deepseek",
  "deepseek-official",
  "dsh",
  "qwen",
  "alibaba",
  "dashscope",
  "bedrock",
  "vertex",
  "openrouter",
  "azure",
  "cursor",
  "opencode",
  "hermes",
  "pi",
  "antigravity",
  "models",
]);

/** Normalizes a provider-prefixed or dated model ID for pricing catalog lookup. */
export function normalizeCloudPricingModelId(rawModelId: string): string {
  let normalized = rawModelId.trim().toLowerCase();
  if (!normalized) return "";
  const slashIdx = normalized.lastIndexOf("/");
  if (slashIdx >= 0 && slashIdx + 1 < normalized.length) {
    normalized = normalized.slice(slashIdx + 1);
  }
  const firstColon = normalized.indexOf(":");
  if (firstColon > 0 && firstColon + 1 < normalized.length) {
    const prefix = normalized.slice(0, firstColon);
    if (PRICING_NAMESPACE_PREFIXES.has(prefix)) {
      normalized = normalized.slice(firstColon + 1);
    }
  }
  const tagColon = normalized.indexOf(":");
  if (tagColon > 0) {
    normalized = normalized.slice(0, tagColon);
  }
  normalized = normalized
    .replace(PRICING_CONTEXT_SUFFIX_RE, "")
    .replaceAll("_", "-")
    .replace(PRICING_DATE_SUFFIX_RE, "");
  return normalized.trim();
}

export interface ResolvedCloudPricingRate {
  readonly rate: ModelPricingRate;
  readonly matched: boolean;
  readonly catalogVersion: string;
}

/**
 * Resolves a cloud model pricing rate using exact lookup, prefix/wildcard
 * normalization, and a safe fallback marked `matched: false` when unknown.
 */
export function resolveCloudPricingRate(
  modelId: string | undefined,
  pricingTable:
    | ReadonlyMap<string, ModelPricingRate>
    | Readonly<Record<string, ModelPricingRate>> = DEFAULT_CLOUD_PRICING_TABLE,
  fallbackModelId = "claude-sonnet-4-5",
): ResolvedCloudPricingRate {
  const lookup = (key: string): ModelPricingRate | undefined => {
    if (!key || isDangerousKey(key)) return undefined;
    if (pricingTable instanceof Map) {
      return pricingTable.get(key);
    }
    return Object.prototype.hasOwnProperty.call(pricingTable, key)
      ? (pricingTable as Readonly<Record<string, ModelPricingRate>>)[key]
      : undefined;
  };

  if (modelId && !isDangerousKey(modelId)) {
    const direct = lookup(modelId.trim());
    if (direct) {
      return {
        rate: direct,
        matched: true,
        catalogVersion: CLOUD_PRICING_CATALOG_VERSION,
      };
    }
    const normalized = normalizeCloudPricingModelId(modelId);
    const hyphenated = normalized.replaceAll(".", "-");
    if (normalized) {
      const normalizedDirect = lookup(normalized) ?? lookup(hyphenated);
      if (normalizedDirect) {
        return {
          rate: normalizedDirect,
          matched: true,
          catalogVersion: CLOUD_PRICING_CATALOG_VERSION,
        };
      }
      if (normalized.includes("gemini") && normalized.includes("flash")) {
        const flashRate = lookup("gemini-2.5-flash");
        if (flashRate) {
          return {
            rate: flashRate,
            matched: true,
            catalogVersion: CLOUD_PRICING_CATALOG_VERSION,
          };
        }
      }
      for (const rule of PRICING_PREFIX_RULES) {
        if (
          rule.prefixes.some(
            (prefix) =>
              normalized.startsWith(prefix) || hyphenated.startsWith(prefix),
          )
        ) {
          const matchedRate = lookup(rule.targetModelId);
          if (matchedRate) {
            return {
              rate: matchedRate,
              matched: true,
              catalogVersion: CLOUD_PRICING_CATALOG_VERSION,
            };
          }
        }
      }
      for (const rule of PRICING_PREFIX_RULES) {
        if (
          rule.prefixes.some(
            (prefix) =>
              prefix.length >= 4 &&
              (normalized.includes(prefix) || hyphenated.includes(prefix)),
          )
        ) {
          const matchedRate = lookup(rule.targetModelId);
          if (matchedRate) {
            return {
              rate: matchedRate,
              matched: true,
              catalogVersion: CLOUD_PRICING_CATALOG_VERSION,
            };
          }
        }
      }
    }
  }

  const fallback =
    lookup(fallbackModelId) ??
    lookup("claude-sonnet-4-5") ??
    DEFAULT_CLOUD_PRICING_TABLE["claude-sonnet-4-5"]!;
  return {
    rate: fallback,
    matched: false,
    catalogVersion: CLOUD_PRICING_CATALOG_VERSION,
  };
}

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
        rate.cachedInputUsdPerMillion < 0)) ||
    (rate.cacheWriteUsdPerMillion !== undefined &&
      (!Number.isFinite(rate.cacheWriteUsdPerMillion) ||
        rate.cacheWriteUsdPerMillion < 0))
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
    ...(rate.cacheWriteUsdPerMillion !== undefined
      ? { cacheWriteUsdPerMillion: rate.cacheWriteUsdPerMillion }
      : {}),
  };
}

/** Computes USD cost for a token usage tuple under the given pricing rate. */
export function computeTokenCostUsd(
  usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedInputTokens?: number;
    readonly cacheWriteTokens?: number;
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
  const safeCacheWrite =
    typeof usage.cacheWriteTokens === "number" &&
    Number.isFinite(usage.cacheWriteTokens)
      ? Math.max(0, usage.cacheWriteTokens)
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
  const cacheWriteRate =
    rate.cacheWriteUsdPerMillion !== undefined &&
    Number.isFinite(rate.cacheWriteUsdPerMillion) &&
    rate.cacheWriteUsdPerMillion >= 0
      ? rate.cacheWriteUsdPerMillion
      : inputRate;

  const cachedInput = Math.min(safeInput, safeCached);
  const cacheWriteInput = Math.min(
    Math.max(0, safeInput - cachedInput),
    safeCacheWrite,
  );
  const uncachedInput = safeInput - cachedInput - cacheWriteInput;

  const usd =
    (uncachedInput / ONE_MILLION) * inputRate +
    (cachedInput / ONE_MILLION) * cachedRate +
    (cacheWriteInput / ONE_MILLION) * cacheWriteRate +
    (safeOutput / ONE_MILLION) * outputRate;
  return roundUsd(usd);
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
  assertValidMonthYear(year);
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${String(year).padStart(4, "0")}-${month}`;
}

function roundUsd(value: number): number {
  return safeRoundUsd(value);
}

function roundSnapshotUsd(value: number): number {
  return safeRoundSnapshotUsd(value);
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
  bucket.updatedAt = sanitizePersistedIsoTimestamp(raw.updatedAt, fallbackIso);
  if (!isRecord(raw.tasks)) {
    return bucket;
  }
  for (const [key, entry] of Object.entries(raw.tasks)) {
    if (!isHybridTaskKind(key) || !isRecord(entry)) {
      continue;
    }
    bucket.tasks[key] = {
      localCalls: clampSafeIntCounter(entry.localCalls),
      cloudCalls: clampSafeIntCounter(entry.cloudCalls),
      escalatedCalls: clampSafeIntCounter(entry.escalatedCalls),
      localInputTokens: clampSafeIntCounter(entry.localInputTokens),
      localOutputTokens: clampSafeIntCounter(entry.localOutputTokens),
      cloudInputTokens: clampSafeIntCounter(entry.cloudInputTokens),
      cloudOutputTokens: clampSafeIntCounter(entry.cloudOutputTokens),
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

    const requestedModel =
      options.defaultReferenceModelId ?? "claude-sonnet-4-5";
    const seedDefaultModel =
      !isDangerousKey(requestedModel) &&
      Object.prototype.hasOwnProperty.call(
        DEFAULT_CLOUD_PRICING_TABLE,
        requestedModel,
      )
        ? DEFAULT_CLOUD_PRICING_TABLE[requestedModel]
        : undefined;
    if (seedDefaultModel && this.#pricingTable.size < this.#maxPricingModels) {
      this.#pricingTable.set(seedDefaultModel.modelId, { ...seedDefaultModel });
    }
    for (const [id, rate] of Object.entries(DEFAULT_CLOUD_PRICING_TABLE)) {
      if (this.#pricingTable.has(id)) continue;
      if (this.#pricingTable.size >= this.#maxPricingModels) break;
      this.#pricingTable.set(id, { ...rate });
    }
    if (options.pricingTable) {
      for (const [, rate] of Object.entries(options.pricingTable)) {
        const validated = validatePricingRate(rate);
        if (
          !this.#pricingTable.has(validated.modelId) &&
          this.#pricingTable.size >= this.#maxPricingModels
        ) {
          break;
        }
        this.#pricingTable.set(validated.modelId, validated);
      }
    }

    this.#defaultReferenceModelId = this.#pricingTable.has(requestedModel)
      ? requestedModel
      : "claude-sonnet-4-5";
  }

  /** Loads persisted ledger counters from stateFilePath if present. */
  async load(): Promise<void> {
    if (!this.#stateFilePath) {
      return;
    }
    const targetPath = this.#stateFilePath;
    const stateFileName = path.basename(targetPath);
    await this.#enqueueOperation(async () => {
      try {
        await assertSafeLedgerPaths(targetPath);
        const stat = await lstat(targetPath);
        if (stat.size > MAX_LEDGER_FILE_BYTES) {
          const quarantined = await quarantineCorruptLedgerFile(
            targetPath,
            this.#now(),
          );
          this.#logger.log("warn", "savings_ledger.oversized_state_reset", {
            state_file: stateFileName,
            size_bytes: stat.size,
            ...(quarantined ? { quarantined_file: quarantined } : {}),
          });
          return;
        }

        const rawText = await readFile(targetPath, "utf8");
        const parsed: unknown = JSON.parse(rawText);
        if (!isRecord(parsed) || !isRecord(parsed.months)) {
          const quarantined = await quarantineCorruptLedgerFile(
            targetPath,
            this.#now(),
          );
          this.#logger.log("warn", "savings_ledger.invalid_state_reset", {
            state_file: stateFileName,
            ...(quarantined ? { quarantined_file: quarantined } : {}),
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
        const quarantined =
          error instanceof SyntaxError
            ? await quarantineCorruptLedgerFile(targetPath, this.#now())
            : undefined;
        this.#logger.log("warn", "savings_ledger.load_failed", {
          state_file: stateFileName,
          error: sanitizeRouterErrorMessage(error),
          ...(quarantined ? { quarantined_file: quarantined } : {}),
        });
      }
    });
  }

  /** Records one completed local or cloud model call and persists atomically. */
  async record(entry: TokenUsageRecord): Promise<SavingsCockpitSnapshot> {
    if (!isRecord(entry)) {
      throw new Error("Savings ledger entry must be an object");
    }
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
        !Number.isFinite(entry.cachedInputTokens)) ||
      (entry.cacheWriteTokens !== undefined &&
        !Number.isFinite(entry.cacheWriteTokens))
    ) {
      throw new Error("Token usage counts must be finite numbers");
    }
    if (
      entry.inputTokens < 0 ||
      entry.outputTokens < 0 ||
      (entry.cachedInputTokens !== undefined && entry.cachedInputTokens < 0) ||
      (entry.cacheWriteTokens !== undefined && entry.cacheWriteTokens < 0)
    ) {
      throw new Error("Token usage counts must be non-negative");
    }
    const escalatedFromLocal =
      assertOptionalBooleanField(
        entry.escalatedFromLocal,
        "escalatedFromLocal",
      ) ?? false;
    assertOptionalRecordModelId(
      entry.referenceCloudModelId,
      "referenceCloudModelId",
      MAX_MODEL_ID_LENGTH,
    );
    assertOptionalRecordModelId(
      entry.localModelId,
      "localModelId",
      MAX_MODEL_ID_LENGTH,
    );

    const ts = entry.timestamp ?? this.#now();
    const monthKey = monthKeyFromTimestamp(ts);
    const isoNow = new Date(ts).toISOString();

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
    const cacheWriteTokens = Math.min(
      Math.max(0, inputTokens - cachedInputTokens),
      Math.max(0, Math.floor(entry.cacheWriteTokens ?? 0)),
    );

    return this.#enqueueOperation(async () => {
      const rate = this.#resolveRate(entry.referenceCloudModelId);
      const equivUsd = computeTokenCostUsd(
        { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens },
        rate,
      );

      const priorMonths = new Map(this.#months);
      const existingBucket = this.#months.get(monthKey);
      const priorUpdatedAt = existingBucket?.updatedAt;
      const priorCounters = existingBucket
        ? { ...existingBucket.tasks[entry.taskKind] }
        : undefined;

      try {
        let bucket = existingBucket;
        if (!bucket) {
          bucket = emptyMonthlyBucket(isoNow);
          this.#months.set(monthKey, bucket);
          this.#pruneOldMonths();
        }

        const counters = bucket.tasks[entry.taskKind];
        if (entry.executedOn === "local") {
          counters.localCalls = saturatingAddSafeInt(counters.localCalls, 1);
          counters.localInputTokens = saturatingAddSafeInt(
            counters.localInputTokens,
            inputTokens,
          );
          counters.localOutputTokens = saturatingAddSafeInt(
            counters.localOutputTokens,
            outputTokens,
          );
          counters.savedUsd = roundUsd(counters.savedUsd + equivUsd);
        } else {
          counters.cloudCalls = saturatingAddSafeInt(counters.cloudCalls, 1);
          if (escalatedFromLocal) {
            counters.escalatedCalls = saturatingAddSafeInt(
              counters.escalatedCalls,
              1,
            );
          }
          counters.cloudInputTokens = saturatingAddSafeInt(
            counters.cloudInputTokens,
            inputTokens,
          );
          counters.cloudOutputTokens = saturatingAddSafeInt(
            counters.cloudOutputTokens,
            outputTokens,
          );
          counters.cloudSpentUsd = roundUsd(counters.cloudSpentUsd + equivUsd);
        }
        bucket.updatedAt = isoNow;

        await this.#persistStateNow();
      } catch (error) {
        this.#months.clear();
        for (const [k, v] of priorMonths) {
          this.#months.set(k, v);
        }
        if (existingBucket && priorCounters && priorUpdatedAt !== undefined) {
          existingBucket.tasks[entry.taskKind] = priorCounters;
          existingBucket.updatedAt = priorUpdatedAt;
        }
        throw error;
      }

      this.#logger.log("debug", "savings_ledger.recorded", {
        month_key: monthKey,
        task_kind: entry.taskKind,
        executed_on: entry.executedOn,
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        reference_model: rate.modelId,
        equivalent_usd: equivUsd,
        escalated: escalatedFromLocal,
      });

      return this.getSnapshot(monthKey);
    });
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
      totalSavedUsd = roundUsd(totalSavedUsd + c.savedUsd);
      totalCloudSpentUsd = roundUsd(totalCloudSpentUsd + c.cloudSpentUsd);
      totalLocalTokens = saturatingAddSafeInt(
        totalLocalTokens,
        saturatingAddSafeInt(c.localInputTokens, c.localOutputTokens),
      );
      totalCloudTokens = saturatingAddSafeInt(
        totalCloudTokens,
        saturatingAddSafeInt(c.cloudInputTokens, c.cloudOutputTokens),
      );
      totalLocalCalls = saturatingAddSafeInt(totalLocalCalls, c.localCalls);
      totalCloudCalls = saturatingAddSafeInt(totalCloudCalls, c.cloudCalls);
      totalEscalatedCalls = saturatingAddSafeInt(
        totalEscalatedCalls,
        c.escalatedCalls,
      );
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
      totalTokens > 0 && Number.isFinite(totalTokens)
        ? roundPct((totalLocalTokens / totalTokens) * 100)
        : totalCalls > 0 && Number.isFinite(totalCalls)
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
    await this.#enqueueOperation(async () => {
      if (this.#defaultReferenceModelId === safeModelId) {
        return;
      }
      const previousModelId = this.#defaultReferenceModelId;
      this.#defaultReferenceModelId = safeModelId;
      try {
        await this.#persistStateNow();
      } catch (error) {
        this.#defaultReferenceModelId = previousModelId;
        throw error;
      }
    });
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
    await this.#enqueueOperation(async () => {
      const previousBucket = this.#months.get(resolvedMonth);
      this.#months.delete(resolvedMonth);
      try {
        await this.#persistStateNow();
      } catch (error) {
        if (previousBucket) {
          this.#months.set(resolvedMonth, previousBucket);
        }
        throw error;
      }
    });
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
    return resolveCloudPricingRate(
      modelId,
      this.#pricingTable,
      this.#defaultReferenceModelId,
    ).rate;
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

  #enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#persistQueue.then(operation);
    // Keep the queue alive even if one operation fails.
    this.#persistQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async #persistStateNow(): Promise<void> {
    if (!this.#stateFilePath) {
      return;
    }
    const targetPath = this.#stateFilePath;
    await assertSafeLedgerPaths(targetPath);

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
      await writeFile(tmpPath, payload, {
        encoding: "utf8",
        mode: 0o600,
        flag: "wx",
      });
      await rename(tmpPath, targetPath);
    } catch (error) {
      await unlink(tmpPath).catch(() => undefined);
      throw error;
    }
  }
}

export function createSavingsLedger(
  options: SavingsLedgerOptions = {},
): SavingsLedger {
  return new SavingsLedger(options);
}
