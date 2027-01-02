import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";
import { hasUnsafeErrorDetail } from "@/lib/safe-error-detail";
import { ENTITY_CATEGORIES, type EntityCategory } from "./entity-categories";
import {
  HYBRID_TASK_KINDS,
  isPlainObject,
  nonEmptyTrimmed,
  nonNegativeFiniteInt,
  nonNegativeFiniteNumber,
  normalizeAirlockAuditEvents,
  normalizeHybridRuntimeAvailability,
  normalizeModelPricingRates,
  normalizeSavingsCockpitSnapshot,
  normalizeSessionAuditSummary,
  parseStrictSavingsCockpitSnapshot,
  PRIVACY_CLASSIFIER_ENGINES,
  sanitizeEntityCountsMap,
  sanitizeRecordNumberMap,
  type AirlockAuditEvent,
  type HybridRuntimeAvailability,
  type HybridTaskKind,
  type ModelPricingRate,
  type PrivacyClassifierEngine,
  type SavingsCockpitSnapshot,
  type SessionAuditSummary,
  type TaskSavingsBreakdown,
} from "./overview-normalizer";

export {
  ENTITY_CATEGORIES,
  HYBRID_TASK_KINDS,
  isPlainObject,
  normalizeAirlockAuditEvents,
  normalizeModelPricingRates,
  normalizeSavingsCockpitSnapshot,
  normalizeSessionAuditSummary,
  parseStrictSavingsCockpitSnapshot,
  PRIVACY_CLASSIFIER_ENGINES,
  type AirlockAuditEvent,
  type EntityCategory,
  type HybridRuntimeAvailability,
  type HybridTaskKind,
  type ModelPricingRate,
  type PrivacyClassifierEngine,
  type SavingsCockpitSnapshot,
  type SessionAuditSummary,
  type TaskSavingsBreakdown,
};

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

function sanitizePrivacyRouterErrorMessage(
  rawMessage: unknown,
  code: string | undefined,
): string {
  if (code === "DAEMON_PROXY_FAILED") return "";
  if (typeof rawMessage !== "string") return "";
  const trimmed = rawMessage.trim();
  if (!trimmed || hasUnsafeErrorDetail(trimmed)) return "";
  return trimmed;
}

export class PrivacyRouterApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(options: {
    readonly status: number;
    readonly message: string;
    readonly code?: string;
  }) {
    super(sanitizePrivacyRouterErrorMessage(options.message, options.code));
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

export function createInvalidPrivacyResponseError(
  status = 502,
): PrivacyRouterApiError {
  return new PrivacyRouterApiError({
    status,
    code: "INVALID_RESPONSE",
    message: "",
  });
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

/**
 * Safely merges an updated savings snapshot into a cached overview without
 * crashing when either `updatedSavings` or `current.savings` is nullish or
 * malformed.
 */
export function mergeUpdatedSavingsSnapshot(
  current: PrivacyRouterOverview,
  updatedSavings: unknown,
): PrivacyRouterOverview {
  const nextSavings = normalizeSavingsCockpitSnapshot(updatedSavings);
  if (!nextSavings) return current;
  const existing = normalizeSavingsCockpitSnapshot(current.savings);
  if (!existing) {
    return { ...current, savings: nextSavings };
  }
  const incomingEmpty =
    nextSavings.total_local_calls === 0 &&
    nextSavings.total_cloud_calls === 0 &&
    nextSavings.total_saved_tokens === 0 &&
    nextSavings.month_saved_usd === 0;
  const existingHasData =
    existing.total_local_calls > 0 ||
    existing.total_cloud_calls > 0 ||
    existing.total_saved_tokens > 0 ||
    existing.month_saved_usd > 0;
  if (incomingEmpty && existingHasData) {
    return {
      ...current,
      savings: {
        ...existing,
        referenceModelId:
          nextSavings.referenceModelId || existing.referenceModelId,
      },
    };
  }
  return { ...current, savings: nextSavings };
}

async function parseJsonOrThrow<T>(response: Response): Promise<T> {
  if (!response.ok) {
    let code: string | undefined;
    let message = "";
    try {
      const payload: unknown = await response.json();
      if (isPlainObject(payload) && isPlainObject(payload.error)) {
        if (typeof payload.error.code === "string") {
          code = payload.error.code;
        }
        if (typeof payload.error.message === "string") {
          message = payload.error.message;
        }
      }
    } catch {
      // Leave message empty so sanitized UI fallbacks apply when error body is not JSON.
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
  const savings = normalizeSavingsCockpitSnapshot(safeRaw.savings);
  const classifierStatus = normalizePrivacyClassifierStatus(
    safeRaw.classifier_status,
  );
  const runtimeAvailability = normalizeHybridRuntimeAvailability(
    safeRaw.runtime_availability,
  );
  return {
    ...(classifierStatus ? { classifier_status: classifierStatus } : {}),
    computer_id:
      typeof safeRaw.computer_id === "string" ? safeRaw.computer_id : "",
    glossary: sanitizeGlossaryEntries(safeRaw.glossary),
    pending_decisions: sanitizePendingAirlockDecisions(
      safeRaw.pending_decisions,
    ),
    policy: normalizePrivacyPolicyState(safeRaw.policy),
    pricing_models: normalizeModelPricingRates(safeRaw.pricing_models),
    recent_events: normalizeAirlockAuditEvents(safeRaw.recent_events),
    ...(runtimeAvailability
      ? { runtime_availability: runtimeAvailability }
      : {}),
    savings,
    session_audit: normalizeSessionAuditSummary(safeRaw.session_audit),
  } as unknown as PrivacyRouterOverview;
}

async function parseOptionalObjectResponse(
  response: Response,
): Promise<Record<string, unknown> | undefined> {
  if (!response.ok) {
    await parseJsonOrThrow<never>(response);
  }
  if (response.status === 204) return undefined;
  const trimmed = (await response.text()).trim();
  if (trimmed.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    throw createInvalidPrivacyResponseError(response.status);
  }
  if (!isPlainObject(parsed)) {
    throw createInvalidPrivacyResponseError(response.status);
  }
  return parsed;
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

  async function requestJsonWithStatus<T>(
    suffix: string,
    init?: RequestInit,
  ): Promise<{ readonly data: T; readonly status: number }> {
    const response = await fetchFn(`${routeBase}${suffix}`, {
      credentials: "include",
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });
    return {
      data: await parseJsonOrThrow<T>(response),
      status: response.status,
    };
  }

  return {
    async getOverview(signal?: AbortSignal) {
      const { data: raw, status } = await requestJsonWithStatus<unknown>("", {
        method: "GET",
        signal,
      });
      if (!isPlainObject(raw)) {
        throw createInvalidPrivacyResponseError(status);
      }
      return normalizePrivacyRouterOverview(
        raw as unknown as PrivacyRouterOverview,
      );
    },
    async updatePrivacyPolicy(patch: Partial<PrivacyPolicyState>) {
      const { data: raw, status } = await requestJsonWithStatus<unknown>(
        "/policy",
        {
          method: "PATCH",
          body: JSON.stringify(patch),
        },
      );
      const parsed = parseStrictPrivacyPolicyState(raw);
      if (!parsed) {
        throw createInvalidPrivacyResponseError(status);
      }
      return parsed;
    },
    async updateGlossary(entries: readonly GlossaryEntry[]) {
      const { data: raw, status } = await requestJsonWithStatus<unknown>(
        "/glossary",
        {
          method: "PUT",
          body: JSON.stringify({ entries }),
        },
      );
      if (!Array.isArray(raw)) {
        throw createInvalidPrivacyResponseError(status);
      }
      return sanitizeGlossaryEntries(raw);
    },
    async purgeSessionVault(sessionId: string) {
      const response = await fetchFn(
        `${routeBase}/sessions/${encodeURIComponent(sessionId)}/vault`,
        {
          credentials: "include",
          method: "DELETE",
          headers: {
            "Content-Type": "application/json",
          },
        },
      );
      await parseOptionalObjectResponse(response);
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
      const parsed = await parseOptionalObjectResponse(response);
      return normalizeAirlockDecisionReceipt(parsed, { decisionId, choice });
    },
    async setReferenceModel(modelId: string) {
      const { data: raw, status } = await requestJsonWithStatus<unknown>(
        "/savings/reference-model",
        {
          method: "PUT",
          body: JSON.stringify({ model_id: modelId }),
        },
      );
      const normalized = parseStrictSavingsCockpitSnapshot(raw);
      if (!normalized) {
        throw createInvalidPrivacyResponseError(status);
      }
      return normalized;
    },
    async compareClassifiers(text: string) {
      const { data: raw, status } = await requestJsonWithStatus<unknown>(
        "/compare",
        {
          method: "POST",
          body: JSON.stringify({ text }),
        },
      );
      const normalized = parseStrictPrivacyClassifierCompareResponse(raw);
      if (!normalized) {
        throw createInvalidPrivacyResponseError(status);
      }
      return normalized;
    },
  };
}
