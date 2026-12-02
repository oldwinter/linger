import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

import type { AmbientRecallApi } from "./api";
import type {
  RecallSearchQuery,
  ScreenRecallConfigPatch,
  SentinelConfigPatch,
  SentinelRuleDraft,
  SentinelTriggerStatus,
} from "./types";

export const ambientRecallQueryKeys = {
  all: ["ambient-recall"] as const,
  sentinelSnapshot: () => ["ambient-recall", "sentinel", "snapshot"] as const,
  screenRecallSnapshot: () =>
    ["ambient-recall", "screen-recall", "snapshot"] as const,
  screenRecallSearch: (query: RecallSearchQuery) =>
    ["ambient-recall", "screen-recall", "search", query] as const,
};

export function sentinelSnapshotQueryOptions(api: AmbientRecallApi) {
  return queryOptions({
    queryKey: ambientRecallQueryKeys.sentinelSnapshot(),
    queryFn: () => api.sentinel.getSnapshot(),
  });
}

export function screenRecallSnapshotQueryOptions(api: AmbientRecallApi) {
  return queryOptions({
    queryKey: ambientRecallQueryKeys.screenRecallSnapshot(),
    queryFn: () => api.screenRecall.getSnapshot(),
  });
}

export function screenRecallSearchQueryOptions(
  api: AmbientRecallApi,
  query: RecallSearchQuery,
) {
  return queryOptions({
    queryKey: ambientRecallQueryKeys.screenRecallSearch(query),
    queryFn: () => api.screenRecall.search(query),
  });
}

export function useUpdateSentinelConfig(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (patch: SentinelConfigPatch) =>
      api.sentinel.updateConfig(patch),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.sentinelSnapshot(),
      });
    },
  });
}

export function useAddSentinelRule(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (rule: SentinelRuleDraft) => api.sentinel.addRule(rule),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.sentinelSnapshot(),
      });
    },
  });
}

export function useToggleSentinelRule(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ ruleId, enabled }: { ruleId: string; enabled: boolean }) =>
      api.sentinel.toggleRule(ruleId, enabled),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.sentinelSnapshot(),
      });
    },
  });
}

export function useRemoveSentinelRule(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (ruleId: string) => api.sentinel.removeRule(ruleId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.sentinelSnapshot(),
      });
    },
  });
}

export function usePauseSentinel(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (durationMs?: number) => api.sentinel.pause(durationMs),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.sentinelSnapshot(),
      });
    },
  });
}

export function useResumeSentinel(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.sentinel.resume(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.sentinelSnapshot(),
      });
    },
  });
}

export function useUpdateTriggerStatus(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      triggerId,
      status,
    }: {
      triggerId: string;
      status: SentinelTriggerStatus;
    }) => api.sentinel.updateTriggerStatus(triggerId, status),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.sentinelSnapshot(),
      });
    },
  });
}

export function useUpdateScreenRecallConfig(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (patch: ScreenRecallConfigPatch) =>
      api.screenRecall.updateConfig(patch),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["ambient-recall", "screen-recall"],
      });
    },
  });
}

export function useAddBlockedApp(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (appName: string) => api.screenRecall.addBlockedApp(appName),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.screenRecallSnapshot(),
      });
    },
  });
}

export function useRemoveBlockedApp(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (appName: string) => api.screenRecall.removeBlockedApp(appName),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.screenRecallSnapshot(),
      });
    },
  });
}

export function useAddBlockedTitlePattern(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (pattern: string) =>
      api.screenRecall.addBlockedTitlePattern(pattern),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.screenRecallSnapshot(),
      });
    },
  });
}

export function useRemoveBlockedTitlePattern(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (pattern: string) =>
      api.screenRecall.removeBlockedTitlePattern(pattern),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.screenRecallSnapshot(),
      });
    },
  });
}

export function usePauseScreenRecall(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (durationMs?: number) => api.screenRecall.pause(durationMs),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.screenRecallSnapshot(),
      });
    },
  });
}

export function useResumeScreenRecall(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.screenRecall.resume(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ambientRecallQueryKeys.screenRecallSnapshot(),
      });
    },
  });
}

export function useDeleteLastHour(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api.screenRecall.deleteLastHour(),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["ambient-recall", "screen-recall"],
      });
    },
  });
}

export function useDeleteRecallRecord(api: AmbientRecallApi) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (recordId: string) => api.screenRecall.deleteRecord(recordId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["ambient-recall", "screen-recall"],
      });
    },
  });
}
