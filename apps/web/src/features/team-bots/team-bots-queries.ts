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

function normalizeStringArray(raw: unknown): string[] {
  return Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === "string")
    : [];
}

function normalizeTeamBotListResponse(
  raw: TeamBotListResponse | null | undefined,
): TeamBotListResponse {
  const items = Array.isArray(raw?.items)
    ? raw.items
        .filter(
          (item): item is TeamBotRecord =>
            Boolean(item) && typeof item === "object",
        )
        .map((bot) => ({
          ...bot,
          allowed_groups: normalizeStringArray(bot.allowed_groups),
        }))
    : [];
  return {
    ...(raw ?? {}),
    can_manage: Boolean(raw?.can_manage),
    caller_role: raw?.caller_role ?? "member",
    items,
  };
}

function normalizePrivateSessionResponse(
  raw: TeamBotPrivateSessionResponse | null | undefined,
): TeamBotPrivateSessionResponse {
  return {
    ...(raw ?? {}),
    connectors: Array.isArray(raw?.connectors)
      ? raw.connectors.filter(
          (item): item is TeamBotPrivateSessionResponse["connectors"][number] =>
            Boolean(item) && typeof item === "object",
        )
      : [],
    memories: Array.isArray(raw?.memories)
      ? raw.memories.filter(
          (item): item is TeamBotPrivateSessionResponse["memories"][number] =>
            Boolean(item) && typeof item === "object",
        )
      : [],
    messages: Array.isArray(raw?.messages)
      ? raw.messages.filter(
          (item): item is TeamBotPrivateSessionResponse["messages"][number] =>
            Boolean(item) && typeof item === "object",
        )
      : [],
  } as TeamBotPrivateSessionResponse;
}

function normalizeKnowledgeListResponse(
  raw: TeamBotKnowledgeListResponse | null | undefined,
): TeamBotKnowledgeListResponse {
  return {
    ...(raw ?? {}),
    contributions: Array.isArray(raw?.contributions)
      ? raw.contributions
          .filter(
            (
              item,
            ): item is TeamBotKnowledgeListResponse["contributions"][number] =>
              Boolean(item) && typeof item === "object",
          )
          .map((item) => ({
            ...item,
            privacy_precheck_warnings: normalizeStringArray(
              item.privacy_precheck_warnings,
            ),
          }))
      : [],
    shared_knowledge: Array.isArray(raw?.shared_knowledge)
      ? raw.shared_knowledge.filter(
          (
            item,
          ): item is TeamBotKnowledgeListResponse["shared_knowledge"][number] =>
            Boolean(item) && typeof item === "object",
        )
      : [],
  };
}

function normalizeLeakAuditListResponse(
  raw: TeamBotLeakAuditListResponse | null | undefined,
): TeamBotLeakAuditListResponse {
  return {
    ...(raw ?? {}),
    items: Array.isArray(raw?.items)
      ? raw.items
          .filter(
            (item): item is TeamBotLeakAuditListResponse["items"][number] =>
              Boolean(item) && typeof item === "object",
          )
          .map((ev) => ({
            ...ev,
            detector_kinds: normalizeStringArray(ev.detector_kinds),
          }))
      : [],
  };
}

export function teamBotsListQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryKey: teamBotsQueryKeys.list(tenantId),
    queryFn: async ({ signal }) =>
      normalizeTeamBotListResponse(
        await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/team-bots", {
            params: { path: { tenantId } },
            signal,
          }),
        ),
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
    queryFn: async ({ signal }) =>
      normalizePrivateSessionResponse(
        await teamHubData(
          client.api.GET(
            "/v0/tenants/{tenantId}/team-bots/{botId}/private/session",
            {
              params: { path: { tenantId, botId } },
              signal,
            },
          ),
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
    queryFn: async ({ signal }) =>
      normalizeKnowledgeListResponse(
        await teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/team-bots/{botId}/knowledge", {
            params: { path: { tenantId, botId } },
            signal,
          }),
        ),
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
    queryFn: async ({ signal }) =>
      normalizeLeakAuditListResponse(
        await teamHubData(
          client.api.GET(
            "/v0/tenants/{tenantId}/team-bots/{botId}/leak-audit",
            {
              params: { path: { tenantId, botId } },
              signal,
            },
          ),
        ),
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
