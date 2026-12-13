import {
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";

import type {
  RecoverySnapshotCreateRequest,
  RecoverySnapshotRestoreRequest,
  RecoverySnapshotTrigger,
  RecoverySnapshotUpdateRequest,
  VaultMirrorApplyRequest,
  VaultMirrorClient,
  VaultMirrorDiscardRequest,
  VaultMirrorSettingsPatchRequest,
} from "@/features/teamhub/teamhub-vault-mirror-client";

export function vaultRecoveryRootKey(tenantId: string) {
  return ["vault-recovery", tenantId] as const;
}

export function vaultMirrorTreeQueryKey(tenantId: string, agentId?: string) {
  return ["vault-recovery", tenantId, "tree", agentId ?? "all"] as const;
}

export function vaultMirrorFileQueryKey(tenantId: string, path: string) {
  return ["vault-recovery", tenantId, "file", path] as const;
}

export function recoverySnapshotsQueryKey(
  tenantId: string,
  agentId?: string,
  trigger?: RecoverySnapshotTrigger,
) {
  return [
    "vault-recovery",
    tenantId,
    "snapshots",
    agentId ?? "all",
    trigger ?? "all",
  ] as const;
}

export function recoverySnapshotDiffQueryKey(
  tenantId: string,
  snapshotId: string,
) {
  return ["vault-recovery", tenantId, "snapshot-diff", snapshotId] as const;
}

export function vaultMirrorTreeQueryOptions(
  client: VaultMirrorClient,
  tenantId: string,
  agentId?: string,
) {
  return queryOptions({
    queryKey: vaultMirrorTreeQueryKey(tenantId, agentId),
    queryFn: ({ signal }) => client.getTree(tenantId, { agentId, signal }),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function useVaultMirrorTree(
  client: VaultMirrorClient,
  tenantId: string,
  agentId?: string,
  enabled = true,
) {
  return useQuery({
    ...vaultMirrorTreeQueryOptions(client, tenantId, agentId),
    enabled: enabled && Boolean(tenantId),
  });
}

export function useVaultMirrorFile(
  client: VaultMirrorClient,
  tenantId: string,
  relativePath: string | undefined,
  enabled = true,
) {
  return useQuery({
    queryKey: vaultMirrorFileQueryKey(tenantId, relativePath ?? ""),
    queryFn: ({ signal }) =>
      client.getFile(tenantId, relativePath ?? "", signal),
    enabled: enabled && Boolean(tenantId) && Boolean(relativePath),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function useRecoverySnapshots(
  client: VaultMirrorClient,
  tenantId: string,
  options?: {
    readonly agentId?: string;
    readonly trigger?: RecoverySnapshotTrigger;
    readonly enabled?: boolean;
  },
) {
  return useInfiniteQuery({
    queryKey: recoverySnapshotsQueryKey(
      tenantId,
      options?.agentId,
      options?.trigger,
    ),
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) =>
      client.listSnapshots(tenantId, {
        agentId: options?.agentId,
        cursor: pageParam,
        limit: 50,
        signal,
        trigger: options?.trigger,
      }),
    getNextPageParam: (lastPage) =>
      lastPage.has_more && lastPage.next_cursor
        ? lastPage.next_cursor
        : undefined,
    enabled: (options?.enabled ?? true) && Boolean(tenantId),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function useRecoverySnapshotDiff(
  client: VaultMirrorClient,
  tenantId: string,
  snapshotId: string | undefined,
  enabled = true,
) {
  return useQuery({
    queryKey: recoverySnapshotDiffQueryKey(tenantId, snapshotId ?? ""),
    queryFn: ({ signal }) =>
      client.diffSnapshot(tenantId, snapshotId ?? "", {
        compareTo: "current",
        signal,
      }),
    enabled: enabled && Boolean(tenantId) && Boolean(snapshotId),
    refetchOnWindowFocus: false,
    retry: false,
  });
}

export function useVaultMirrorSyncMutation(
  client: VaultMirrorClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => client.syncNow(tenantId),
    onSuccess() {
      void queryClient.invalidateQueries({
        queryKey: vaultRecoveryRootKey(tenantId),
      });
    },
  });
}

export function useVaultMirrorSettingsMutation(
  client: VaultMirrorClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (patch: VaultMirrorSettingsPatchRequest) =>
      client.updateSettings(tenantId, patch),
    onSuccess() {
      void queryClient.invalidateQueries({
        queryKey: vaultRecoveryRootKey(tenantId),
      });
    },
  });
}

export function useVaultMirrorApplyMutation(
  client: VaultMirrorClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: VaultMirrorApplyRequest) =>
      client.applyEdits(tenantId, request),
    onSuccess() {
      void queryClient.invalidateQueries({
        queryKey: vaultRecoveryRootKey(tenantId),
      });
    },
  });
}

export function useVaultMirrorDiscardMutation(
  client: VaultMirrorClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: VaultMirrorDiscardRequest) =>
      client.discardEdits(tenantId, request),
    onSuccess() {
      void queryClient.invalidateQueries({
        queryKey: vaultRecoveryRootKey(tenantId),
      });
    },
  });
}

export function useCreateRecoverySnapshotMutation(
  client: VaultMirrorClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (request: RecoverySnapshotCreateRequest) =>
      client.createSnapshot(tenantId, request),
    onSuccess() {
      void queryClient.invalidateQueries({
        queryKey: vaultRecoveryRootKey(tenantId),
      });
    },
  });
}

export function useUpdateRecoverySnapshotMutation(
  client: VaultMirrorClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      patch,
      snapshotId,
    }: {
      readonly snapshotId: string;
      readonly patch: RecoverySnapshotUpdateRequest;
    }) => client.updateSnapshot(tenantId, snapshotId, patch),
    onSuccess() {
      void queryClient.invalidateQueries({
        queryKey: vaultRecoveryRootKey(tenantId),
      });
    },
  });
}

export function useDeleteRecoverySnapshotMutation(
  client: VaultMirrorClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (snapshotId: string) =>
      client.deleteSnapshot(tenantId, snapshotId),
    onSuccess() {
      void queryClient.invalidateQueries({
        queryKey: vaultRecoveryRootKey(tenantId),
      });
    },
  });
}

export function useRestoreRecoverySnapshotMutation(
  client: VaultMirrorClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({
      request,
      snapshotId,
    }: {
      readonly snapshotId: string;
      readonly request?: RecoverySnapshotRestoreRequest;
    }) => client.restoreSnapshot(tenantId, snapshotId, request),
    onSuccess() {
      void queryClient.invalidateQueries({
        queryKey: vaultRecoveryRootKey(tenantId),
      });
    },
  });
}
