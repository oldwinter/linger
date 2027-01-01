import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";
import { ENTITY_CATEGORIES, type EntityCategory } from "./entity-categories";

export { ENTITY_CATEGORIES, type EntityCategory };

export const PRIVACY_POLICY_MODES = [
  "standard",
  "strict",
  "permissive",
  "off",
] as const;

export type PrivacyPolicyMode = (typeof PRIVACY_POLICY_MODES)[number];

export type DecisionChoice =
  | "pseudonymize_and_send"
  | "fallback_local"
  | "abort";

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

export interface GlossaryEntry {
  readonly term: string;
  readonly category: EntityCategory;
  readonly case_sensitive?: boolean;
  readonly whole_word?: boolean;
}

export const PRIVACY_CLASSIFIER_ENGINES = ["l1_only", "hot_llm"] as const;

export type PrivacyClassifierEngine =
  (typeof PRIVACY_CLASSIFIER_ENGINES)[number];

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
  readonly classifier_status: PrivacyClassifierStatus;
}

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

export interface PendingAirlockDecision {
  readonly decision_id: string;
  readonly session_id: string;
  readonly room_id?: string;
  readonly run_id?: string;
  readonly task_id?: string;
  readonly origin_verified?: boolean;
  readonly endpoint: string;
  readonly reason: string;
  readonly entity_counts: Readonly<Partial<Record<EntityCategory, number>>>;
  readonly choices: readonly DecisionChoice[];
  readonly in_flight?: boolean;
  readonly created_at: string;
}

export type AirlockAutoResumeReason =
  | "verified_origin"
  | "in_flight_resumed_directly"
  | "missing_origin_context"
  | "denied_or_aborted"
  | "legacy_no_receipt"
  | "invalid_receipt";

export interface AirlockDecisionReceipt {
  readonly decision_id: string;
  readonly choice: DecisionChoice;
  readonly in_flight: boolean;
  readonly room_id?: string;
  readonly run_id?: string;
  readonly task_id?: string;
  readonly session_id?: string;
  readonly origin_verified: boolean;
  readonly auto_resume_allowed: boolean;
  readonly auto_resume_reason: AirlockAutoResumeReason;
}

const VALID_AUTO_RESUME_REASONS: ReadonlySet<AirlockAutoResumeReason> = new Set(
  [
    "verified_origin",
    "in_flight_resumed_directly",
    "missing_origin_context",
    "denied_or_aborted",
    "legacy_no_receipt",
    "invalid_receipt",
  ],
);

function nonEmptyTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Normalizes a decision-submit response into a fail-closed structured receipt.
 * Bare HTTP 204 responses, empty payloads, or legacy Daemons missing explicit
 * `auto_resume_allowed` metadata always resolve to `auto_resume_allowed: false`.
 */
export function normalizeAirlockDecisionReceipt(
  raw: unknown,
  fallback: {
    readonly decisionId: string;
    readonly choice: DecisionChoice;
  },
): AirlockDecisionReceipt {
  const defaultReason: AirlockAutoResumeReason =
    fallback.choice === "pseudonymize_and_send"
      ? "legacy_no_receipt"
      : "denied_or_aborted";
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      decision_id: fallback.decisionId,
      choice: fallback.choice,
      in_flight: false,
      origin_verified: false,
      auto_resume_allowed: false,
      auto_resume_reason: defaultReason,
    };
  }

  const record = raw as Record<string, unknown>;
  const returnedDecisionId = nonEmptyTrimmed(record.decision_id);
  if (returnedDecisionId && returnedDecisionId !== fallback.decisionId) {
    return {
      decision_id: fallback.decisionId,
      choice: fallback.choice,
      in_flight: false,
      origin_verified: false,
      auto_resume_allowed: false,
      auto_resume_reason: "invalid_receipt",
    };
  }

  const inFlight =
    record.in_flight === true || record.resumed_in_flight === true;
  const roomId = nonEmptyTrimmed(record.room_id);
  const runId = nonEmptyTrimmed(record.run_id);
  const taskId = nonEmptyTrimmed(record.task_id);
  const sessionId = nonEmptyTrimmed(record.session_id);
  const originVerified =
    record.origin_verified === true && Boolean(roomId || runId || taskId);
  const hasExplicitReceipt = typeof record.auto_resume_allowed === "boolean";
  const rawReason = nonEmptyTrimmed(record.auto_resume_reason) as
    | AirlockAutoResumeReason
    | undefined;
  const validRawReason =
    rawReason && VALID_AUTO_RESUME_REASONS.has(rawReason)
      ? rawReason
      : undefined;

  let autoResumeAllowed = false;
  let autoResumeReason: AirlockAutoResumeReason;
  if (fallback.choice !== "pseudonymize_and_send") {
    autoResumeReason = "denied_or_aborted";
  } else if (inFlight) {
    autoResumeReason = "in_flight_resumed_directly";
  } else if (!hasExplicitReceipt) {
    autoResumeReason = "legacy_no_receipt";
  } else if (
    record.auto_resume_allowed === true &&
    originVerified &&
    Boolean(roomId) &&
    Boolean(runId) &&
    Boolean(sessionId)
  ) {
    autoResumeAllowed = true;
    autoResumeReason = "verified_origin";
  } else {
    autoResumeReason =
      validRawReason && validRawReason !== "verified_origin"
        ? validRawReason
        : "missing_origin_context";
  }

  return {
    decision_id: fallback.decisionId,
    choice: fallback.choice,
    in_flight: inFlight,
    ...(originVerified && roomId ? { room_id: roomId } : {}),
    ...(originVerified && runId ? { run_id: runId } : {}),
    ...(originVerified && taskId ? { task_id: taskId } : {}),
    ...(sessionId ? { session_id: sessionId } : {}),
    origin_verified: originVerified,
    auto_resume_allowed: autoResumeAllowed,
    auto_resume_reason: autoResumeReason,
  };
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

export interface PrivacyRouterOverview {
  readonly computer_id: string;
  readonly policy: PrivacyPolicyState;
  readonly glossary: readonly GlossaryEntry[];
  readonly session_audit: SessionAuditSummary;
  readonly pending_decisions: readonly PendingAirlockDecision[];
  readonly recent_events?: readonly AirlockAuditEvent[];
  readonly savings: SavingsCockpitSnapshot;
  readonly pricing_models: readonly ModelPricingRate[];
  readonly runtime_availability?: HybridRuntimeAvailability;
  readonly classifier_status?: PrivacyClassifierStatus;
}

export class PrivacyRouterApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(options: {
    readonly status: number;
    readonly message: string;
    readonly code?: string;
  }) {
    super(options.message);
    this.name = "PrivacyRouterApiError";
    this.status = options.status;
    this.code = options.code;
  }
}

export interface PrivacyRouterClient {
  getOverview(signal?: AbortSignal): Promise<PrivacyRouterOverview>;
  updatePrivacyPolicy(
    patch: Partial<PrivacyPolicyState>,
  ): Promise<PrivacyPolicyState>;
  updateGlossary(
    entries: readonly GlossaryEntry[],
  ): Promise<readonly GlossaryEntry[]>;
  purgeSessionVault(sessionId: string): Promise<void>;
  submitDecision(
    decisionId: string,
    choice: DecisionChoice,
  ): Promise<AirlockDecisionReceipt | void>;
  setReferenceModel(modelId: string): Promise<SavingsCockpitSnapshot>;
  compareClassifiers?(text: string): Promise<PrivacyClassifierCompareResponse>;
}

export interface PrivacyRouterClientOptions {
  readonly tenantId: string;
  readonly computerId: string;
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

function buildRouteBase(
  baseUrl: string | undefined,
  tenantId: string,
  computerId: string,
): string {
  const base = resolveTeamHubBaseUrl(baseUrl);
  const path = `v0/tenants/${encodeURIComponent(tenantId)}/local-computers/${encodeURIComponent(computerId)}/privacy-router`;
  return new URL(path, base).toString().replace(/\/+$/, "");
}

const VALID_DECISION_CHOICES: ReadonlySet<DecisionChoice> = new Set([
  "pseudonymize_and_send",
  "fallback_local",
  "abort",
]);

const VALID_POLICY_MODES: ReadonlySet<PrivacyPolicyMode> = new Set(
  PRIVACY_POLICY_MODES,
);

const VALID_ENTITY_CATEGORIES: ReadonlySet<string> = new Set(ENTITY_CATEGORIES);

export function isPlainObject(
  value: unknown,
): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function createInvalidPrivacyResponseError(
  status = 502,
): PrivacyRouterApiError {
  return new PrivacyRouterApiError({
    status,
    code: "INVALID_RESPONSE",
    message: "",
  });
}

function nonNegativeFiniteNumber(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function nonNegativeFiniteInt(value: unknown): number {
  return Math.floor(nonNegativeFiniteNumber(value));
}

function sanitizeEntityCountsMap(
  raw: unknown,
): Partial<Record<EntityCategory, number>> {
  if (!isPlainObject(raw)) return {};
  const counts: Partial<Record<EntityCategory, number>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!VALID_ENTITY_CATEGORIES.has(key)) continue;
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      counts[key as EntityCategory] = Math.floor(value);
    }
  }
  return counts;
}

function sanitizeRecordNumberMap(raw: unknown): Record<string, number> {
  if (!isPlainObject(raw)) return {};
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      counts[key] = Math.floor(value);
    }
  }
  return counts;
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

export function normalizePrivacyClassifierStatus(
  raw: unknown,
): PrivacyClassifierStatus | undefined {
  if (!isPlainObject(raw)) return undefined;
  const activeEngine: PrivacyClassifierEngine =
    raw.active_engine === "hot_llm" ? "hot_llm" : "l1_only";
  const hotModel = nonEmptyTrimmed(raw.hot_llm_model);
  const hotEndpoint = nonEmptyTrimmed(raw.hot_llm_endpoint);
  return {
    active_engine: activeEngine,
    hot_llm_available: raw.hot_llm_available === true,
    ...(hotModel ? { hot_llm_model: hotModel } : {}),
    ...(hotEndpoint ? { hot_llm_endpoint: hotEndpoint } : {}),
  };
}

export function sanitizeGlossaryEntries(raw: unknown): GlossaryEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: GlossaryEntry[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const term = nonEmptyTrimmed(item.term);
    if (!term || typeof item.category !== "string") continue;
    const normalizedCat = item.category.trim().toUpperCase();
    const category: EntityCategory = VALID_ENTITY_CATEGORIES.has(normalizedCat)
      ? (normalizedCat as EntityCategory)
      : "CUSTOM_TERM";
    entries.push({
      category,
      ...(typeof item.case_sensitive === "boolean"
        ? { case_sensitive: item.case_sensitive }
        : {}),
      term,
      ...(typeof item.whole_word === "boolean"
        ? { whole_word: item.whole_word }
        : {}),
    });
  }
  return entries;
}

/**
 * Validates pending Airlock decision items: requires plain objects with string
 * `decision_id` and string `endpoint`, strips non-string `room_id` (marking
 * origin unverified), and sanitizes nested fields so malformed payloads can
 * never throw during rendering.
 */
export function sanitizePendingAirlockDecisions(
  raw: unknown,
): PendingAirlockDecision[] {
  if (!Array.isArray(raw)) return [];
  const decisions: PendingAirlockDecision[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const decisionId = nonEmptyTrimmed(item.decision_id);
    if (!decisionId || typeof item.endpoint !== "string") continue;
    const roomId = nonEmptyTrimmed(item.room_id);
    const runId = nonEmptyTrimmed(item.run_id);
    const taskId = nonEmptyTrimmed(item.task_id);
    const choices = Array.isArray(item.choices)
      ? item.choices.filter(
          (choice): choice is DecisionChoice =>
            typeof choice === "string" &&
            VALID_DECISION_CHOICES.has(choice as DecisionChoice),
        )
      : [];
    decisions.push({
      choices,
      created_at: typeof item.created_at === "string" ? item.created_at : "",
      decision_id: decisionId,
      endpoint: item.endpoint,
      entity_counts: sanitizeEntityCountsMap(item.entity_counts),
      ...(typeof item.in_flight === "boolean"
        ? { in_flight: item.in_flight }
        : {}),
      origin_verified: Boolean(roomId) && item.origin_verified === true,
      reason: typeof item.reason === "string" ? item.reason : "",
      ...(roomId ? { room_id: roomId } : {}),
      ...(runId ? { run_id: runId } : {}),
      session_id: typeof item.session_id === "string" ? item.session_id : "",
      ...(taskId ? { task_id: taskId } : {}),
    });
  }
  return decisions;
}

function normalizePrivacyClassifierCompareTrack(
  raw: unknown,
  fallbackEngine: PrivacyClassifierEngine,
): PrivacyClassifierCompareTrack | undefined {
  if (!isPlainObject(raw)) return undefined;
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

/**
 * Normalizes dry-run classifier compare responses so `200 OK null`, non-object
 * bodies, or object-typed `tracks.*.masked_text` never throw V8 errors or
 * React child crashes.
 */
export function normalizePrivacyClassifierCompareResponse(
  raw: unknown,
): PrivacyClassifierCompareResponse | null {
  if (!isPlainObject(raw)) return null;
  const rawTracks = isPlainObject(raw.tracks) ? raw.tracks : {};
  const l1Only = normalizePrivacyClassifierCompareTrack(
    rawTracks.l1_only,
    "l1_only",
  );
  const hotLlm = normalizePrivacyClassifierCompareTrack(
    rawTracks.hot_llm,
    "hot_llm",
  );
  const tracks: Partial<
    Record<PrivacyClassifierEngine, PrivacyClassifierCompareTrack>
  > = {
    ...(l1Only ? { l1_only: l1Only } : {}),
    ...(hotLlm ? { hot_llm: hotLlm } : {}),
  };
  const rawDiff = isPlainObject(raw.diff) ? raw.diff : {};
  const classifierStatus = normalizePrivacyClassifierStatus(
    raw.classifier_status,
  ) ?? {
    active_engine: "l1_only",
    hot_llm_available: false,
  };
  return {
    classifier_status: classifierStatus,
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
 * Safely merges an updated savings snapshot into a cached overview without
 * crashing when either `updatedSavings` or `current.savings` is nullish or
 * malformed.
 */
export function mergeUpdatedSavingsSnapshot(
  current: PrivacyRouterOverview,
  updatedSavings: unknown,
): PrivacyRouterOverview {
  if (!isPlainObject(updatedSavings)) return current;
  const nextSavings = {
    ...(updatedSavings as unknown as SavingsCockpitSnapshot),
    per_task: Array.isArray(updatedSavings.per_task)
      ? (updatedSavings.per_task as SavingsCockpitSnapshot["per_task"])
      : [],
  };
  const existing = isPlainObject(current.savings) ? current.savings : null;
  if (!existing) {
    return { ...current, savings: nextSavings };
  }
  const incomingEmpty =
    nonNegativeFiniteNumber(nextSavings.total_local_calls) === 0 &&
    nonNegativeFiniteNumber(nextSavings.total_cloud_calls) === 0 &&
    nonNegativeFiniteNumber(nextSavings.total_saved_tokens) === 0 &&
    nonNegativeFiniteNumber(nextSavings.month_saved_usd) === 0;
  const existingHasData =
    nonNegativeFiniteNumber(existing.total_local_calls) > 0 ||
    nonNegativeFiniteNumber(existing.total_cloud_calls) > 0 ||
    nonNegativeFiniteNumber(existing.total_saved_tokens) > 0 ||
    nonNegativeFiniteNumber(existing.month_saved_usd) > 0;
  if (incomingEmpty && existingHasData) {
    return {
      ...current,
      savings: {
        ...current.savings,
        referenceModelId:
          typeof nextSavings.referenceModelId === "string"
            ? nextSavings.referenceModelId
            : current.savings.referenceModelId,
      },
    };
  }
  return { ...current, savings: nextSavings };
}

async function parseJsonOrThrow<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let code: string | undefined;
    let message = `Request failed with HTTP ${String(response.status)}`;
    try {
      const payload: unknown = await response.json();
      if (isPlainObject(payload) && isPlainObject(payload.error)) {
        if (typeof payload.error.message === "string") {
          message = payload.error.message;
        }
        if (typeof payload.error.code === "string") {
          code = payload.error.code;
        }
      }
    } catch {
      // Fall back to status-based message when error body is not JSON.
    }
    throw new PrivacyRouterApiError({
      status: response.status,
      message,
      code,
    });
  }
  if (response.status === 204) {
    return undefined as T;
  }
  try {
    return (await response.json()) as T;
  } catch {
    throw createInvalidPrivacyResponseError(response.status);
  }
}

export function normalizePrivacyRouterOverview(
  raw: PrivacyRouterOverview | null | undefined,
): PrivacyRouterOverview {
  const safeRaw: Record<string, unknown> = isPlainObject(raw) ? raw : {};
  const savings = isPlainObject(safeRaw.savings)
    ? (safeRaw.savings as unknown as SavingsCockpitSnapshot)
    : undefined;
  const classifierStatus = normalizePrivacyClassifierStatus(
    safeRaw.classifier_status,
  );
  return {
    ...safeRaw,
    ...(classifierStatus ? { classifier_status: classifierStatus } : {}),
    computer_id:
      typeof safeRaw.computer_id === "string" ? safeRaw.computer_id : "",
    glossary: sanitizeGlossaryEntries(safeRaw.glossary),
    pending_decisions: sanitizePendingAirlockDecisions(
      safeRaw.pending_decisions,
    ),
    policy: normalizePrivacyPolicyState(safeRaw.policy),
    pricing_models: Array.isArray(safeRaw.pricing_models)
      ? safeRaw.pricing_models.filter((item): item is ModelPricingRate =>
          isPlainObject(item),
        )
      : [],
    recent_events: Array.isArray(safeRaw.recent_events)
      ? safeRaw.recent_events.filter((item): item is AirlockAuditEvent =>
          isPlainObject(item),
        )
      : [],
    savings: savings
      ? {
          ...savings,
          per_task: Array.isArray(savings.per_task) ? savings.per_task : [],
        }
      : savings,
  } as unknown as PrivacyRouterOverview;
}

export function createPrivacyRouterClient(
  options: PrivacyRouterClientOptions,
): PrivacyRouterClient {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const routeBase = buildRouteBase(
    options.baseUrl,
    options.tenantId,
    options.computerId,
  );

  async function requestJson<T>(
    suffix: string,
    init?: RequestInit,
  ): Promise<T> {
    const response = await fetchFn(`${routeBase}${suffix}`, {
      credentials: "include",
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    return parseJsonOrThrow<T>(response);
  }

  return {
    async getOverview(signal?: AbortSignal) {
      const raw = await requestJson<unknown>("", {
        method: "GET",
        signal,
      });
      if (!isPlainObject(raw)) {
        throw createInvalidPrivacyResponseError(200);
      }
      return normalizePrivacyRouterOverview(
        raw as unknown as PrivacyRouterOverview,
      );
    },
    async updatePrivacyPolicy(patch: Partial<PrivacyPolicyState>) {
      const raw = await requestJson<unknown>("/policy", {
        method: "PATCH",
        body: JSON.stringify(patch),
      });
      if (!isPlainObject(raw)) {
        throw createInvalidPrivacyResponseError(200);
      }
      return normalizePrivacyPolicyState(raw);
    },
    async updateGlossary(entries: readonly GlossaryEntry[]) {
      const raw = await requestJson<unknown>("/glossary", {
        method: "PUT",
        body: JSON.stringify({ entries }),
      });
      if (!Array.isArray(raw)) {
        throw createInvalidPrivacyResponseError(200);
      }
      return sanitizeGlossaryEntries(raw);
    },
    async purgeSessionVault(sessionId: string) {
      await requestJson<void>(
        `/sessions/${encodeURIComponent(sessionId)}/vault`,
        {
          method: "DELETE",
        },
      );
    },
    async submitDecision(decisionId: string, choice: DecisionChoice) {
      const response = await fetchFn(
        `${routeBase}/decisions/${encodeURIComponent(decisionId)}`,
        {
          credentials: "include",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ choice }),
        },
      );
      if (!response.ok) {
        await parseJsonOrThrow<never>(response);
      }
      if (response.status === 204) {
        return normalizeAirlockDecisionReceipt(undefined, {
          decisionId,
          choice,
        });
      }
      let raw: unknown = undefined;
      try {
        const text = await response.text();
        if (text.trim().length > 0) {
          raw = JSON.parse(text) as unknown;
        }
      } catch {
        raw = undefined;
      }
      return normalizeAirlockDecisionReceipt(raw, { decisionId, choice });
    },
    async setReferenceModel(modelId: string) {
      const raw = await requestJson<unknown>("/savings/reference-model", {
        method: "PUT",
        body: JSON.stringify({ model_id: modelId }),
      });
      if (!isPlainObject(raw)) {
        throw createInvalidPrivacyResponseError(200);
      }
      return {
        ...(raw as unknown as SavingsCockpitSnapshot),
        per_task: Array.isArray(raw.per_task)
          ? (raw.per_task as SavingsCockpitSnapshot["per_task"])
          : [],
      };
    },
    async compareClassifiers(text: string) {
      const raw = await requestJson<unknown>("/compare", {
        method: "POST",
        body: JSON.stringify({ text }),
      });
      const normalized = normalizePrivacyClassifierCompareResponse(raw);
      if (!normalized) {
        throw createInvalidPrivacyResponseError(200);
      }
      return normalized;
    },
  };
}
