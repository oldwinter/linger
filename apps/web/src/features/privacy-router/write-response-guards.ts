import { ENTITY_CATEGORIES, type EntityCategory } from "./entity-categories";
import {
  isPlainObject,
  nonEmptyTrimmed,
  nonNegativeFiniteInt,
  nonNegativeFiniteNumber,
  sanitizeRecordNumberMap,
  type PrivacyClassifierEngine,
} from "./overview-normalizer";

export const PRIVACY_POLICY_MODES = [
  "standard",
  "strict",
  "permissive",
  "off",
] as const;

export type PrivacyPolicyMode = (typeof PRIVACY_POLICY_MODES)[number];

export interface GlossaryEntry {
  readonly term: string;
  readonly category: EntityCategory;
  readonly case_sensitive?: boolean;
  readonly whole_word?: boolean;
}

export interface PrivacyPolicyState {
  readonly mode: PrivacyPolicyMode;
  readonly block_categories: readonly EntityCategory[];
  readonly max_high_risk_before_block: number;
  readonly local_classifier_enabled: boolean;
  readonly classifier_engine?: PrivacyClassifierEngine;
}

export interface PrivacyClassifierStatus {
  readonly active_engine: PrivacyClassifierEngine;
  readonly hot_llm_available: boolean;
  readonly hot_llm_model?: string;
  readonly hot_llm_endpoint?: string;
}

export interface PrivacyClassifierCompareSpan {
  readonly start_utf16: number;
  readonly end_utf16: number;
  readonly category: string;
  readonly label: string;
  readonly placeholder: string;
  readonly risk: string;
  readonly confidence: number;
  readonly source: string;
}

export interface PrivacyClassifierCompareTrack {
  readonly engine: PrivacyClassifierEngine;
  readonly available: boolean;
  readonly degraded: boolean;
  readonly model_id?: string;
  readonly detail?: string;
  readonly latency_ms: number;
  readonly finding_count: number;
  readonly entity_counts: Readonly<Record<string, number>>;
  readonly spans: readonly PrivacyClassifierCompareSpan[];
  readonly masked_text: string;
}

export interface PrivacyClassifierCompareDiff {
  readonly l1_baseline_count: number;
  readonly hot_llm_count: number;
  readonly only_hot_llm_count: number;
}

export interface PrivacyClassifierCompareResponse {
  readonly input_chars: number;
  readonly tracks: Readonly<
    Partial<Record<PrivacyClassifierEngine, PrivacyClassifierCompareTrack>>
  >;
  readonly diff: PrivacyClassifierCompareDiff;
  readonly classifier_status?: PrivacyClassifierStatus;
}

const VALID_POLICY_MODES: ReadonlySet<PrivacyPolicyMode> = new Set(
  PRIVACY_POLICY_MODES,
);

const VALID_ENTITY_CATEGORIES: ReadonlySet<string> = new Set(ENTITY_CATEGORIES);

export function normalizeClassifierEngine(
  policy:
    | Pick<PrivacyPolicyState, "classifier_engine" | "local_classifier_enabled">
    | null
    | undefined,
): PrivacyClassifierEngine {
  const raw = policy?.classifier_engine as string | undefined;
  if (raw === "l1_only") return "l1_only";
  if (raw === "hot_llm" || raw === "dedicated_ner" || raw === "cascade") {
    return "hot_llm";
  }
  return policy?.local_classifier_enabled ? "hot_llm" : "l1_only";
}

export function normalizePrivacyPolicyState(raw: unknown): PrivacyPolicyState {
  const record = isPlainObject(raw) ? raw : {};
  const mode: PrivacyPolicyMode =
    typeof record.mode === "string" &&
    VALID_POLICY_MODES.has(record.mode as PrivacyPolicyMode)
      ? (record.mode as PrivacyPolicyMode)
      : "standard";
  const blockCategories = Array.isArray(record.block_categories)
    ? record.block_categories.filter(
        (cat): cat is EntityCategory =>
          typeof cat === "string" && VALID_ENTITY_CATEGORIES.has(cat),
      )
    : [];
  const rawEngine = record.classifier_engine;
  const classifierEngine: PrivacyClassifierEngine | undefined =
    rawEngine === "l1_only" || rawEngine === "hot_llm" ? rawEngine : undefined;
  return {
    block_categories: blockCategories,
    ...(classifierEngine ? { classifier_engine: classifierEngine } : {}),
    local_classifier_enabled: record.local_classifier_enabled === true,
    max_high_risk_before_block: nonNegativeFiniteInt(
      record.max_high_risk_before_block,
    ),
    mode,
  };
}

/**
 * Strict boundary parser for `PATCH /policy` write responses: requires an
 * explicit valid `mode` so `200 OK {}` cannot silently downgrade active policy.
 */
export function parseStrictPrivacyPolicyState(
  raw: unknown,
): PrivacyPolicyState | null {
  if (
    !isPlainObject(raw) ||
    typeof raw.mode !== "string" ||
    !VALID_POLICY_MODES.has(raw.mode as PrivacyPolicyMode)
  ) {
    return null;
  }
  return normalizePrivacyPolicyState(raw);
}

export function normalizePrivacyClassifierStatus(
  raw: unknown,
): PrivacyClassifierStatus | undefined {
  if (
    !isPlainObject(raw) ||
    (raw.active_engine !== "hot_llm" && raw.active_engine !== "l1_only") ||
    typeof raw.hot_llm_available !== "boolean"
  ) {
    return undefined;
  }
  const hotModel = nonEmptyTrimmed(raw.hot_llm_model);
  const hotEndpoint = nonEmptyTrimmed(raw.hot_llm_endpoint);
  return {
    active_engine: raw.active_engine,
    hot_llm_available: raw.hot_llm_available,
    ...(hotModel ? { hot_llm_model: hotModel } : {}),
    ...(hotEndpoint ? { hot_llm_endpoint: hotEndpoint } : {}),
  };
}

function buildGlossaryEntry(
  item: Record<string, unknown>,
  term: string,
  normalizedCategory: string,
): GlossaryEntry {
  const category: EntityCategory = VALID_ENTITY_CATEGORIES.has(
    normalizedCategory,
  )
    ? (normalizedCategory as EntityCategory)
    : "CUSTOM_TERM";
  return {
    category,
    ...(typeof item.case_sensitive === "boolean"
      ? { case_sensitive: item.case_sensitive }
      : {}),
    term,
    ...(typeof item.whole_word === "boolean"
      ? { whole_word: item.whole_word }
      : {}),
  };
}

export function sanitizeGlossaryEntries(raw: unknown): GlossaryEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: GlossaryEntry[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const term = nonEmptyTrimmed(item.term);
    if (!term || typeof item.category !== "string") continue;
    entries.push(
      buildGlossaryEntry(item, term, item.category.trim().toUpperCase()),
    );
  }
  return entries;
}

/**
 * Strict boundary parser for `PUT /privacy-router/glossary` write responses:
 * permits an empty array (when removing the last term) while failing closed
 * whenever any element is non-object or lacks a non-empty string `term` and
 * `category`.
 */
export function parseStrictGlossaryEntries(
  raw: unknown,
): GlossaryEntry[] | null {
  if (!Array.isArray(raw)) return null;
  const entries: GlossaryEntry[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) return null;
    const term = nonEmptyTrimmed(item.term);
    const rawCategory = nonEmptyTrimmed(item.category);
    if (!term || !rawCategory) return null;
    entries.push(buildGlossaryEntry(item, term, rawCategory.toUpperCase()));
  }
  return entries;
}

function normalizePrivacyClassifierCompareTrack(
  raw: unknown,
  fallbackEngine: PrivacyClassifierEngine,
  strict = false,
): PrivacyClassifierCompareTrack | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (strict && typeof raw.masked_text !== "string") return undefined;
  const engine: PrivacyClassifierEngine =
    raw.engine === "hot_llm" || raw.engine === "l1_only"
      ? raw.engine
      : fallbackEngine;
  const modelId = nonEmptyTrimmed(raw.model_id);
  const detail = typeof raw.detail === "string" ? raw.detail : undefined;
  const spans: PrivacyClassifierCompareSpan[] = Array.isArray(raw.spans)
    ? raw.spans.filter((span): span is PrivacyClassifierCompareSpan =>
        isPlainObject(span),
      )
    : [];
  return {
    available: raw.available === true,
    degraded: raw.degraded === true,
    ...(detail !== undefined ? { detail } : {}),
    engine,
    entity_counts: sanitizeRecordNumberMap(raw.entity_counts),
    finding_count: nonNegativeFiniteInt(raw.finding_count),
    latency_ms: nonNegativeFiniteNumber(raw.latency_ms),
    masked_text: typeof raw.masked_text === "string" ? raw.masked_text : "",
    ...(modelId ? { model_id: modelId } : {}),
    spans,
  };
}

function buildPrivacyClassifierCompareResponse(
  raw: unknown,
  strict: boolean,
): PrivacyClassifierCompareResponse | null {
  if (!isPlainObject(raw) || !isPlainObject(raw.tracks)) return null;
  const l1Only = normalizePrivacyClassifierCompareTrack(
    raw.tracks.l1_only,
    "l1_only",
    strict,
  );
  const hotLlm = normalizePrivacyClassifierCompareTrack(
    raw.tracks.hot_llm,
    "hot_llm",
    strict,
  );
  if (!l1Only && !hotLlm) return null;
  const tracks: Partial<
    Record<PrivacyClassifierEngine, PrivacyClassifierCompareTrack>
  > = {
    ...(l1Only ? { l1_only: l1Only } : {}),
    ...(hotLlm ? { hot_llm: hotLlm } : {}),
  };
  const rawDiff = isPlainObject(raw.diff) ? raw.diff : {};
  const classifierStatus = normalizePrivacyClassifierStatus(
    raw.classifier_status,
  );
  return {
    ...(classifierStatus ? { classifier_status: classifierStatus } : {}),
    diff: {
      hot_llm_count: nonNegativeFiniteInt(rawDiff.hot_llm_count),
      l1_baseline_count: nonNegativeFiniteInt(rawDiff.l1_baseline_count),
      only_hot_llm_count: nonNegativeFiniteInt(rawDiff.only_hot_llm_count),
    },
    input_chars: nonNegativeFiniteInt(raw.input_chars),
    tracks,
  };
}

/**
 * Normalizes dry-run classifier compare responses for defensive UI rendering so
 * `200 OK null`, non-object bodies, or object-typed `tracks.*.masked_text`
 * never throw V8 errors or React child crashes.
 */
export function normalizePrivacyClassifierCompareResponse(
  raw: unknown,
): PrivacyClassifierCompareResponse | null {
  return buildPrivacyClassifierCompareResponse(raw, false);
}

/**
 * Strict boundary parser for `POST /privacy-router/compare` responses:
 * requires at least one track with a string `masked_text` and omits
 * `classifier_status` whenever absent or invalid instead of fabricating one.
 */
export function parseStrictPrivacyClassifierCompareResponse(
  raw: unknown,
): PrivacyClassifierCompareResponse | null {
  return buildPrivacyClassifierCompareResponse(raw, true);
}
