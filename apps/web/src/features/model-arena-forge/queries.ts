import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import type {
  BuildDatasetRequest,
  ModelArenaForgeClient,
  RunSandboxRequest,
  StartTrainingRequest,
} from "./api";
import type {
  BattleCategory,
  BattleVote,
  RunCyberDebateInput,
  SandboxVote,
  StartBattleRequest,
} from "./types";

export const modelArenaForgeKeys = {
  all: ["model-arena-forge"] as const,
  scoreboard: (category: BattleCategory | "overall") =>
    ["model-arena-forge", "scoreboard", category] as const,
  selfRefine: () => ["model-arena-forge", "self-refine"] as const,
  loraOverview: () => ["model-arena-forge", "lora-overview"] as const,
};

export function scoreboardQueryOptions(
  client: ModelArenaForgeClient,
  category: BattleCategory | "overall",
) {
  return queryOptions({
    queryKey: modelArenaForgeKeys.scoreboard(category),
    queryFn: ({ signal }) => client.getScoreboard(category, signal),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function selfRefineProposalsQueryOptions(client: ModelArenaForgeClient) {
  return queryOptions({
    queryKey: modelArenaForgeKeys.selfRefine(),
    queryFn: ({ signal }) => client.listSelfRefineProposals(signal),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function loraForgeOverviewQueryOptions(client: ModelArenaForgeClient) {
  return queryOptions({
    queryKey: modelArenaForgeKeys.loraOverview(),
    queryFn: ({ signal }) => client.getLoraForgeOverview(signal),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function useScoreboardQuery(
  client: ModelArenaForgeClient,
  category: BattleCategory | "overall",
) {
  return useQuery(scoreboardQueryOptions(client, category));
}

export function useSelfRefineProposalsQuery(client: ModelArenaForgeClient) {
  return useQuery(selfRefineProposalsQueryOptions(client));
}

export function useLoraForgeOverviewQuery(client: ModelArenaForgeClient) {
  return useQuery(loraForgeOverviewQueryOptions(client));
}

export function useRunCyberDebateMutation(client: ModelArenaForgeClient) {
  return useMutation({
    mutationFn: ({
      input,
      signal,
    }: {
      readonly input: RunCyberDebateInput;
      readonly signal?: AbortSignal;
    }) => client.runCyberDebate(input, signal),
  });
}

export function useStartBattleMutation(client: ModelArenaForgeClient) {
  return useMutation({
    mutationFn: (input: StartBattleRequest) => client.startBlindBattle(input),
  });
}

export function useVoteBattleMutation(client: ModelArenaForgeClient) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      battleId,
      vote,
    }: {
      readonly battleId: string;
      readonly vote: BattleVote;
    }) => client.submitBattleVote(battleId, vote),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["model-arena-forge", "scoreboard"],
      });
    },
  });
}

export function useRunSelfRefinePassMutation(client: ModelArenaForgeClient) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (modelId: string) => client.runSelfRefinePass(modelId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: modelArenaForgeKeys.selfRefine(),
      });
    },
  });
}

export function useAcceptSelfRefineMutation(client: ModelArenaForgeClient) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      proposalId,
      variantId,
    }: {
      readonly proposalId: string;
      readonly variantId: string;
    }) => client.acceptSelfRefineProposal(proposalId, variantId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: modelArenaForgeKeys.selfRefine(),
      });
    },
  });
}

export function useDismissSelfRefineMutation(client: ModelArenaForgeClient) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      proposalId,
      reason,
    }: {
      readonly proposalId: string;
      readonly reason?: string;
    }) => client.dismissSelfRefineProposal(proposalId, reason),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: modelArenaForgeKeys.selfRefine(),
      });
    },
  });
}

export function useBuildDatasetMutation(client: ModelArenaForgeClient) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: BuildDatasetRequest) =>
      client.buildPersonalDataset(input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: modelArenaForgeKeys.loraOverview(),
      });
    },
  });
}

export function useStartTrainingMutation(client: ModelArenaForgeClient) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (input: StartTrainingRequest) =>
      client.startLoraTraining(input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: modelArenaForgeKeys.loraOverview(),
      });
    },
  });
}

export function useCancelTrainingMutation(client: ModelArenaForgeClient) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (jobId: string) => client.cancelLoraTraining(jobId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: modelArenaForgeKeys.loraOverview(),
      });
    },
  });
}

export function useActivateAdapterMutation(client: ModelArenaForgeClient) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (adapterId: string) => client.activateAdapter(adapterId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: modelArenaForgeKeys.loraOverview(),
      });
    },
  });
}

export function useRollbackAdapterMutation(client: ModelArenaForgeClient) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (baseModelId: string) => client.rollbackAdapter(baseModelId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: modelArenaForgeKeys.loraOverview(),
      });
    },
  });
}

export function useRunSandboxMutation(client: ModelArenaForgeClient) {
  return useMutation({
    mutationFn: (input: RunSandboxRequest) =>
      client.runSandboxComparison(input),
  });
}

export function useRateSandboxMutation(client: ModelArenaForgeClient) {
  return useMutation({
    mutationFn: ({
      runId,
      promptId,
      rating,
    }: {
      readonly runId: string;
      readonly promptId: string;
      readonly rating: SandboxVote;
    }) => client.rateSandboxPrompt(runId, promptId, rating),
  });
}
