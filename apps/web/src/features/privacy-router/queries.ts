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
  PrivacyClassifierCompareResponse,
  PrivacyEscalationPrepareRequest,
  PrivacyEscalationPrepareResponse,
  PrivacyEscalationRehydrateRequest,
  PrivacyEscalationRehydrateResponse,
  PrivacyEscalationResolveRequest,
  PrivacyEscalationResolveResponse,
  PrivacyPolicyState,
  PrivacyRouterClient,
  PrivacyRouterOverview,
  TaskRoutingPolicyPatch,
} from "./api";

export function privacyRouterTenantQueryKey(tenantId: string) {
  return ["privacy-router", tenantId] as const;
}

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
  options?: { readonly refetchInterval?: number | false },
) {
  return useQuery({
    ...privacyRouterOverviewQueryOptions(client, tenantId, computerId),
    enabled,
    ...(options?.refetchInterval !== undefined
      ? { refetchInterval: options.refetchInterval }
      : {}),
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

export function useComparePrivacyClassifiersMutation(
  client: PrivacyRouterClient,
  tenantId: string,
  computerId: string,
) {
  const queryClient = useQueryClient();
  const key = privacyRouterOverviewQueryKey(tenantId, computerId);
  return useMutation({
    mutationFn: (text: string): Promise<PrivacyClassifierCompareResponse> => {
      if (!client.compareClassifiers) {
        return Promise.reject(
          new Error("Privacy classifier comparison is unavailable."),
        );
      }
      return client.compareClassifiers(text);
    },
    onSuccess(report) {
      queryClient.setQueryData<PrivacyRouterOverview>(key, (current) =>
        current
          ? { ...current, classifier_status: report.classifier_status }
          : current,
      );
    },
  });
}

export function usePreparePrivacyEscalationMutation(
  client: PrivacyRouterClient,
  tenantId: string,
  computerId: string,
) {
  const queryClient = useQueryClient();
  const key = privacyRouterOverviewQueryKey(tenantId, computerId);
  return useMutation({
    mutationFn: (
      request: PrivacyEscalationPrepareRequest,
    ): Promise<PrivacyEscalationPrepareResponse> => {
      if (!client.prepareEscalation) {
        return Promise.reject(
          new Error("Cloud escalation privacy preparation is unavailable."),
        );
      }
      return client.prepareEscalation(request);
    },
    onSuccess() {
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

export function useResolvePrivacyEscalationMutation(
  client: PrivacyRouterClient,
  tenantId: string,
  computerId: string,
) {
  const queryClient = useQueryClient();
  const key = privacyRouterOverviewQueryKey(tenantId, computerId);
  return useMutation({
    mutationFn: ({
      escalationId,
      request,
    }: {
      readonly escalationId: string;
      readonly request: PrivacyEscalationResolveRequest;
    }): Promise<PrivacyEscalationResolveResponse> => {
      if (!client.resolveEscalation) {
        return Promise.reject(
          new Error("Cloud escalation privacy resolution is unavailable."),
        );
      }
      return client.resolveEscalation(escalationId, request);
    },
    onSuccess() {
      void queryClient.invalidateQueries({ queryKey: key });
    },
  });
}

export function useRehydratePrivacyEscalationMutation(
  client: PrivacyRouterClient,
) {
  return useMutation({
    mutationFn: (
      request: PrivacyEscalationRehydrateRequest,
    ): Promise<PrivacyEscalationRehydrateResponse> => {
      if (!client.rehydrateEscalation) {
        return Promise.reject(
          new Error("Cloud escalation rehydration is unavailable."),
        );
      }
      return client.rehydrateEscalation(request);
    },
  });
}
