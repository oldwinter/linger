import { ENTITY_CATEGORIES, type EntityCategory } from "./entity-categories";

export const HYBRID_TASK_KINDS = [
  "background_memory",
  "wiki_refresh",
  "proactive_shadow",
  "meeting_notes",
  "title_generation",
  "tool_review",
  "interactive_chat",
  "deep_coding",
  "task_delegation",
] as const;

export type HybridTaskKind = (typeof HYBRID_TASK_KINDS)[number];

export const PRIVACY_CLASSIFIER_ENGINES = ["l1_only", "hot_llm"] as const;

export type PrivacyClassifierEngine =
  (typeof PRIVACY_CLASSIFIER_ENGINES)[number];

export interface SessionAuditSummary {
  readonly session_id: string;
  readonly total_requests: number;
  readonly pseudonymized_count: number;
  readonly blocked_count: number;
  readonly allowed_count: number;
  readonly total_masked: number;
  readonly total_rehydrated: number;
  readonly entity_counts: Readonly<Partial<Record<EntityCategory, number>>>;
  readonly last_activity: string;
}

export interface AirlockAuditEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly action: "pseudonymize" | "block" | "allow";
  readonly endpoint?: string;
  readonly total_masked: number;
  readonly rehydrated_count: number;
  readonly entity_counts?: Readonly<Partial<Record<EntityCategory, number>>>;
  readonly blocked_reason?: string;
  readonly decision_choice?: string;
  readonly route_from?: string;
  readonly route_to?: string;
  readonly engine_used?: PrivacyClassifierEngine;
}

export interface ModelPricingRate {
  readonly modelId: string;
  readonly displayName: string;
  readonly inputUsdPerMillion: number;
  readonly outputUsdPerMillion: number;
}

export interface TaskSavingsBreakdown {
  readonly taskKind: HybridTaskKind;
  readonly localCalls: number;
  readonly cloudCalls: number;
  readonly escalatedCalls: number;
  readonly localInputTokens: number;
  readonly localOutputTokens: number;
  readonly cloudInputTokens: number;
  readonly cloudOutputTokens: number;
  readonly savedUsd: number;
  readonly cloudSpentUsd: number;
}

export interface SavingsCockpitSnapshot {
  readonly monthKey: string;
  readonly referenceModelId: string;
  readonly month_saved_usd: number;
  readonly total_saved_tokens: number;
  readonly local_offload_ratio_pct: number;
  readonly month_cloud_spent_usd: number;
  readonly total_local_calls: number;
  readonly total_cloud_calls: number;
  readonly total_escalated_calls: number;
  readonly per_task: readonly TaskSavingsBreakdown[];
  readonly updated_at: string;
}

export interface HybridRuntimeAvailability {
  readonly localModelAvailable: boolean;
  readonly memoryArbiterYielded: boolean;
  readonly effectiveLocalAvailable: boolean;
  readonly privacyAirlockEnabled: boolean;
  readonly activeLocalModelId: string | null;
  readonly activeLocalModelBytes: number;
  readonly updatedAt: string;
}

const VALID_ENTITY_CATEGORIES: ReadonlySet<string> = new Set(ENTITY_CATEGORIES);
const FORBIDDEN_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function nonNegativeFiniteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

export function nonNegativeFiniteInt(value: unknown): number {
  return Math.floor(nonNegativeFiniteNumber(value));
}

export function sanitizeEntityCountsMap(
  raw: unknown,
): Partial<Record<EntityCategory, number>> {
  if (!isPlainObject(raw)) return {};
  const counts: Partial<Record<EntityCategory, number>> = {};
  for (const [key, value] of Object.entries(raw)) {
    const normalizedKey = key.trim().toUpperCase();
    if (!VALID_ENTITY_CATEGORIES.has(normalizedKey)) continue;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      const cat = normalizedKey as EntityCategory;
      counts[cat] = (counts[cat] ?? 0) + Math.floor(value);
    }
  }
  return counts;
}

function isForbiddenObjectKey(key: string): boolean {
  const trimmed = key.trim();
  return (
    !trimmed ||
    FORBIDDEN_OBJECT_KEYS.has(key) ||
    FORBIDDEN_OBJECT_KEYS.has(trimmed) ||
    Object.prototype.hasOwnProperty.call(Object.prototype, key) ||
    Object.prototype.hasOwnProperty.call(Object.prototype, trimmed)
  );
}

export function sanitizeRecordNumberMap(raw: unknown): Record<string, number> {
  if (!isPlainObject(raw)) return {};
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isForbiddenObjectKey(key)) continue;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      counts[key] = Math.floor(value);
    }
  }
  return counts;
}

function normalizeTaskSavingsBreakdown(
  raw: unknown,
): TaskSavingsBreakdown | null {
  if (!isPlainObject(raw)) return null;
  const taskKind = nonEmptyTrimmed(raw.taskKind);
  if (!taskKind) return null;
  return {
    cloudCalls: nonNegativeFiniteInt(raw.cloudCalls),
    cloudInputTokens: nonNegativeFiniteInt(raw.cloudInputTokens),
    cloudOutputTokens: nonNegativeFiniteInt(raw.cloudOutputTokens),
    cloudSpentUsd: nonNegativeFiniteNumber(raw.cloudSpentUsd),
    escalatedCalls: nonNegativeFiniteInt(raw.escalatedCalls),
    localCalls: nonNegativeFiniteInt(raw.localCalls),
    localInputTokens: nonNegativeFiniteInt(raw.localInputTokens),
    localOutputTokens: nonNegativeFiniteInt(raw.localOutputTokens),
    savedUsd: nonNegativeFiniteNumber(raw.savedUsd),
    taskKind: taskKind as HybridTaskKind,
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Checks that a write-endpoint savings payload carries at least one valid
 * snapshot signal so `200 OK {}` is rejected instead of silently defaulting.
 */
export function hasValidSavingsSnapshotPayload(
  raw: unknown,
): raw is Record<string, unknown> {
  if (!isPlainObject(raw)) return false;
  return (
    nonEmptyTrimmed(raw.referenceModelId) !== undefined ||
    nonEmptyTrimmed(raw.reference_model_id) !== undefined ||
    nonEmptyTrimmed(raw.monthKey) !== undefined ||
    nonEmptyTrimmed(raw.month_key) !== undefined ||
    isFiniteNumber(raw.total_local_calls) ||
    isFiniteNumber(raw.total_cloud_calls) ||
    isFiniteNumber(raw.month_saved_usd) ||
    isFiniteNumber(raw.total_saved_tokens)
  );
}

/**
 * Normalizes a SavingsCockpitSnapshot payload strictly at the client boundary.
 * Rejects non-plain-object values (primitives, arrays, nullish) and drops
 * malformed per-task rows without ever triggering ToPrimitive coercion.
 */
export function normalizeSavingsCockpitSnapshot(
  raw: unknown,
): SavingsCockpitSnapshot | undefined {
  if (!isPlainObject(raw)) return undefined;
  const perTask: TaskSavingsBreakdown[] = [];
  if (Array.isArray(raw.per_task)) {
    for (const item of raw.per_task) {
      const normalized = normalizeTaskSavingsBreakdown(item);
      if (normalized) perTask.push(normalized);
    }
  }
  return {
    local_offload_ratio_pct: Math.min(
      100,
      nonNegativeFiniteNumber(raw.local_offload_ratio_pct),
    ),
    monthKey:
      nonEmptyTrimmed(raw.monthKey) ?? nonEmptyTrimmed(raw.month_key) ?? "",
    month_cloud_spent_usd: nonNegativeFiniteNumber(raw.month_cloud_spent_usd),
    month_saved_usd: nonNegativeFiniteNumber(raw.month_saved_usd),
    per_task: perTask,
    referenceModelId:
      nonEmptyTrimmed(raw.referenceModelId) ??
      nonEmptyTrimmed(raw.reference_model_id) ??
      "",
    total_cloud_calls: nonNegativeFiniteInt(raw.total_cloud_calls),
    total_escalated_calls: nonNegativeFiniteInt(raw.total_escalated_calls),
    total_local_calls: nonNegativeFiniteInt(raw.total_local_calls),
    total_saved_tokens: nonNegativeFiniteInt(raw.total_saved_tokens),
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
  };
}

/**
 * Strict boundary parser for savings write responses (`PUT /reference-model`):
 * requires structural snapshot signals before normalizing defaults.
 */
export function parseStrictSavingsCockpitSnapshot(
  raw: unknown,
): SavingsCockpitSnapshot | undefined {
  return hasValidSavingsSnapshotPayload(raw)
    ? normalizeSavingsCockpitSnapshot(raw)
    : undefined;
}

/**
 * Normalizes model pricing rate entries, dropping non-objects or rows with
 * missing/non-string identifiers so selectors never throw or render blanks.
 */
export function normalizeModelPricingRates(raw: unknown): ModelPricingRate[] {
  if (!Array.isArray(raw)) return [];
  const rates: ModelPricingRate[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const modelId = nonEmptyTrimmed(item.modelId);
    const displayName = nonEmptyTrimmed(item.displayName);
    if (!modelId || !displayName) continue;
    rates.push({
      displayName,
      inputUsdPerMillion: nonNegativeFiniteNumber(item.inputUsdPerMillion),
      modelId,
      outputUsdPerMillion: nonNegativeFiniteNumber(item.outputUsdPerMillion),
    });
  }
  return rates;
}

/**
 * Normalizes `session_audit` into finite numeric counters and a clean
 * entity-counts map so poisoned payloads like `{ toString: null }` can never
 * crash Room Chat or Privacy Airlock surfaces.
 */
export function normalizeSessionAuditSummary(
  raw: unknown,
): SessionAuditSummary {
  const record = isPlainObject(raw) ? raw : {};
  return {
    allowed_count: nonNegativeFiniteInt(record.allowed_count),
    blocked_count: nonNegativeFiniteInt(record.blocked_count),
    entity_counts: sanitizeEntityCountsMap(record.entity_counts),
    last_activity:
      typeof record.last_activity === "string" ? record.last_activity : "",
    pseudonymized_count: nonNegativeFiniteInt(record.pseudonymized_count),
    session_id: typeof record.session_id === "string" ? record.session_id : "",
    total_masked: nonNegativeFiniteInt(record.total_masked),
    total_rehydrated: nonNegativeFiniteInt(record.total_rehydrated),
    total_requests: nonNegativeFiniteInt(record.total_requests),
  };
}

/**
 * Normalizes `recent_events`, dropping non-objects or entries without a valid
 * string `id` and ensuring every counter and optional string field is safe.
 */
export function normalizeAirlockAuditEvents(raw: unknown): AirlockAuditEvent[] {
  if (!Array.isArray(raw)) return [];
  const events: AirlockAuditEvent[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const id = nonEmptyTrimmed(item.id);
    if (!id) continue;
    const action: AirlockAuditEvent["action"] =
      item.action === "pseudonymize" ||
      item.action === "block" ||
      item.action === "allow"
        ? item.action
        : "allow";
    const engineUsed: PrivacyClassifierEngine | undefined =
      item.engine_used === "l1_only" || item.engine_used === "hot_llm"
        ? item.engine_used
        : undefined;
    events.push({
      action,
      ...(typeof item.blocked_reason === "string"
        ? { blocked_reason: item.blocked_reason }
        : {}),
      ...(typeof item.decision_choice === "string"
        ? { decision_choice: item.decision_choice }
        : {}),
      ...(typeof item.endpoint === "string" ? { endpoint: item.endpoint } : {}),
      ...(engineUsed ? { engine_used: engineUsed } : {}),
      ...(isPlainObject(item.entity_counts)
        ? { entity_counts: sanitizeEntityCountsMap(item.entity_counts) }
        : {}),
      id,
      rehydrated_count: nonNegativeFiniteInt(item.rehydrated_count),
      ...(typeof item.route_from === "string"
        ? { route_from: item.route_from }
        : {}),
      ...(typeof item.route_to === "string" ? { route_to: item.route_to } : {}),
      timestamp: typeof item.timestamp === "string" ? item.timestamp : "",
      total_masked: nonNegativeFiniteInt(item.total_masked),
    });
  }
  return events;
}

export function normalizeHybridRuntimeAvailability(
  raw: unknown,
): HybridRuntimeAvailability | undefined {
  if (!isPlainObject(raw)) return undefined;
  return {
    activeLocalModelBytes: nonNegativeFiniteInt(raw.activeLocalModelBytes),
    activeLocalModelId:
      typeof raw.activeLocalModelId === "string"
        ? raw.activeLocalModelId
        : null,
    effectiveLocalAvailable: raw.effectiveLocalAvailable === true,
    localModelAvailable: raw.localModelAvailable === true,
    memoryArbiterYielded: raw.memoryArbiterYielded === true,
    privacyAirlockEnabled: raw.privacyAirlockEnabled === true,
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
  };
}
