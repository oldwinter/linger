import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

type GeneratedAutoReviewOverviewResponse =
  components["schemas"]["AutoReviewOverviewResponse"];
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
type GeneratedAutoReviewBreakerAlert =
  components["schemas"]["AutoReviewBreakerAlert"];

/**
 * The runtime adds the E10 alert fields while the public contract remains
 * backward-compatible with clients from before the rollout.
 */
export type AutoReviewBreakerAlert = Omit<
  GeneratedAutoReviewBreakerAlert,
  "reason"
> & {
  readonly kind?: "explicit_denial" | "rate_limit_cooldown" | "transient_halt";
  readonly manual_resume_required?: boolean;
  readonly reason:
    | GeneratedAutoReviewBreakerAlert["reason"]
    | "explicit_denial"
    | "transient_limit"
    | "consecutive_upstream_error";
  readonly retry_after_until?: string;
  readonly state?: "cooldown" | "halted";
};

export type AutoReviewOverviewResponse = Omit<
  GeneratedAutoReviewOverviewResponse,
  "circuit_breaker_alerts"
> & {
  readonly circuit_breaker_alerts: readonly AutoReviewBreakerAlert[];
};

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
            Boolean(cat) && typeof cat === "object",
        )
      : [],
    circuit_breaker_alerts: Array.isArray(raw?.circuit_breaker_alerts)
      ? raw.circuit_breaker_alerts.filter(
          (alert): alert is AutoReviewBreakerAlert =>
            Boolean(alert) && typeof alert === "object",
        )
      : [],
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
