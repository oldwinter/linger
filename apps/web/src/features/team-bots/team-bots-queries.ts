import type { components } from "@linger/wire-contracts/teamhub-public/types";
import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";

import { teamHubData, teamHubDone } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

export type TeamBotRecord = components["schemas"]["TeamBotRecord"];
export type TeamBotListResponse = components["schemas"]["TeamBotListResponse"];
export type PublishTeamBotRequest =
  components["schemas"]["PublishTeamBotRequest"];
export type UpdateTeamBotRequest =
  components["schemas"]["UpdateTeamBotRequest"];
export type TeamBotPrivateSessionResponse =
  components["schemas"]["TeamBotPrivateSessionResponse"];
export type SendTeamBotPrivateMessageRequest =
  components["schemas"]["SendTeamBotPrivateMessageRequest"];
export type UpsertTeamBotPrivateMemoryRequest =
  components["schemas"]["UpsertTeamBotPrivateMemoryRequest"];
export type UpsertTeamBotPrivateConnectorRequest =
  components["schemas"]["UpsertTeamBotPrivateConnectorRequest"];
export type CheckTeamBotPublicChannelRequest =
  components["schemas"]["CheckTeamBotPublicChannelRequest"];
export type CheckTeamBotPublicChannelResponse =
  components["schemas"]["CheckTeamBotPublicChannelResponse"];
export type TeamBotKnowledgeListResponse =
  components["schemas"]["TeamBotKnowledgeListResponse"];
export type SubmitTeamBotKnowledgeContributionRequest =
  components["schemas"]["SubmitTeamBotKnowledgeContributionRequest"];
export type ReviewTeamBotKnowledgeContributionRequest =
  components["schemas"]["ReviewTeamBotKnowledgeContributionRequest"];
export type TeamBotLeakAuditListResponse =
  components["schemas"]["TeamBotLeakAuditListResponse"];

export const teamBotsQueryKeys = {
  all: (tenantId: string) => ["team-bots", tenantId] as const,
  list: (tenantId: string) => ["team-bots", tenantId, "list"] as const,
  privateSession: (tenantId: string, botId: string) =>
    ["team-bots", tenantId, botId, "private"] as const,
  knowledge: (tenantId: string, botId: string) =>
    ["team-bots", tenantId, botId, "knowledge"] as const,
  leakAudit: (tenantId: string, botId: string) =>
    ["team-bots", tenantId, botId, "leak-audit"] as const,
};

export function teamBotsListQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryKey: teamBotsQueryKeys.list(tenantId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/team-bots", {
          params: { path: { tenantId } },
          signal,
        }),
      ),
  });
}

export function teamBotPrivateSessionQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  botId: string,
) {
  return queryOptions({
    queryKey: teamBotsQueryKeys.privateSession(tenantId, botId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/team-bots/{botId}/private/session",
          {
            params: { path: { tenantId, botId } },
            signal,
          },
        ),
      ),
  });
}

export function teamBotKnowledgeQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  botId: string,
) {
  return queryOptions({
    queryKey: teamBotsQueryKeys.knowledge(tenantId, botId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/team-bots/{botId}/knowledge", {
          params: { path: { tenantId, botId } },
          signal,
        }),
      ),
  });
}

export function teamBotLeakAuditQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  botId: string,
) {
  return queryOptions({
    queryKey: teamBotsQueryKeys.leakAudit(tenantId, botId),
    queryFn: ({ signal }) =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/team-bots/{botId}/leak-audit", {
          params: { path: { tenantId, botId } },
          signal,
        }),
      ),
  });
}

export function useTeamBotMutations(client: TeamHubClient, tenantId: string) {
  const queryClient = useQueryClient();

  const publishBot = useMutation({
    mutationFn: (body: PublishTeamBotRequest) =>
      teamHubData(
        client.api.POST("/v0/tenants/{tenantId}/team-bots", {
          params: { path: { tenantId } },
          body,
        }),
      ),
    onSuccess: () =>
      void queryClient.invalidateQueries({
        queryKey: teamBotsQueryKeys.list(tenantId),
      }),
  });

  const sendPrivateMessage = useMutation({
    mutationFn: ({
      botId,
      body,
    }: {
      botId: string;
      body: SendTeamBotPrivateMessageRequest;
    }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/team-bots/{botId}/private/messages",
          {
            params: { path: { tenantId, botId } },
            body,
          },
        ),
      ),
    onSuccess: (_data, vars) =>
      void queryClient.invalidateQueries({
        queryKey: teamBotsQueryKeys.privateSession(tenantId, vars.botId),
      }),
  });

  const upsertPrivateMemory = useMutation({
    mutationFn: ({
      botId,
      body,
    }: {
      botId: string;
      body: UpsertTeamBotPrivateMemoryRequest;
    }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/team-bots/{botId}/private/memories",
          {
            params: { path: { tenantId, botId } },
            body,
          },
        ),
      ),
    onSuccess: (_data, vars) =>
      void queryClient.invalidateQueries({
        queryKey: teamBotsQueryKeys.privateSession(tenantId, vars.botId),
      }),
  });

  const deletePrivateMemory = useMutation({
    mutationFn: ({ botId, memoryId }: { botId: string; memoryId: string }) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/team-bots/{botId}/private/memories/{memoryId}",
          {
            params: { path: { tenantId, botId, memoryId } },
          },
        ),
      ),
    onSuccess: (_data, vars) =>
      void queryClient.invalidateQueries({
        queryKey: teamBotsQueryKeys.privateSession(tenantId, vars.botId),
      }),
  });

  const upsertPrivateConnector = useMutation({
    mutationFn: ({
      botId,
      body,
    }: {
      botId: string;
      body: UpsertTeamBotPrivateConnectorRequest;
    }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/team-bots/{botId}/private/connectors",
          {
            params: { path: { tenantId, botId } },
            body,
          },
        ),
      ),
    onSuccess: (_data, vars) =>
      void queryClient.invalidateQueries({
        queryKey: teamBotsQueryKeys.privateSession(tenantId, vars.botId),
      }),
  });

  const deletePrivateConnector = useMutation({
    mutationFn: ({
      botId,
      connectorId,
    }: {
      botId: string;
      connectorId: string;
    }) =>
      teamHubDone(
        client.api.DELETE(
          "/v0/tenants/{tenantId}/team-bots/{botId}/private/connectors/{connectorId}",
          {
            params: { path: { tenantId, botId, connectorId } },
          },
        ),
      ),
    onSuccess: (_data, vars) =>
      void queryClient.invalidateQueries({
        queryKey: teamBotsQueryKeys.privateSession(tenantId, vars.botId),
      }),
  });

  const checkPublicChannel = useMutation({
    mutationFn: ({
      botId,
      body,
    }: {
      botId: string;
      body: CheckTeamBotPublicChannelRequest;
    }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/team-bots/{botId}/public-channel-check",
          {
            params: { path: { tenantId, botId } },
            body,
          },
        ),
      ),
    onSuccess: (_data, vars) =>
      void queryClient.invalidateQueries({
        queryKey: teamBotsQueryKeys.leakAudit(tenantId, vars.botId),
      }),
  });

  const submitContribution = useMutation({
    mutationFn: ({
      botId,
      body,
    }: {
      botId: string;
      body: SubmitTeamBotKnowledgeContributionRequest;
    }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/team-bots/{botId}/knowledge/contributions",
          {
            params: { path: { tenantId, botId } },
            body,
          },
        ),
      ),
    onSuccess: (_data, vars) => {
      void queryClient.invalidateQueries({
        queryKey: teamBotsQueryKeys.knowledge(tenantId, vars.botId),
      });
      void queryClient.invalidateQueries({
        queryKey: teamBotsQueryKeys.list(tenantId),
      });
    },
  });

  const reviewContribution = useMutation({
    mutationFn: ({
      botId,
      contributionId,
      body,
    }: {
      botId: string;
      contributionId: string;
      body: ReviewTeamBotKnowledgeContributionRequest;
    }) =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/team-bots/{botId}/knowledge/contributions/{contributionId}/review",
          {
            params: { path: { tenantId, botId, contributionId } },
            body,
          },
        ),
      ),
    onSuccess: (_data, vars) => {
      void queryClient.invalidateQueries({
        queryKey: teamBotsQueryKeys.knowledge(tenantId, vars.botId),
      });
      void queryClient.invalidateQueries({
        queryKey: teamBotsQueryKeys.list(tenantId),
      });
    },
  });

  return {
    publishBot,
    sendPrivateMessage,
    upsertPrivateMemory,
    deletePrivateMemory,
    upsertPrivateConnector,
    deletePrivateConnector,
    checkPublicChannel,
    submitContribution,
    reviewContribution,
  };
}
