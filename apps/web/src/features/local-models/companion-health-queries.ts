import type { components } from "@linger/wire-contracts/teamhub-public/types";
import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import { normalizeCompanionHealthSummary } from "./topology-normalize";

type Schemas = components["schemas"];

export type LocalAiCompanionHealthSummary =
  Schemas["LocalAiCompanionHealthSummary"];
export type LocalAiCompanionRetrievalHealth =
  Schemas["LocalAiCompanionRetrievalHealth"];
export type LocalAiCompanionDecisionHealth =
  Schemas["LocalAiCompanionDecisionHealth"];
export type LocalAiModelQueueHealth = Schemas["LocalAiModelQueueHealth"];
export type LocalAiModelQueueLaneHealth =
  Schemas["LocalAiModelQueueLaneHealth"];

export const localAiCompanionHealthPath =
  "/v0/tenants/{tenantId}/local-ai/companion-health";

export function localAiCompanionHealthQueryKey(
  tenantId: string,
  computerId?: string,
) {
  return [
    "teamhub",
    tenantId,
    "local-ai",
    "companion-health",
    computerId ?? "all",
  ] as const;
}

/**
 * Fetches read-only health for Node-Services companion models (local retrieval,
 * SystemOne decision classifier) and runner ModelQueue / AdaptiveLimit state.
 */
export function localAiCompanionHealthQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId?: string,
) {
  return queryOptions({
    queryFn: async ({ signal }) => {
      const data = await teamHubData(
        client.api.GET(localAiCompanionHealthPath, {
          params: {
            path: { tenantId },
            ...(computerId ? { query: { computer_id: computerId } } : {}),
          },
          signal,
        }),
      );
      return normalizeCompanionHealthSummary(data) ?? data;
    },
    queryKey: localAiCompanionHealthQueryKey(tenantId, computerId),
    refetchOnWindowFocus: false,
    retry: false,
    staleTime: 15_000,
  });
}
