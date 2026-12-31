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
 * Normalizes Auto-review overview payloads so Go-nil slices or omitted nested
 * objects never crash Settings -> Privacy & Safety.
 */
export function normalizeAutoReviewOverview(
  raw: AutoReviewOverviewResponse | null | undefined,
): AutoReviewOverviewResponse {
  const breaker = raw?.config?.circuit_breaker;
  return {
    ...(raw ?? {}),
    autonomy_categories: Array.isArray(raw?.autonomy_categories)
      ? raw.autonomy_categories.filter(
          (
            cat,
          ): cat is AutoReviewOverviewResponse["autonomy_categories"][number] =>
            Boolean(cat) && typeof cat === "object" && !Array.isArray(cat),
        )
      : [],
    circuit_breaker_alerts: sanitizeAutoReviewBreakerAlerts(
      raw?.circuit_breaker_alerts,
    ),
    config: {
      ...(raw?.config ?? {}),
      circuit_breaker: {
        ...DEFAULT_CIRCUIT_BREAKER,
        ...(breaker && typeof breaker === "object" ? breaker : {}),
      },
      enabled: raw?.config?.enabled ?? true,
    },
    enterprise_lock:
      raw?.enterprise_lock && typeof raw.enterprise_lock === "object"
        ? raw.enterprise_lock
        : {
            disable_graduated_autonomy: false,
            locked: false,
          },
    irreversible_boundaries: Array.isArray(raw?.irreversible_boundaries)
      ? raw.irreversible_boundaries.filter(
          (
            boundary,
          ): boundary is AutoReviewOverviewResponse["irreversible_boundaries"][number] =>
            typeof boundary === "string" && boundary.length > 0,
        )
      : [],
    local_model_status:
      raw?.local_model_status && typeof raw.local_model_status === "object"
        ? raw.local_model_status
        : {
            ready: false,
          },
    online: Boolean(raw?.online),
    personal_rules: Array.isArray(raw?.personal_rules)
      ? raw.personal_rules
          .filter(
            (
              rule,
            ): rule is AutoReviewOverviewResponse["personal_rules"][number] =>
              Boolean(rule) && typeof rule === "object",
          )
          .map((rule) => ({
            ...rule,
            domains: Array.isArray(rule.domains)
              ? rule.domains.filter(
                  (domain): domain is string => typeof domain === "string",
                )
              : undefined,
          }))
      : [],
  } as AutoReviewOverviewResponse;
}

export function createAutoReviewClient(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  computerId: string,
): AutoReviewClient {
  const autoReviewClient: AutoReviewClient = {
    getOverview: async (options) =>
      normalizeAutoReviewOverview(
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
    updateConfig: async (body, options) =>
      normalizeAutoReviewOverview(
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
    upsertRule: (body) =>
      teamHubData(
        client.api.PUT(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/rules",
          {
            body,
            params: { path: { computerId, tenantId } },
          },
        ),
      ),
    deleteRule: (ruleId) =>
      teamHubData(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/rules/{ruleId}",
          {
            params: { path: { computerId, ruleId, tenantId } },
          },
        ),
      ),
    resetBreaker: (target, options) => {
      if (target !== undefined) {
        const normalized = normalizeBreakerTarget(target);
        if (!normalized) {
          return Promise.reject(new Error("Invalid circuit breaker target."));
        }
        return teamHubData(
          client.api.POST(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
            {
              body: { target: normalized },
              params: { path: { computerId, tenantId } },
              signal: options?.signal,
            },
          ),
        );
      }
      return teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
          {
            body: {},
            params: { path: { computerId, tenantId } },
            signal: options?.signal,
          },
        ),
      );
    },
    revokeAutonomy: (category) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/autonomy/revoke",
          {
            body: { category },
            params: { path: { computerId, tenantId } },
          },
        ),
      ),
    evaluateDryRun: (body) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/evaluate",
          {
            body,
            params: { path: { computerId, tenantId } },
          },
        ),
      ),
  };
  signalAwareClients.add(autoReviewClient);
  return autoReviewClient;
}
