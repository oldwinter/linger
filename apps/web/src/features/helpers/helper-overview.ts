import type { QueryFilters } from "@tanstack/react-query";

import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";

const OVERVIEW = "helper-overview";

function agentPrefix(tenantId: string) {
  return ["teamhub", tenantId, "agent"] as const;
}

export function helperOverviewQueryKey(tenantId: string, agentId: string) {
  return [...agentPrefix(tenantId), agentId, OVERVIEW] as const;
}

export function tenantHelperOverviews(tenantId: string): QueryFilters {
  return {
    queryKey: agentPrefix(tenantId),
    predicate: ({ queryKey }) => queryKey[4] === OVERVIEW,
  };
}

export function latestHelperAgent(
  overview: TeamHubTenantAgent | undefined,
  direct: TeamHubTenantAgent | undefined,
) {
  if (!overview) return direct;
  return direct &&
    direct.configuration_revision > overview.configuration_revision
    ? direct
    : overview;
}
