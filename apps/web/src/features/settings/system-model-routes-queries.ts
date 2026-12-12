import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { runtimeLabels } from "@/features/rooms/members/agent-move-target";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import { useTeamHubRuntime } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubApplySystemModelRoutePresetRequest,
  TeamHubApplySystemModelRoutePresetResponse,
  TeamHubSystemModelRouteEffective,
  TeamHubSystemModelRouteItem,
  TeamHubSystemModelRouteList,
  TeamHubSystemWorkloadKind,
  TeamHubUpdateSystemModelRouteRequest,
} from "@/features/teamhub/teamhub-types";

export const TOKEN_SAVING_BACKGROUND_WORKLOADS: readonly TeamHubSystemWorkloadKind[] =
  [
    "agent_memory",
    "memory",
    "wiki",
    "wiki_lint",
    "profile_insight",
    "approval",
    "look_around",
    "triage",
    "routine_default",
  ] as const;

export function systemModelRoutesQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "system-model-routes"] as const;
}

export function systemModelRoutesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: () => client.listSystemModelRoutes(tenantId),
    queryKey: systemModelRoutesQueryKey(tenantId),
    retry: false,
    staleTime: 10_000,
  });
}

export function useSystemModelRoutes(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const supported =
    Boolean(tenantId) && typeof client.listSystemModelRoutes === "function";
  return useQuery({
    ...systemModelRoutesQueryOptions(client, tenantId),
    enabled: supported,
  });
}

export function useUpdateSystemModelRoute(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (variables: {
      input: TeamHubUpdateSystemModelRouteRequest;
      workloadKind: TeamHubSystemWorkloadKind;
    }) =>
      client.putSystemModelRoute(
        tenantId,
        variables.workloadKind,
        variables.input,
      ),
    onSuccess: (updated: TeamHubSystemModelRouteItem) => {
      queryClient.setQueryData<TeamHubSystemModelRouteList | undefined>(
        systemModelRoutesQueryKey(tenantId),
        (previous) => {
          if (!previous) return previous;
          const exists = previous.items.some(
            (item) => item.workload_kind === updated.workload_kind,
          );
          return {
            ...previous,
            items: exists
              ? previous.items.map((item) =>
                  item.workload_kind === updated.workload_kind ? updated : item,
                )
              : [...previous.items, updated],
          };
        },
      );
    },
  });
}

export function useApplySystemModelRoutePreset(tenantId: string) {
  const { client } = useTeamHubRuntime();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: TeamHubApplySystemModelRoutePresetRequest) =>
      client.applySystemModelRoutePreset(tenantId, input),
    onSuccess: (response: TeamHubApplySystemModelRoutePresetResponse) => {
      if (response.routes) {
        queryClient.setQueryData<TeamHubSystemModelRouteList>(
          systemModelRoutesQueryKey(tenantId),
          {
            ...response.routes,
            items: Array.isArray(response.routes.items)
              ? response.routes.items
              : [],
          },
        );
      }
    },
  });
}

export function formatSystemModelTarget(
  target:
    | Pick<
        TeamHubSystemModelRouteEffective,
        "computer_name" | "local_runtime_type" | "runtime_model"
      >
    | undefined,
  defaultModelLabel: string,
  options?: { readonly includeComputer?: boolean },
): string | null {
  if (!target) return null;
  const runtimeLabel =
    runtimeLabels[target.local_runtime_type] ?? target.local_runtime_type;
  const modelLabel = target.runtime_model?.trim() || defaultModelLabel;
  const parts: string[] = [];
  if (options?.includeComputer && target.computer_name?.trim()) {
    parts.push(target.computer_name.trim());
  }
  parts.push(runtimeLabel, modelLabel);
  return parts.join(" · ");
}
