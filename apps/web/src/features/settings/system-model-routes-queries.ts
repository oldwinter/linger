import {
  type QueryClient,
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import { runtimeLabels } from "@/features/rooms/members/agent-move-target";
import {
  confirmSystemModelRoute,
  confirmSystemModelRoutePreset,
  normalizeSystemModelRouteList,
} from "@/features/teamhub/teamhub-agent-client";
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

const ALL_SYSTEM_WORKLOADS: readonly TeamHubSystemWorkloadKind[] = [
  ...TOKEN_SAVING_BACKGROUND_WORKLOADS,
  "voice",
] as const;

// Monotonic per-QueryClient sequence numbers keyed by `<tenantId>:<workload>`
// prevent a slow in-flight single-workload PUT from overwriting a newer bulk
// preset/reset cache snapshot (and vice versa).
const routeMutationSeqByClient = new WeakMap<
  QueryClient,
  Map<string, number>
>();

function getSeqMap(queryClient: QueryClient): Map<string, number> {
  let map = routeMutationSeqByClient.get(queryClient);
  if (!map) {
    map = new Map<string, number>();
    routeMutationSeqByClient.set(queryClient, map);
  }
  return map;
}

function routeSeqKey(
  tenantId: string,
  workloadKind: TeamHubSystemWorkloadKind,
): string {
  return `${tenantId}:${workloadKind}`;
}

function advanceRouteSeq(
  queryClient: QueryClient,
  tenantId: string,
  workloadKind: TeamHubSystemWorkloadKind,
): number {
  const map = getSeqMap(queryClient);
  const key = routeSeqKey(tenantId, workloadKind);
  const next = (map.get(key) ?? 0) + 1;
  map.set(key, next);
  return next;
}

function currentRouteSeq(
  queryClient: QueryClient,
  tenantId: string,
  workloadKind: TeamHubSystemWorkloadKind,
): number {
  return getSeqMap(queryClient).get(routeSeqKey(tenantId, workloadKind)) ?? 0;
}

export function affectedPresetWorkloads(
  input: TeamHubApplySystemModelRoutePresetRequest,
): readonly TeamHubSystemWorkloadKind[] {
  const affected = new Set<TeamHubSystemWorkloadKind>();
  if (input.preset === "follow_another_me") {
    const targets =
      Array.isArray(input.workloads) && input.workloads.length > 0
        ? input.workloads
        : ALL_SYSTEM_WORKLOADS;
    for (const kind of targets) affected.add(kind);
    return [...affected];
  }
  const primary =
    Array.isArray(input.workloads) && input.workloads.length > 0
      ? input.workloads
      : TOKEN_SAVING_BACKGROUND_WORKLOADS;
  for (const kind of primary) affected.add(kind);
  for (const kind of input.reset_workloads ?? []) affected.add(kind);
  return [...affected];
}

export function systemModelRoutesQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "system-model-routes"] as const;
}

export function systemModelRoutesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryFn: async () =>
      normalizeSystemModelRouteList(
        await client.listSystemModelRoutes(tenantId),
      ),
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
    mutationFn: async (variables: {
      input: TeamHubUpdateSystemModelRouteRequest;
      workloadKind: TeamHubSystemWorkloadKind;
    }) => {
      const updated = await client.putSystemModelRoute(
        tenantId,
        variables.workloadKind,
        variables.input,
      );
      return confirmSystemModelRoute(
        updated,
        variables.workloadKind,
        variables.input,
      );
    },
    onMutate: (variables) => ({
      seq: advanceRouteSeq(queryClient, tenantId, variables.workloadKind),
    }),
    onError: () =>
      queryClient.invalidateQueries({
        queryKey: systemModelRoutesQueryKey(tenantId),
      }),
    onSuccess: (updated: TeamHubSystemModelRouteItem, _variables, context) => {
      if (
        context &&
        currentRouteSeq(queryClient, tenantId, updated.workload_kind) !==
          context.seq
      ) {
        return;
      }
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
    mutationFn: async (input: TeamHubApplySystemModelRoutePresetRequest) => {
      const response = await client.applySystemModelRoutePreset(
        tenantId,
        input,
      );
      return confirmSystemModelRoutePreset(response, input);
    },
    onMutate: (input) => {
      const affected = new Set(affectedPresetWorkloads(input));
      const seqByKind = new Map<TeamHubSystemWorkloadKind, number>();
      for (const kind of affected) {
        seqByKind.set(kind, advanceRouteSeq(queryClient, tenantId, kind));
      }
      return { affected, seqByKind };
    },
    onError: () =>
      queryClient.invalidateQueries({
        queryKey: systemModelRoutesQueryKey(tenantId),
      }),
    onSuccess: (
      response: TeamHubApplySystemModelRoutePresetResponse,
      _input,
      context,
    ) => {
      if (response.routes) {
        const incomingItems = Array.isArray(response.routes.items)
          ? response.routes.items
          : [];
        queryClient.setQueryData<TeamHubSystemModelRouteList>(
          systemModelRoutesQueryKey(tenantId),
          (previous) => {
            if (!previous) {
              return {
                ...response.routes,
                items: incomingItems,
              };
            }
            const incomingByKind = new Map(
              incomingItems.map((item) => [item.workload_kind, item]),
            );
            const seen = new Set<TeamHubSystemWorkloadKind>();
            // Merge ONLY rows targeted by this bulk preset/reset (and not
            // superseded by a newer mutation); leave unaffected rows such as
            // a concurrently updated `voice` route untouched.
            const mergedItems = previous.items.map((existing) => {
              seen.add(existing.workload_kind);
              if (!context?.affected.has(existing.workload_kind)) {
                return existing;
              }
              const incoming = incomingByKind.get(existing.workload_kind);
              if (!incoming) {
                return existing;
              }
              const expectedSeq = context.seqByKind.get(existing.workload_kind);
              const latestSeq = currentRouteSeq(
                queryClient,
                tenantId,
                existing.workload_kind,
              );
              if (expectedSeq !== undefined && latestSeq > expectedSeq) {
                return existing;
              }
              return incoming;
            });
            for (const incoming of incomingItems) {
              if (!seen.has(incoming.workload_kind)) {
                mergedItems.push(incoming);
              }
            }
            return {
              ...previous,
              ...response.routes,
              items: mergedItems,
            };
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
  const rawRuntime =
    typeof target.local_runtime_type === "string"
      ? target.local_runtime_type.trim()
      : "";
  const runtimeLabel = rawRuntime
    ? Object.hasOwn(runtimeLabels, rawRuntime)
      ? runtimeLabels[rawRuntime as keyof typeof runtimeLabels]
      : rawRuntime
    : "";
  const rawModel =
    typeof target.runtime_model === "string" ? target.runtime_model.trim() : "";
  const modelLabel =
    rawModel ||
    (typeof defaultModelLabel === "string" ? defaultModelLabel : "");
  const computerName =
    typeof target.computer_name === "string" ? target.computer_name.trim() : "";
  const parts: string[] = [];
  if (options?.includeComputer && computerName) {
    parts.push(computerName);
  }
  if (runtimeLabel) {
    parts.push(runtimeLabel);
  }
  if (modelLabel) {
    parts.push(modelLabel);
  }
  return parts.length > 0 ? parts.join(" \u00b7 ") : null;
}
