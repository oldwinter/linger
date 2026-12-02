import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import type {
  DecisionChoice,
  GlossaryEntry,
  HybridTaskKind,
  PrivacyPolicyState,
  PrivacyRouterClient,
  PrivacyRouterOverview,
  TaskRoutingPolicyPatch,
} from "./api";

export function privacyRouterOverviewQueryKey(
  tenantId: string,
  computerId: string,
) {
  return ["privacy-router", tenantId, computerId, "overview"] as const;
}

export function privacyRouterOverviewQueryOptions(
  client: PrivacyRouterClient,
  tenantId: string,
  computerId: string,
) {
  return queryOptions({
    queryKey: privacyRouterOverviewQueryKey(tenantId, computerId),
    queryFn: ({ signal }) => client.getOverview(signal),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function usePrivacyRouterOverview(
  client: PrivacyRouterClient,
  tenantId: string,
  computerId: string,
  enabled = true,
) {
  return useQuery({
    ...privacyRouterOverviewQueryOptions(client, tenantId, computerId),
    enabled,
  });
}

export function useUpdatePrivacyPolicyMutation(
  client: PrivacyRouterClient,
  tenantId: string,
  computerId: string,
) {
  const queryClient = useQueryClient();
  const key = privacyRouterOverviewQueryKey(tenantId, computerId);
  return useMutation({
    mutationFn: (patch: Partial<PrivacyPolicyState>) =>
      client.updatePrivacyPolicy(patch),
    onSuccess(updatedPolicy) {
      queryClient.setQueryData<PrivacyRouterOverview>(key, (current) =>
        current ? { ...current, policy: updatedPolicy } : current,
      );
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

export function useUpdateGlossaryMutation(
  client: PrivacyRouterClient,
  tenantId: string,
  computerId: string,
) {
  const queryClient = useQueryClient();
  const key = privacyRouterOverviewQueryKey(tenantId, computerId);
  return useMutation({
    mutationFn: (entries: readonly GlossaryEntry[]) =>
      client.updateGlossary(entries),
    onSuccess(updatedGlossary) {
      queryClient.setQueryData<PrivacyRouterOverview>(key, (current) =>
        current ? { ...current, glossary: updatedGlossary } : current,
      );
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

export function usePurgePrivacySessionMutation(
  client: PrivacyRouterClient,
  tenantId: string,
  computerId: string,
) {
  const queryClient = useQueryClient();
  const key = privacyRouterOverviewQueryKey(tenantId, computerId);
  return useMutation({
    mutationFn: (sessionId: string) => client.purgeSessionVault(sessionId),
    onSuccess() {
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

export function useSubmitAirlockDecisionMutation(
  client: PrivacyRouterClient,
  tenantId: string,
  computerId: string,
) {
  const queryClient = useQueryClient();
  const key = privacyRouterOverviewQueryKey(tenantId, computerId);
  return useMutation({
    mutationFn: ({
      choice,
      decisionId,
    }: {
      readonly decisionId: string;
      readonly choice: DecisionChoice;
    }) => client.submitDecision(decisionId, choice),
    onSuccess(_data, variables) {
      queryClient.setQueryData<PrivacyRouterOverview>(key, (current) =>
        current
          ? {
              ...current,
              pending_decisions: current.pending_decisions.filter(
                (item) => item.decision_id !== variables.decisionId,
              ),
            }
          : current,
      );
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

export function useUpdateRoutingPolicyMutation(
  client: PrivacyRouterClient,
  tenantId: string,
  computerId: string,
) {
  const queryClient = useQueryClient();
  const key = privacyRouterOverviewQueryKey(tenantId, computerId);
  return useMutation({
    mutationFn: ({
      patch,
      taskKind,
    }: {
      readonly taskKind: HybridTaskKind;
      readonly patch: TaskRoutingPolicyPatch;
    }) => client.updateRoutingPolicy(taskKind, patch),
    onSuccess(updatedPolicy) {
      queryClient.setQueryData<PrivacyRouterOverview>(key, (current) =>
        current
          ? {
              ...current,
              routing_policies: {
                ...current.routing_policies,
                [updatedPolicy.taskKind]: updatedPolicy,
              },
            }
          : current,
      );
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

export function useSetReferenceModelMutation(
  client: PrivacyRouterClient,
  tenantId: string,
  computerId: string,
) {
  const queryClient = useQueryClient();
  const key = privacyRouterOverviewQueryKey(tenantId, computerId);
  return useMutation({
    mutationFn: (modelId: string) => client.setReferenceModel(modelId),
    onSuccess(updatedSavings) {
      queryClient.setQueryData<PrivacyRouterOverview>(key, (current) =>
        current ? { ...current, savings: updatedSavings } : current,
      );
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}
