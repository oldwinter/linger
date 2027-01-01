import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { parseValidTimestamp } from "@/lib/date-format";

export type AutoReviewConfigPatchRequest =
  components["schemas"]["AutoReviewConfigPatchRequest"];
export type AutoReviewPersonalRuleInput =
  components["schemas"]["AutoReviewPersonalRuleInput"];
export type AutoReviewRuleMutationResponse =
  components["schemas"]["AutoReviewRuleMutationResponse"];
export type AutoReviewBreakerResetResponse =
  components["schemas"]["AutoReviewBreakerResetResponse"];
export type AutoReviewAutonomyRevokeResponse =
  components["schemas"]["AutoReviewAutonomyRevokeResponse"];
export type AutoReviewEvaluateRequest =
  components["schemas"]["AutoReviewEvaluateRequest"];
export type AutoReviewEvaluateResponse =
  components["schemas"]["AutoReviewEvaluateResponse"];
export type AutoReviewBreakerAlert =
  components["schemas"]["AutoReviewBreakerAlert"];
export type AutoReviewOverviewResponse =
  components["schemas"]["AutoReviewOverviewResponse"];

export interface AutoReviewRequestOptions {
  readonly signal?: AbortSignal;
}

export interface AutoReviewClient {
  getOverview: (
    options?: AutoReviewRequestOptions,
  ) => Promise<AutoReviewOverviewResponse>;
  updateConfig: (
    patch: AutoReviewConfigPatchRequest,
    options?: AutoReviewRequestOptions,
  ) => Promise<AutoReviewOverviewResponse>;
  upsertRule: (
    input: AutoReviewPersonalRuleInput,
  ) => Promise<AutoReviewRuleMutationResponse>;
  deleteRule: (ruleId: string) => Promise<AutoReviewRuleMutationResponse>;
  resetBreaker: (
    target?: string,
    options?: AutoReviewRequestOptions,
  ) => Promise<AutoReviewBreakerResetResponse>;
  revokeAutonomy: (
    category: string,
  ) => Promise<AutoReviewAutonomyRevokeResponse>;
  evaluateDryRun: (
    req: AutoReviewEvaluateRequest,
  ) => Promise<AutoReviewEvaluateResponse>;
}

const signalAwareClients = new WeakSet<AutoReviewClient>();

/**
 * Invokes `client.resetBreaker` forwarding `signal` when the client supports
 * request options while preserving single-argument invocation for minimal mock
 * clients in tests.
 */
export function invokeAutoReviewResetBreaker(
  client: AutoReviewClient,
  target: string,
  signal: AbortSignal,
): Promise<AutoReviewBreakerResetResponse> {
  if (signalAwareClients.has(client) || client.resetBreaker.length >= 2) {
    return client.resetBreaker(target, { signal });
  }
  return client.resetBreaker(target);
}

/**
 * Invokes `client.updateConfig` forwarding `signal` when the client supports
 * request options while preserving single-argument invocation for minimal mock
 * clients in tests.
 */
export function invokeAutoReviewUpdateConfig(
  client: AutoReviewClient,
  patch: AutoReviewConfigPatchRequest,
  signal: AbortSignal,
): Promise<AutoReviewOverviewResponse> {
  if (signalAwareClients.has(client) || client.updateConfig.length >= 2) {
    return client.updateConfig(patch, { signal });
  }
  return client.updateConfig(patch);
}

const DEFAULT_CIRCUIT_BREAKER = {
  consecutive_error_threshold: 3,
  enabled: true,
  max_requests_per_hour: 80,
  max_requests_per_minute: 15,
};

const VALID_EVALUATE_DECISIONS = new Set<
  AutoReviewEvaluateResponse["decision"]
>(["allow", "ask", "block"]);

export class AutoReviewInvalidResponseError extends Error {
  constructor() {
    super("Invalid Auto-review response payload.");
    this.name = "AutoReviewInvalidResponseError";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function positiveIntOr(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.floor(value);
}

function optionalPositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return undefined;
  }
  return Math.floor(value);
}

const VALID_BREAKER_STATES = new Set<
  NonNullable<AutoReviewBreakerAlert["state"]>
>(["halted", "cooldown"]);

const VALID_BREAKER_KINDS = new Set<
  NonNullable<AutoReviewBreakerAlert["kind"]>
>(["explicit_denial", "rate_limit_cooldown", "transient_halt"]);

const VALID_BREAKER_REASONS = new Set<AutoReviewBreakerAlert["reason"]>([
  "minute_quota_exceeded",
  "hour_quota_exceeded",
  "consecutive_429_403",
  "upstream_rate_limited",
  "explicit_denial",
  "transient_limit",
  "consecutive_upstream_error",
]);

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function nonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.floor(value);
}

/**
 * Normalizes an outbound breaker target hostname/key and rejects empty or
 * wildcard `"*"` targets at every sanitization and dispatch boundary.
 */
export function normalizeBreakerTarget(value: unknown): string | null {
  const trimmed = nonEmptyString(value);
  if (!trimmed || trimmed === "*") return null;
  return trimmed;
}

export function isExplicitDenialAlert(alert: AutoReviewBreakerAlert): boolean {
  return (
    alert.kind === "explicit_denial" ||
    alert.reason === "explicit_denial" ||
    (alert.state === "halted" &&
      (alert.last_status_code === 401 || alert.last_status_code === 403))
  );
}

export function isHaltedBreakerAlert(alert: AutoReviewBreakerAlert): boolean {
  return (
    isExplicitDenialAlert(alert) ||
    alert.state === "halted" ||
    alert.kind === "transient_halt" ||
    alert.reason === "transient_limit" ||
    alert.manual_resume_required === true
  );
}

export function isResumableBreakerAlert(
  alert: AutoReviewBreakerAlert,
): boolean {
  return (
    isHaltedBreakerAlert(alert) &&
    alert.can_manual_reset === true &&
    normalizeBreakerTarget(alert.target) !== null
  );
}

function breakerSeverityRank(alert: AutoReviewBreakerAlert): number {
  if (isExplicitDenialAlert(alert)) return 3;
  if (isHaltedBreakerAlert(alert)) return 2;
  return 1;
}

function breakerCompletenessScore(alert: AutoReviewBreakerAlert): number {
  let score = 0;
  if (alert.manual_resume_required === true) score += 4;
  if (alert.kind) score += 2;
  if (alert.state) score += 1;
  if (alert.reason) score += 1;
  if (alert.last_status_code !== undefined) score += 1;
  return score;
}

function canonicalBreakerTieKey(alert: AutoReviewBreakerAlert): string {
  return JSON.stringify([
    alert.kind ?? "",
    alert.state ?? "",
    alert.reason ?? "",
    alert.retry_after_until ?? "",
    alert.cooldown_until ?? "",
    alert.tripped_at ?? "",
    alert.last_status_code ?? -1,
    alert.consecutive_errors ?? 0,
  ]);
}

/**
 * Deterministic, order-independent priority comparator for duplicate
 * `(source, target)` breaker alerts. Actionable/resumable alerts strictly
 * outrank non-resumable ones so manual recovery is never suppressed.
 */
function compareBreakerAlertPriority(
  candidate: AutoReviewBreakerAlert,
  existing: AutoReviewBreakerAlert,
): number {
  const resumableDiff =
    Number(isResumableBreakerAlert(candidate)) -
    Number(isResumableBreakerAlert(existing));
  if (resumableDiff !== 0) return resumableDiff;

  const severityDiff =
    breakerSeverityRank(candidate) - breakerSeverityRank(existing);
  if (severityDiff !== 0) return severityDiff;

  const completenessDiff =
    breakerCompletenessScore(candidate) - breakerCompletenessScore(existing);
  if (completenessDiff !== 0) return completenessDiff;

  const candidateKey = canonicalBreakerTieKey(candidate);
  const existingKey = canonicalBreakerTieKey(existing);
  if (candidateKey === existingKey) return 0;
  return candidateKey > existingKey ? 1 : -1;
}

/**
 * Filters and normalizes outbound circuit-breaker alerts so null, array,
 * empty-object, wildcard-target, invalid-enum, or duplicate entries never
 * crash rendering, enable unintended resets, or shadow valid halt alerts.
 */
export function sanitizeAutoReviewBreakerAlerts(
  raw: unknown,
): AutoReviewBreakerAlert[] {
  if (!Array.isArray(raw)) return [];
  const byKey = new Map<
    string,
    { readonly alert: AutoReviewBreakerAlert; readonly index: number }
  >();
  const alerts: AutoReviewBreakerAlert[] = [];

  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const target = normalizeBreakerTarget(record.target);
    if (!target) continue;

    const rawState = nonEmptyString(record.state);
    const validState =
      rawState &&
      VALID_BREAKER_STATES.has(
        rawState as NonNullable<AutoReviewBreakerAlert["state"]>,
      )
        ? (rawState as NonNullable<AutoReviewBreakerAlert["state"]>)
        : undefined;

    const rawKind = nonEmptyString(record.kind);
    const validKind =
      rawKind &&
      VALID_BREAKER_KINDS.has(
        rawKind as NonNullable<AutoReviewBreakerAlert["kind"]>,
      )
        ? (rawKind as NonNullable<AutoReviewBreakerAlert["kind"]>)
        : undefined;

    const rawReason = nonEmptyString(record.reason);
    const validReason =
      rawReason &&
      VALID_BREAKER_REASONS.has(rawReason as AutoReviewBreakerAlert["reason"])
        ? (rawReason as AutoReviewBreakerAlert["reason"])
        : undefined;
    const hasValidReason = validReason !== undefined;

    const cooldownUntil =
      typeof record.cooldown_until === "string" ? record.cooldown_until : "";
    const retryAfterUntil =
      typeof record.retry_after_until === "string"
        ? record.retry_after_until
        : undefined;
    const hasValidTimestamp =
      parseValidTimestamp(retryAfterUntil) !== null ||
      parseValidTimestamp(cooldownUntil) !== null;

    const manualResumeRequired =
      typeof record.manual_resume_required === "boolean"
        ? record.manual_resume_required
        : undefined;

    // Require at least one recognized semantic descriptor or valid timestamp
    // before deduplication so malformed objects never claim a slot.
    if (
      !validState &&
      !validKind &&
      !hasValidReason &&
      manualResumeRequired !== true &&
      !hasValidTimestamp
    ) {
      continue;
    }

    const source = nonEmptyString(record.source);
    const lastStatusCode =
      typeof record.last_status_code === "number" &&
      Number.isFinite(record.last_status_code) &&
      record.last_status_code >= 0
        ? Math.floor(record.last_status_code)
        : undefined;

    const normalized: AutoReviewBreakerAlert = {
      can_manual_reset: record.can_manual_reset === true,
      consecutive_errors: nonNegativeInt(record.consecutive_errors),
      cooldown_until: cooldownUntil,
      ...(validKind ? { kind: validKind } : {}),
      ...(lastStatusCode !== undefined
        ? { last_status_code: lastStatusCode }
        : {}),
      limit_per_hour: nonNegativeInt(record.limit_per_hour),
      limit_per_minute: nonNegativeInt(record.limit_per_minute),
      ...(manualResumeRequired !== undefined
        ? { manual_resume_required: manualResumeRequired }
        : {}),
      reason: (validReason ?? "") as AutoReviewBreakerAlert["reason"],
      requests_last_hour: nonNegativeInt(record.requests_last_hour),
      requests_last_minute: nonNegativeInt(record.requests_last_minute),
      ...(retryAfterUntil !== undefined
        ? { retry_after_until: retryAfterUntil }
        : {}),
      ...(source ? { source } : {}),
      ...(validState ? { state: validState } : {}),
      target,
      tripped_at:
        typeof record.tripped_at === "string" ? record.tripped_at : "",
    };

    const dedupeKey = JSON.stringify([source ?? "daemon", target]);
    const existing = byKey.get(dedupeKey);
    if (!existing) {
      byKey.set(dedupeKey, { alert: normalized, index: alerts.length });
      alerts.push(normalized);
      continue;
    }

    if (compareBreakerAlertPriority(normalized, existing.alert) > 0) {
      alerts[existing.index] = normalized;
      byKey.set(dedupeKey, { alert: normalized, index: existing.index });
    }
  }

  return alerts;
}

/**
 * Normalizes dry-run evaluation payloads so `200 OK null`, non-object bodies,
 * or object-typed `rationale` / `action_category` / `decision` fields can
 * never throw during rendering.
 */
export function normalizeAutoReviewEvaluateResponse(
  raw: unknown,
): AutoReviewEvaluateResponse | null {
  if (!isPlainObject(raw)) return null;
  const rawDecision = nonEmptyString(raw.decision);
  const decision: AutoReviewEvaluateResponse["decision"] =
    rawDecision &&
    VALID_EVALUATE_DECISIONS.has(
      rawDecision as AutoReviewEvaluateResponse["decision"],
    )
      ? (rawDecision as AutoReviewEvaluateResponse["decision"])
      : "ask";
  const actionCategory =
    typeof raw.action_category === "string" ? raw.action_category : "";
  const rationale = typeof raw.rationale === "string" ? raw.rationale : "";
  const engine =
    typeof raw.engine === "string" ? raw.engine : "deterministic_fallback";
  const reasonCode = typeof raw.reason_code === "string" ? raw.reason_code : "";
  const riskTier =
    raw.risk_tier === "low" ||
    raw.risk_tier === "medium" ||
    raw.risk_tier === "high" ||
    raw.risk_tier === "irreversible"
      ? raw.risk_tier
      : "medium";

  return {
    action_category: actionCategory,
    can_remember: raw.can_remember === true,
    clean_approval_streak: nonNegativeInt(raw.clean_approval_streak),
    decision,
    engine,
    injection_detected: raw.injection_detected === true,
    latency_ms: nonNegativeInt(raw.latency_ms),
    local_zero_egress: raw.local_zero_egress !== false,
    rationale,
    reason_code: reasonCode,
    risk_tier: riskTier,
    suggest_auto_allow: raw.suggest_auto_allow === true,
  } as AutoReviewEvaluateResponse;
}

function sanitizePersonalRules(
  raw: unknown,
): AutoReviewOverviewResponse["personal_rules"] {
  if (!Array.isArray(raw)) return [];
  const rules: AutoReviewOverviewResponse["personal_rules"] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const id = nonEmptyString(item.id);
    const instruction = nonEmptyString(item.instruction);
    if (!id || !instruction) continue;
    const action =
      item.action === "allow_automatically"
        ? "allow_automatically"
        : "ask_first";
    const domains = Array.isArray(item.domains)
      ? item.domains.filter(
          (domain): domain is string =>
            typeof domain === "string" && domain.trim().length > 0,
        )
      : undefined;
    const surfaces = Array.isArray(item.surfaces)
      ? item.surfaces.filter(
          (surface): surface is string =>
            typeof surface === "string" && surface.trim().length > 0,
        )
      : undefined;
    const source = typeof item.source === "string" ? item.source : undefined;
    const createdAt =
      typeof item.created_at === "string" ? item.created_at : undefined;
    rules.push({
      action,
      ...(createdAt !== undefined ? { created_at: createdAt } : {}),
      ...(domains !== undefined ? { domains } : {}),
      enabled: item.enabled !== false,
      id,
      instruction,
      ...(source !== undefined ? { source } : {}),
      ...(surfaces !== undefined ? { surfaces } : {}),
    });
  }
  return rules;
}

function sanitizeAutonomyCategories(
  raw: unknown,
): AutoReviewOverviewResponse["autonomy_categories"] {
  if (!Array.isArray(raw)) return [];
  const categories: AutoReviewOverviewResponse["autonomy_categories"] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const category = nonEmptyString(item.category);
    if (!category) continue;
    categories.push({
      ...item,
      auto_allowed: item.auto_allowed === true,
      category,
      clean_approval_streak: nonNegativeInt(item.clean_approval_streak),
      locked_ask_first: item.locked_ask_first === true,
      required_streak: positiveIntOr(item.required_streak, 3),
      suggest_auto_allow: item.suggest_auto_allow === true,
    } as AutoReviewOverviewResponse["autonomy_categories"][number]);
  }
  return categories;
}

/**
 * Normalizes Auto-review overview payloads so Go-nil slices or omitted nested
 * objects never crash Settings -> Privacy & Safety.
 */
export function normalizeAutoReviewOverview(
  raw: AutoReviewOverviewResponse | null | undefined,
): AutoReviewOverviewResponse {
  const safeRaw: Record<string, unknown> = isPlainObject(raw) ? raw : {};
  const rawConfig = isPlainObject(safeRaw.config) ? safeRaw.config : null;
  const breaker = isPlainObject(rawConfig?.circuit_breaker)
    ? rawConfig.circuit_breaker
    : null;
  const rawEntLock = isPlainObject(safeRaw.enterprise_lock)
    ? safeRaw.enterprise_lock
    : null;
  const rawModelStatus = isPlainObject(safeRaw.local_model_status)
    ? safeRaw.local_model_status
    : null;

  return {
    ...safeRaw,
    autonomy_categories: sanitizeAutonomyCategories(
      safeRaw.autonomy_categories,
    ),
    circuit_breaker_alerts: sanitizeAutoReviewBreakerAlerts(
      safeRaw.circuit_breaker_alerts,
    ),
    config: {
      ...(rawConfig ?? {}),
      circuit_breaker: {
        ...DEFAULT_CIRCUIT_BREAKER,
        ...(breaker ?? {}),
        consecutive_error_threshold: positiveIntOr(
          breaker?.consecutive_error_threshold,
          DEFAULT_CIRCUIT_BREAKER.consecutive_error_threshold,
        ),
        enabled:
          typeof breaker?.enabled === "boolean"
            ? breaker.enabled
            : DEFAULT_CIRCUIT_BREAKER.enabled,
        max_requests_per_hour: positiveIntOr(
          breaker?.max_requests_per_hour,
          DEFAULT_CIRCUIT_BREAKER.max_requests_per_hour,
        ),
        max_requests_per_minute: positiveIntOr(
          breaker?.max_requests_per_minute,
          DEFAULT_CIRCUIT_BREAKER.max_requests_per_minute,
        ),
      },
      enabled:
        typeof rawConfig?.enabled === "boolean" ? rawConfig.enabled : true,
    },
    enterprise_lock: {
      disable_graduated_autonomy:
        rawEntLock?.disable_graduated_autonomy === true,
      locked: rawEntLock?.locked === true,
      ...(optionalPositiveInt(rawEntLock?.max_consecutive_errors) !== undefined
        ? {
            max_consecutive_errors: optionalPositiveInt(
              rawEntLock?.max_consecutive_errors,
            ),
          }
        : {}),
      ...(optionalPositiveInt(rawEntLock?.max_outbound_requests_per_hour) !==
      undefined
        ? {
            max_outbound_requests_per_hour: optionalPositiveInt(
              rawEntLock?.max_outbound_requests_per_hour,
            ),
          }
        : {}),
      ...(optionalPositiveInt(rawEntLock?.max_outbound_requests_per_minute) !==
      undefined
        ? {
            max_outbound_requests_per_minute: optionalPositiveInt(
              rawEntLock?.max_outbound_requests_per_minute,
            ),
          }
        : {}),
      ...(nonEmptyString(rawEntLock?.policy_version) !== undefined
        ? { policy_version: nonEmptyString(rawEntLock?.policy_version) }
        : {}),
    },
    irreversible_boundaries: Array.isArray(safeRaw.irreversible_boundaries)
      ? safeRaw.irreversible_boundaries.filter(
          (
            boundary,
          ): boundary is AutoReviewOverviewResponse["irreversible_boundaries"][number] =>
            typeof boundary === "string" && boundary.length > 0,
        )
      : [],
    local_model_status: {
      ...(nonEmptyString(rawModelStatus?.endpoint_url) !== undefined
        ? { endpoint_url: nonEmptyString(rawModelStatus?.endpoint_url) }
        : {}),
      ...(nonEmptyString(rawModelStatus?.fallback_reason) !== undefined
        ? { fallback_reason: nonEmptyString(rawModelStatus?.fallback_reason) }
        : {}),
      ...(nonEmptyString(rawModelStatus?.model_id) !== undefined
        ? { model_id: nonEmptyString(rawModelStatus?.model_id) }
        : {}),
      ...(nonEmptyString(rawModelStatus?.provider) !== undefined
        ? { provider: nonEmptyString(rawModelStatus?.provider) }
        : {}),
      ready: rawModelStatus?.ready === true,
      ...(typeof rawModelStatus?.zero_egress_verified === "boolean"
        ? { zero_egress_verified: rawModelStatus.zero_egress_verified }
        : {}),
    },
    online: Boolean(safeRaw.online),
    personal_rules: sanitizePersonalRules(safeRaw.personal_rules),
  } as unknown as AutoReviewOverviewResponse;
}

function assertPlainObjectResponse<T>(raw: unknown): T {
  if (!isPlainObject(raw)) {
    throw new AutoReviewInvalidResponseError();
  }
  return raw as T;
}

export function createAutoReviewClient(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  computerId: string,
): AutoReviewClient {
  const autoReviewClient: AutoReviewClient = {
    getOverview: async (options) =>
      normalizeAutoReviewOverview(
        assertPlainObjectResponse<AutoReviewOverviewResponse>(
          await teamHubData(
            client.api.GET(
              "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
              {
                params: { path: { computerId, tenantId } },
                signal: options?.signal,
              },
            ),
          ),
        ),
      ),
    updateConfig: async (body, options) =>
      normalizeAutoReviewOverview(
        assertPlainObjectResponse<AutoReviewOverviewResponse>(
          await teamHubData(
            client.api.PATCH(
              "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/config",
              {
                body,
                params: { path: { computerId, tenantId } },
                signal: options?.signal,
              },
            ),
          ),
        ),
      ),
    upsertRule: async (body) =>
      assertPlainObjectResponse<AutoReviewRuleMutationResponse>(
        await teamHubData(
          client.api.PUT(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/rules",
            {
              body,
              params: { path: { computerId, tenantId } },
            },
          ),
        ),
      ),
    deleteRule: async (ruleId) =>
      assertPlainObjectResponse<AutoReviewRuleMutationResponse>(
        await teamHubData(
          client.api.DELETE(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/rules/{ruleId}",
            {
              params: { path: { computerId, ruleId, tenantId } },
            },
          ),
        ),
      ),
    resetBreaker: async (target, options) => {
      if (target !== undefined) {
        const normalized = normalizeBreakerTarget(target);
        if (!normalized) {
          return Promise.reject(new Error("Invalid circuit breaker target."));
        }
        return assertPlainObjectResponse<AutoReviewBreakerResetResponse>(
          await teamHubData(
            client.api.POST(
              "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
              {
                body: { target: normalized },
                params: { path: { computerId, tenantId } },
                signal: options?.signal,
              },
            ),
          ),
        );
      }
      return assertPlainObjectResponse<AutoReviewBreakerResetResponse>(
        await teamHubData(
          client.api.POST(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
            {
              body: {},
              params: { path: { computerId, tenantId } },
              signal: options?.signal,
            },
          ),
        ),
      );
    },
    revokeAutonomy: async (category) =>
      assertPlainObjectResponse<AutoReviewAutonomyRevokeResponse>(
        await teamHubData(
          client.api.POST(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/autonomy/revoke",
            {
              body: { category },
              params: { path: { computerId, tenantId } },
            },
          ),
        ),
      ),
    evaluateDryRun: async (body) => {
      const normalized = normalizeAutoReviewEvaluateResponse(
        await teamHubData(
          client.api.POST(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/evaluate",
            {
              body,
              params: { path: { computerId, tenantId } },
            },
          ),
        ),
      );
      if (!normalized) {
        throw new AutoReviewInvalidResponseError();
      }
      return normalized;
    },
  };
  signalAwareClients.add(autoReviewClient);
  return autoReviewClient;
}
