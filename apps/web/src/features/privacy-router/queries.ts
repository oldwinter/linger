import {
  queryOptions,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import {
  createInvalidPrivacyResponseError,
  isPlainObject,
  mergeUpdatedSavingsSnapshot,
  normalizePrivacyClassifierCompareResponse,
  normalizePrivacyClassifierStatus,
  normalizePrivacyRouterOverview,
  parseStrictPrivacyPolicyState,
  parseStrictSavingsCockpitSnapshot,
  sanitizeGlossaryEntries,
  type DecisionChoice,
  type GlossaryEntry,
  type PrivacyClassifierCompareResponse,
  type PrivacyPolicyState,
  type PrivacyRouterClient,
  type PrivacyRouterOverview,
  type SavingsCockpitSnapshot,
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
    queryFn: async ({ signal }) => {
      const overview = await client.getOverview(signal);
      if (!isPlainObject(overview)) {
        throw createInvalidPrivacyResponseError(502);
      }
      return normalizePrivacyRouterOverview(overview);
    },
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
    mutationFn: async (patch: Partial<PrivacyPolicyState>) => {
      const capturedKey = key;
      const rawPolicy = await client.updatePrivacyPolicy(patch);
      const updatedPolicy = parseStrictPrivacyPolicyState(rawPolicy);
      if (!updatedPolicy) {
        throw createInvalidPrivacyResponseError(502);
      }
      queryClient.setQueryData<PrivacyRouterOverview>(capturedKey, (current) =>
        current ? { ...current, policy: updatedPolicy } : current,
      );
      void queryClient.invalidateQueries({ queryKey: capturedKey });
      return updatedPolicy;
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
    mutationFn: async (entries: readonly GlossaryEntry[]) => {
      const capturedKey = key;
      const rawGlossary = await client.updateGlossary(entries);
      if (!Array.isArray(rawGlossary)) {
        throw createInvalidPrivacyResponseError(502);
      }
      const updatedGlossary = sanitizeGlossaryEntries(rawGlossary);
      queryClient.setQueryData<PrivacyRouterOverview>(capturedKey, (current) =>
        current ? { ...current, glossary: updatedGlossary } : current,
      );
      void queryClient.invalidateQueries({ queryKey: capturedKey });
      return updatedGlossary;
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
    mutationFn: async (sessionId: string) => {
      const capturedKey = key;
      await client.purgeSessionVault(sessionId);
      void queryClient.invalidateQueries({ queryKey: capturedKey });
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
    mutationFn: async ({
      choice,
      decisionId,
    }: {
      readonly decisionId: string;
      readonly choice: DecisionChoice;
    }) => {
      const capturedKey = key;
      const receipt = await client.submitDecision(decisionId, choice);
      if (receipt !== undefined && !isPlainObject(receipt)) {
        throw createInvalidPrivacyResponseError(502);
      }
      queryClient.setQueryData<PrivacyRouterOverview>(capturedKey, (current) =>
        current
          ? {
              ...current,
              pending_decisions: (Array.isArray(current.pending_decisions)
                ? current.pending_decisions
                : []
              ).filter((item) => item?.decision_id !== decisionId),
            }
          : current,
      );
      void queryClient.invalidateQueries({ queryKey: capturedKey });
      return receipt;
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
    mutationFn: async (modelId: string): Promise<SavingsCockpitSnapshot> => {
      const capturedKey = key;
      const rawSavings = await client.setReferenceModel(modelId);
      const updatedSavings = parseStrictSavingsCockpitSnapshot(rawSavings);
      if (!updatedSavings) {
        throw createInvalidPrivacyResponseError(502);
      }
      queryClient.setQueryData<PrivacyRouterOverview>(capturedKey, (current) =>
        current
          ? mergeUpdatedSavingsSnapshot(current, updatedSavings)
          : current,
      );
      void queryClient.invalidateQueries({ queryKey: capturedKey });
      return updatedSavings;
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
    mutationFn: async (
      text: string,
    ): Promise<PrivacyClassifierCompareResponse> => {
      const capturedKey = key;
      if (!client.compareClassifiers) {
        throw new Error("Privacy classifier comparison is unavailable.");
      }
      const rawReport = await client.compareClassifiers(text);
      const report = normalizePrivacyClassifierCompareResponse(rawReport);
      if (!report) {
        throw createInvalidPrivacyResponseError(502);
      }
      const reportedStatus = isPlainObject(rawReport)
        ? normalizePrivacyClassifierStatus(rawReport.classifier_status)
        : undefined;
      if (reportedStatus) {
        queryClient.setQueryData<PrivacyRouterOverview>(
          capturedKey,
          (current) =>
            current
              ? { ...current, classifier_status: reportedStatus }
              : current,
        );
      }
      return report;
    },
  });
}
