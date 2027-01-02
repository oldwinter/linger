import { resolveTeamHubBaseUrl } from "@/features/teamhub/teamhub-base-url";
import { hasUnsafeErrorDetail } from "@/lib/safe-error-detail";
import { ENTITY_CATEGORIES, type EntityCategory } from "./entity-categories";
import {
  HYBRID_TASK_KINDS,
  isPlainObject,
  nonEmptyTrimmed,
  normalizeAirlockAuditEvents,
  normalizeHybridRuntimeAvailability,
  normalizeModelPricingRates,
  normalizeSavingsCockpitSnapshot,
  normalizeSessionAuditSummary,
  parseStrictSavingsCockpitSnapshot,
  PRIVACY_CLASSIFIER_ENGINES,
  sanitizeEntityCountsMap,
  type AirlockAuditEvent,
  type HybridRuntimeAvailability,
  type HybridTaskKind,
  type ModelPricingRate,
  type PrivacyClassifierEngine,
  type SavingsCockpitSnapshot,
  type SessionAuditSummary,
  type TaskSavingsBreakdown,
} from "./overview-normalizer";
import {
  normalizeClassifierEngine,
  normalizePrivacyClassifierCompareResponse,
  normalizePrivacyClassifierStatus,
  normalizePrivacyPolicyState,
  parseStrictGlossaryEntries,
  parseStrictPrivacyClassifierCompareResponse,
  parseStrictPrivacyPolicyState,
  PRIVACY_POLICY_MODES,
  sanitizeGlossaryEntries,
  type GlossaryEntry,
  type PrivacyClassifierCompareDiff,
  type PrivacyClassifierCompareResponse,
  type PrivacyClassifierCompareSpan,
  type PrivacyClassifierCompareTrack,
  type PrivacyClassifierStatus,
  type PrivacyPolicyMode,
  type PrivacyPolicyState,
} from "./write-response-guards";

export {
  ENTITY_CATEGORIES,
  HYBRID_TASK_KINDS,
  isPlainObject,
  normalizeAirlockAuditEvents,
  normalizeClassifierEngine,
  normalizeModelPricingRates,
  normalizePrivacyClassifierCompareResponse,
  normalizePrivacyClassifierStatus,
  normalizePrivacyPolicyState,
  normalizeSavingsCockpitSnapshot,
  normalizeSessionAuditSummary,
  parseStrictGlossaryEntries,
  parseStrictPrivacyClassifierCompareResponse,
  parseStrictPrivacyPolicyState,
  parseStrictSavingsCockpitSnapshot,
  PRIVACY_CLASSIFIER_ENGINES,
  PRIVACY_POLICY_MODES,
  sanitizeGlossaryEntries,
  type AirlockAuditEvent,
  type EntityCategory,
  type GlossaryEntry,
  type HybridRuntimeAvailability,
  type HybridTaskKind,
  type ModelPricingRate,
  type PrivacyClassifierCompareDiff,
  type PrivacyClassifierCompareResponse,
  type PrivacyClassifierCompareSpan,
  type PrivacyClassifierCompareTrack,
  type PrivacyClassifierEngine,
  type PrivacyClassifierStatus,
  type PrivacyPolicyMode,
  type PrivacyPolicyState,
  type SavingsCockpitSnapshot,
  type SessionAuditSummary,
  type TaskSavingsBreakdown,
};

export type DecisionChoice =
  | "pseudonymize_and_send"
  | "fallback_local"
  | "abort";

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

export function createInvalidPrivacyResponseError(
  status = 502,
): PrivacyRouterApiError {
  return new PrivacyRouterApiError({
    status,
    code: "INVALID_RESPONSE",
    message: "",
  });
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
      const parsed = parseStrictGlossaryEntries(raw);
      if (!parsed) {
        throw createInvalidPrivacyResponseError(status);
      }
      return parsed;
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
