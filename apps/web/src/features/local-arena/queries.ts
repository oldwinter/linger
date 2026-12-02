import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import type { LocalArenaApi } from "./api";
import type {
  ComputeMeshSnapshot,
  LeaderboardQueryParams,
  RecommendationQueryParams,
  SubmitBenchmarkInput,
} from "./types";

export function leaderboardQueryKey(params: LeaderboardQueryParams) {
  return [
    "local-arena",
    "leaderboard",
    params.axis ?? "speed",
    params.hardwareClass ?? "",
    params.modelId ?? "",
    params.quant ?? "",
    params.limit ?? 20,
    params.offset ?? 0,
  ] as const;
}

export function recommendationsQueryKey(params: RecommendationQueryParams) {
  return [
    "local-arena",
    "recommendations",
    params.gpuModel,
    params.memoryGb ?? 0,
    params.hardwareClass ?? "",
    params.modelId ?? "",
    params.decodeTokS ?? null,
    params.agentCompositeScore ?? null,
  ] as const;
}

export function computeMeshQueryKey(computerId: string) {
  return ["local-arena", "compute-mesh", computerId] as const;
}

export function leaderboardQueryOptions(
  api: LocalArenaApi,
  params: LeaderboardQueryParams,
) {
  return queryOptions({
    queryFn: ({ signal }) => api.getLeaderboard(params, signal),
    queryKey: leaderboardQueryKey(params),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function recommendationsQueryOptions(
  api: LocalArenaApi,
  params: RecommendationQueryParams,
) {
  return queryOptions({
    enabled: Boolean(params.gpuModel.trim() || params.hardwareClass),
    queryFn: ({ signal }) => api.getRecommendations(params, signal),
    queryKey: recommendationsQueryKey(params),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function computeMeshQueryOptions(
  api: LocalArenaApi,
  computerId: string,
) {
  return queryOptions({
    enabled: Boolean(computerId.trim()),
    queryFn: ({ signal }) => api.getComputeMeshStatus(computerId, signal),
    queryKey: computeMeshQueryKey(computerId),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function useLeaderboardQuery(
  api: LocalArenaApi,
  params: LeaderboardQueryParams,
) {
  return useQuery(leaderboardQueryOptions(api, params));
}

export function useRecommendationsQuery(
  api: LocalArenaApi,
  params: RecommendationQueryParams,
) {
  return useQuery(recommendationsQueryOptions(api, params));
}

export function useSubmitBenchmarkMutation(api: LocalArenaApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (payload: SubmitBenchmarkInput) => api.submitBenchmark(payload),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["local-arena", "leaderboard"],
      });
      await queryClient.invalidateQueries({
        queryKey: ["local-arena", "recommendations"],
      });
    },
  });
}

export function useComputeMeshQuery(api: LocalArenaApi, computerId: string) {
  return useQuery(computeMeshQueryOptions(api, computerId));
}

export function useToggleGameModeMutation(
  api: LocalArenaApi,
  computerId: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (enabled: boolean) =>
      api.setGameModeEnabled(computerId, enabled),
    onSuccess: (nextGameMode) => {
      queryClient.setQueryData<ComputeMeshSnapshot>(
        computeMeshQueryKey(computerId),
        (current) =>
          current
            ? {
                ...current,
                game_mode: nextGameMode,
              }
            : current,
      );
    },
  });
}
