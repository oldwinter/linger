import type { components } from "@linger/wire-contracts/teamhub-public/types";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

export type AutoReviewOverviewResponse =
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
export type AutoReviewBreakerAlert =
  components["schemas"]["AutoReviewBreakerAlert"];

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

export function createAutoReviewClient(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  computerId: string,
): AutoReviewClient {
  return {
    getOverview: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview",
          {
            params: { path: { computerId, tenantId } },
          },
        ),
      ),
    updateConfig: (body) =>
      teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/autoreview/config",
          {
            body,
            params: { path: { computerId, tenantId } },
          },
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
