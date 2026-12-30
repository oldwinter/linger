import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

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

export interface AutoReviewClient {
  getOverview: () => Promise<AutoReviewOverviewResponse>;
  updateConfig: (
    patch: AutoReviewConfigPatchRequest,
  ) => Promise<AutoReviewOverviewResponse>;
  upsertRule: (
    input: AutoReviewPersonalRuleInput,
  ) => Promise<AutoReviewRuleMutationResponse>;
  deleteRule: (ruleId: string) => Promise<AutoReviewRuleMutationResponse>;
  resetBreaker: (target?: string) => Promise<AutoReviewBreakerResetResponse>;
  revokeAutonomy: (
    category: string,
  ) => Promise<AutoReviewAutonomyRevokeResponse>;
  evaluateDryRun: (
    req: AutoReviewEvaluateRequest,
  ) => Promise<AutoReviewEvaluateResponse>;
}

const DEFAULT_CIRCUIT_BREAKER = {
  consecutive_error_threshold: 3,
  enabled: true,
  max_requests_per_hour: 80,
  max_requests_per_minute: 15,
};

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Filters and normalizes outbound circuit-breaker alerts so null, array,
 * empty-object, missing-target, or duplicate entries never crash rendering or
 * issue wildcard resets.
 */
export function sanitizeAutoReviewBreakerAlerts(
  raw: unknown,
): AutoReviewBreakerAlert[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const alerts: AutoReviewBreakerAlert[] = [];

  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const target = nonEmptyString(record.target);
    if (!target) continue;

    const reason = nonEmptyString(record.reason);
    const state = nonEmptyString(record.state);
    const kind = nonEmptyString(record.kind);
    const cooldownUntil =
      typeof record.cooldown_until === "string" ? record.cooldown_until : "";
    const retryAfterUntil =
      typeof record.retry_after_until === "string"
        ? record.retry_after_until
        : undefined;
    const manualResumeRequired =
      typeof record.manual_resume_required === "boolean"
        ? record.manual_resume_required
        : undefined;

    // Require at least one semantic alert descriptor alongside target so
    // malformed placeholder objects cannot produce broken alerts.
    if (
      !reason &&
      !state &&
      !kind &&
      manualResumeRequired !== true &&
      cooldownUntil.trim().length === 0 &&
      (!retryAfterUntil || retryAfterUntil.trim().length === 0)
    ) {
      continue;
    }

    const source = nonEmptyString(record.source);
    const dedupeKey = `${source ?? "daemon"}:${target}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    alerts.push({
      ...(record as unknown as AutoReviewBreakerAlert),
      can_manual_reset: record.can_manual_reset !== false,
      cooldown_until: cooldownUntil,
      ...(kind ? { kind: kind as AutoReviewBreakerAlert["kind"] } : {}),
      last_status_code:
        typeof record.last_status_code === "number" &&
        Number.isFinite(record.last_status_code)
          ? record.last_status_code
          : undefined,
      manual_resume_required: manualResumeRequired,
      reason: (reason ?? "") as AutoReviewBreakerAlert["reason"],
      retry_after_until: retryAfterUntil,
      source,
      ...(state ? { state: state as AutoReviewBreakerAlert["state"] } : {}),
      target,
    });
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
  return {
    getOverview: async () =>
      normalizeAutoReviewOverview(
        await teamHubData(
          client.api.GET(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
            {
              params: { path: { computerId, tenantId } },
            },
          ),
        ),
      ),
    updateConfig: async (body) =>
      normalizeAutoReviewOverview(
        await teamHubData(
          client.api.PATCH(
            "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/config",
            {
              body,
              params: { path: { computerId, tenantId } },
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
    resetBreaker: (target) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/circuit-breaker/reset",
          {
            body: target ? { target } : {},
            params: { path: { computerId, tenantId } },
          },
        ),
      ),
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
}
