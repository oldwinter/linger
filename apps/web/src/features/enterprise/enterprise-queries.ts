import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import {
  enterpriseQueryKeys,
  type EnterpriseAuditCategory,
  type EnterpriseAuditEventListResponse,
  type EnterpriseAuditExportReport,
  type EnterpriseAuditOutcome,
  type EnterpriseInferenceNode,
  type EnterpriseInferenceNodeListResponse,
  type EnterpriseInferenceQuota,
  type EnterpriseInferenceQuotaListResponse,
  type EnterpriseInferenceTokenListResponse,
  type EnterpriseInferenceUsageResponse,
  type EnterpriseLicenseEnvelope,
  type EnterpriseLicenseResponse,
  type EnterpriseMember,
  type EnterpriseMemberInvitationListResponse,
  type EnterpriseMemberListResponse,
  type EnterpriseMembershipStatus,
  type EnterpriseOrganization,
  type EnterpriseRole,
  type EnterpriseSSOProvider,
  type EnterpriseSSOProviderListResponse,
  type EnterpriseSecurityPolicy,
  type OffboardEnterpriseMemberResponse,
  type UpdateEnterpriseSecurityPolicyRequest,
  type CreateEnterpriseInferenceTokenResponse,
  type CreateEnterpriseMemberInvitationResponse,
} from "./enterprise-discovery";

export * from "./enterprise-discovery";

export type UpdateEnterpriseOrganizationRequest =
  components["schemas"]["UpdateEnterpriseOrganizationRequest"];
export type UpdateEnterpriseMemberRequest =
  components["schemas"]["UpdateEnterpriseMemberRequest"];
export type OffboardEnterpriseMemberRequest =
  components["schemas"]["OffboardEnterpriseMemberRequest"];
export type CreateEnterpriseMemberInvitationRequest =
  components["schemas"]["CreateEnterpriseMemberInvitationRequest"];
export type CreateEnterpriseSSOProviderRequest =
  components["schemas"]["CreateEnterpriseSSOProviderRequest"];
export type UpdateEnterpriseSSOProviderRequest =
  components["schemas"]["UpdateEnterpriseSSOProviderRequest"];
export type ExportEnterpriseAuditReportRequest =
  components["schemas"]["ExportEnterpriseAuditReportRequest"];
export type CreateEnterpriseInferenceNodeRequest =
  components["schemas"]["CreateEnterpriseInferenceNodeRequest"];
export type UpdateEnterpriseInferenceNodeRequest =
  components["schemas"]["UpdateEnterpriseInferenceNodeRequest"];
export type UpsertEnterpriseInferenceQuotaRequest =
  components["schemas"]["UpsertEnterpriseInferenceQuotaRequest"];
export type CreateEnterpriseInferenceTokenRequest =
  components["schemas"]["CreateEnterpriseInferenceTokenRequest"];

export function enterpriseLicenseQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions<EnterpriseLicenseResponse>({
    queryKey: enterpriseQueryKeys.license(tenantId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/enterprise/license", {
          params: { path: { tenantId } },
          signal,
        }),
      ),
    staleTime: 30_000,
    retry: false,
  });
}

export function enterpriseMembersQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  filters: {
    role?: EnterpriseRole;
    status?: EnterpriseMembershipStatus;
    limit?: number;
    offset?: number;
  } = {},
) {
  return queryOptions<EnterpriseMemberListResponse>({
    queryKey: enterpriseQueryKeys.members(tenantId, {
      role: filters.role,
      status: filters.status,
    }),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/enterprise/members", {
          params: {
            path: { tenantId },
            query: {
              ...(filters.role ? { role: filters.role } : {}),
              ...(filters.status ? { status: filters.status } : {}),
              limit: filters.limit ?? 100,
              offset: filters.offset ?? 0,
            },
          },
          signal,
        }),
      ),
    staleTime: 15_000,
    retry: false,
  });
}

export function enterpriseInvitationsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions<EnterpriseMemberInvitationListResponse>({
    queryKey: enterpriseQueryKeys.invitations(tenantId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/enterprise/members/invitations",
          {
            params: { path: { tenantId }, query: { limit: 100 } },
            signal,
          },
        ),
      ),
    staleTime: 15_000,
    retry: false,
  });
}

export function enterpriseSSOProvidersQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions<EnterpriseSSOProviderListResponse>({
    queryKey: enterpriseQueryKeys.ssoProviders(tenantId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/enterprise/sso/providers", {
          params: { path: { tenantId } },
          signal,
        }),
      ),
    staleTime: 15_000,
    retry: false,
  });
}

export function enterpriseAuditEventsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  filters: {
    category?: EnterpriseAuditCategory;
    outcome?: EnterpriseAuditOutcome;
    action?: string;
    before_seq?: number;
    limit?: number;
  } = {},
) {
  return queryOptions<EnterpriseAuditEventListResponse>({
    queryKey: enterpriseQueryKeys.auditEvents(tenantId, {
      category: filters.category,
      outcome: filters.outcome,
      action: filters.action,
      before_seq: filters.before_seq,
    }),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/enterprise/audit-events", {
          params: {
            path: { tenantId },
            query: {
              ...(filters.category ? { category: filters.category } : {}),
              ...(filters.outcome ? { outcome: filters.outcome } : {}),
              ...(filters.action ? { action: filters.action } : {}),
              ...(filters.before_seq ? { before_seq: filters.before_seq } : {}),
              limit: filters.limit ?? 100,
            },
          },
          signal,
        }),
      ),
    staleTime: 10_000,
    retry: false,
  });
}

export function enterpriseInferenceNodesQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions<EnterpriseInferenceNodeListResponse>({
    queryKey: enterpriseQueryKeys.inferenceNodes(tenantId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/enterprise/inference-pool/nodes",
          {
            params: { path: { tenantId } },
            signal,
          },
        ),
      ),
    staleTime: 15_000,
    retry: false,
  });
}

export function enterpriseInferenceQuotasQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions<EnterpriseInferenceQuotaListResponse>({
    queryKey: enterpriseQueryKeys.inferenceQuotas(tenantId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/enterprise/inference-pool/quotas",
          {
            params: { path: { tenantId } },
            signal,
          },
        ),
      ),
    staleTime: 15_000,
    retry: false,
  });
}

export function enterpriseInferenceTokensQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions<EnterpriseInferenceTokenListResponse>({
    queryKey: enterpriseQueryKeys.inferenceTokens(tenantId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/enterprise/inference-pool/tokens",
          {
            params: { path: { tenantId } },
            signal,
          },
        ),
      ),
    staleTime: 15_000,
    retry: false,
  });
}

export function enterpriseInferenceUsageQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  fromDate: string,
  toDate: string,
) {
  return queryOptions<EnterpriseInferenceUsageResponse>({
    queryKey: enterpriseQueryKeys.inferenceUsage(tenantId, fromDate, toDate),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/enterprise/inference-pool/usage",
          {
            params: {
              path: { tenantId },
              query: {
                from_date: fromDate,
                to_date: toDate,
                limit: 200,
              },
            },
            signal,
          },
        ),
      ),
    staleTime: 30_000,
    retry: false,
  });
}

export function useUpdateEnterpriseOrganizationMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    EnterpriseOrganization,
    Error,
    UpdateEnterpriseOrganizationRequest
  >({
    mutationFn: (body) =>
      teamHubData(
        client.api.PATCH("/v0/tenants/{tenantId}/enterprise/organization", {
          params: { path: { tenantId } },
          body,
        }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.status(tenantId),
      });
    },
  });
}

export function useInstallEnterpriseLicenseMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    EnterpriseLicenseResponse,
    Error,
    EnterpriseLicenseEnvelope
  >({
    mutationFn: (envelope) =>
      teamHubData(
        client.api.PUT("/v0/tenants/{tenantId}/enterprise/license", {
          params: { path: { tenantId } },
          body: { envelope },
        }),
      ),
    onSuccess: async (data) => {
      queryClient.setQueryData(enterpriseQueryKeys.license(tenantId), data);
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.status(tenantId),
      });
    },
  });
}

export function useUpdateEnterpriseMemberMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    EnterpriseMember,
    Error,
    { memberId: string; body: UpdateEnterpriseMemberRequest }
  >({
    mutationFn: ({ memberId, body }) =>
      teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/enterprise/members/{memberId}",
          {
            params: { path: { tenantId, memberId } },
            body,
          },
        ),
      ),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["enterprise", tenantId, "members"],
        }),
        queryClient.invalidateQueries({
          queryKey: enterpriseQueryKeys.status(tenantId),
        }),
      ]);
    },
  });
}

export function useOffboardEnterpriseMemberMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    OffboardEnterpriseMemberResponse,
    Error,
    { memberId: string; body?: OffboardEnterpriseMemberRequest }
  >({
    mutationFn: ({ memberId, body }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/enterprise/members/{memberId}/offboard",
          {
            params: { path: { tenantId, memberId } },
            body: body ?? {},
          },
        ),
      ),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["enterprise", tenantId, "members"],
        }),
        queryClient.invalidateQueries({
          queryKey: enterpriseQueryKeys.status(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: enterpriseQueryKeys.inferenceTokens(tenantId),
        }),
      ]);
    },
  });
}

export function useCreateEnterpriseInvitationMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    CreateEnterpriseMemberInvitationResponse,
    Error,
    CreateEnterpriseMemberInvitationRequest
  >({
    mutationFn: (body) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/enterprise/members/invitations",
          {
            params: { path: { tenantId } },
            body,
          },
        ),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.invitations(tenantId),
      });
    },
  });
}

export function useRevokeEnterpriseInvitationMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (invitationId) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/enterprise/members/invitations/{invitationId}",
          {
            params: { path: { tenantId, invitationId } },
          },
        ),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.invitations(tenantId),
      });
    },
  });
}

export function useCreateEnterpriseSSOProviderMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    EnterpriseSSOProvider,
    Error,
    CreateEnterpriseSSOProviderRequest
  >({
    mutationFn: (body) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/enterprise/sso/providers", {
          params: { path: { tenantId } },
          body,
        }),
      ),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: enterpriseQueryKeys.ssoProviders(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: enterpriseQueryKeys.publicSSOProviders(),
        }),
      ]);
    },
  });
}

export function useUpdateEnterpriseSSOProviderMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    EnterpriseSSOProvider,
    Error,
    { providerId: string; body: UpdateEnterpriseSSOProviderRequest }
  >({
    mutationFn: ({ providerId, body }) =>
      teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/enterprise/sso/providers/{providerId}",
          {
            params: { path: { tenantId, providerId } },
            body,
          },
        ),
      ),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: enterpriseQueryKeys.ssoProviders(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: enterpriseQueryKeys.publicSSOProviders(),
        }),
      ]);
    },
  });
}

export function useDeleteEnterpriseSSOProviderMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (providerId) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/enterprise/sso/providers/{providerId}",
          {
            params: { path: { tenantId, providerId } },
          },
        ),
      ),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: enterpriseQueryKeys.ssoProviders(tenantId),
        }),
        queryClient.invalidateQueries({
          queryKey: enterpriseQueryKeys.publicSSOProviders(),
        }),
      ]);
    },
  });
}

export function useUpdateEnterpriseSecurityPolicyMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    EnterpriseSecurityPolicy,
    Error,
    UpdateEnterpriseSecurityPolicyRequest
  >({
    mutationFn: (body) =>
      teamHubData(
        client.api.PUT("/v0/tenants/{tenantId}/enterprise/security-policy", {
          params: { path: { tenantId } },
          body,
        }),
      ),
    onSuccess: async (saved) => {
      queryClient.setQueryData(
        enterpriseQueryKeys.securityPolicy(tenantId),
        saved,
      );
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.status(tenantId),
      });
    },
  });
}

export function useExportEnterpriseAuditReportMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  return useMutation<
    EnterpriseAuditExportReport,
    Error,
    Partial<ExportEnterpriseAuditReportRequest> | undefined
  >({
    mutationFn: (body) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/enterprise/audit-events/export",
          {
            params: { path: { tenantId } },
            body: {
              from_seq: body?.from_seq ?? 1,
              to_seq: body?.to_seq ?? 0,
              max_events: body?.max_events ?? 10_000,
            },
          },
        ),
      ),
  });
}

export function useCreateEnterpriseInferenceNodeMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    EnterpriseInferenceNode,
    Error,
    CreateEnterpriseInferenceNodeRequest
  >({
    mutationFn: (body) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/enterprise/inference-pool/nodes",
          {
            params: { path: { tenantId } },
            body,
          },
        ),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.inferenceNodes(tenantId),
      });
    },
  });
}

export function useUpdateEnterpriseInferenceNodeMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    EnterpriseInferenceNode,
    Error,
    { nodeId: string; body: UpdateEnterpriseInferenceNodeRequest }
  >({
    mutationFn: ({ nodeId, body }) =>
      teamHubData(
        client.api.PATCH(
          "/v0/tenants/{tenantId}/enterprise/inference-pool/nodes/{nodeId}",
          {
            params: { path: { tenantId, nodeId } },
            body,
          },
        ),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.inferenceNodes(tenantId),
      });
    },
  });
}

export function useDeleteEnterpriseInferenceNodeMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (nodeId) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/enterprise/inference-pool/nodes/{nodeId}",
          {
            params: { path: { tenantId, nodeId } },
          },
        ),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.inferenceNodes(tenantId),
      });
    },
  });
}

export function useUpsertEnterpriseInferenceQuotaMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    EnterpriseInferenceQuota,
    Error,
    UpsertEnterpriseInferenceQuotaRequest
  >({
    mutationFn: (body) =>
      teamHubData(
        client.api.PUT(
          "/v0/tenants/{tenantId}/enterprise/inference-pool/quotas",
          {
            params: { path: { tenantId } },
            body,
          },
        ),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.inferenceQuotas(tenantId),
      });
    },
  });
}

export function useDeleteEnterpriseInferenceQuotaMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (quotaId) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/enterprise/inference-pool/quotas/{quotaId}",
          {
            params: { path: { tenantId, quotaId } },
          },
        ),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.inferenceQuotas(tenantId),
      });
    },
  });
}

export function useCreateEnterpriseInferenceTokenMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<
    CreateEnterpriseInferenceTokenResponse,
    Error,
    CreateEnterpriseInferenceTokenRequest
  >({
    mutationFn: (body) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/enterprise/inference-pool/tokens",
          {
            params: { path: { tenantId } },
            body,
          },
        ),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.inferenceTokens(tenantId),
      });
    },
  });
}

export function useRevokeEnterpriseInferenceTokenMutation(
  client: TeamHubClient,
  tenantId: string,
) {
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (tokenId) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/enterprise/inference-pool/tokens/{tokenId}",
          {
            params: { path: { tenantId, tokenId } },
          },
        ),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: enterpriseQueryKeys.inferenceTokens(tenantId),
      });
    },
  });
}
