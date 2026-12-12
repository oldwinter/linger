import { queryOptions, type QueryClient } from "@tanstack/react-query";

import { loadAllManifestPages } from "@/features/rooms/members/manifest-pages";
import { skillBindingsKey } from "@/features/rooms/members/agent-can-do";
import { tenantAgentsQueryKey } from "@/features/rooms/room-queries";
import {
  idempotencyHeader,
  teamHubData,
  teamHubDone,
} from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAgentSkillBinding,
  TeamHubAgentSkillBindingPutRequest,
  TeamHubLocalRuntimeType,
} from "@/features/teamhub/teamhub-types";

export function skillManifestsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "skill-manifests"] as const;
}

export function skillManifestsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryKey: skillManifestsQueryKey(tenantId),
    queryFn: () =>
      loadAllManifestPages((page) =>
        teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/skill-manifests", {
            params: { path: { tenantId }, query: page },
          }),
        ),
      ),
    staleTime: 60_000,
  });
}

export function skillManifestContentQueryKey(
  tenantId: string,
  skillId: string,
  manifestVersion: string,
) {
  return [
    "teamhub",
    tenantId,
    "skill-manifest-content",
    skillId,
    manifestVersion,
  ] as const;
}

export function skillManifestContentQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  skillId: string,
  manifestVersion: string,
) {
  return queryOptions({
    queryKey: skillManifestContentQueryKey(tenantId, skillId, manifestVersion),
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/content",
          {
            params: { path: { tenantId, skillId, manifestVersion } },
          },
        ),
      ),
    staleTime: 5 * 60_000,
  });
}

export function agentSkillBindingsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  agentId: string,
) {
  return queryOptions({
    queryKey: skillBindingsKey(tenantId, agentId),
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings",
          {
            params: { path: { tenantId, agentId } },
          },
        ),
      ),
  });
}

export function localSkillsScanQueryKey(
  tenantId: string,
  computerId: string,
  runtimeType: TeamHubLocalRuntimeType,
) {
  return [
    "teamhub",
    tenantId,
    "local-skills-scan",
    computerId,
    runtimeType,
  ] as const;
}

export function localSkillsScanQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  runtimeType: TeamHubLocalRuntimeType,
) {
  return queryOptions({
    queryKey: localSkillsScanQueryKey(tenantId, computerId, runtimeType),
    queryFn: () =>
      teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
          {
            params: { path: { tenantId, computerId } },
            body: { runtime_type: runtimeType },
          },
        ),
      ),
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

export async function uploadAgentSkillPackage(
  client: TeamHubClient,
  tenantId: string,
  agentId: string,
  file: File,
  idempotencyKey = createTeamHubIdempotencyKey(),
): Promise<TeamHubAgentSkillBinding> {
  const form = new FormData();
  form.append("package", file, file.name);
  return teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/agents/{agentId}/skill-packages", {
      params: {
        path: { tenantId, agentId },
        header: idempotencyHeader(idempotencyKey),
      },
      // FormData is sent natively by fetch without forcing a JSON content-type.
      body: form as unknown as { package: string },
      bodySerializer: (value) => value as unknown as BodyInit,
    }),
  );
}

export function putAgentSkillBinding(
  client: TeamHubClient,
  tenantId: string,
  agentId: string,
  skillId: string,
  body: TeamHubAgentSkillBindingPutRequest,
): Promise<TeamHubAgentSkillBinding> {
  return teamHubData(
    client.api.PUT(
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
      {
        params: { path: { tenantId, agentId, skillId } },
        body,
      },
    ),
  );
}

export function deleteAgentSkillBinding(
  client: TeamHubClient,
  tenantId: string,
  agentId: string,
  skillId: string,
  expectedBindingVersion: number,
): Promise<void> {
  return teamHubDone(
    client.api.DELETE(
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
      {
        params: {
          path: { tenantId, agentId, skillId },
          query: { expected_binding_version: expectedBindingVersion },
        },
      },
    ),
  );
}

export async function invalidateSkillQueries(
  queryClient: QueryClient,
  tenantId: string,
  agentId?: string,
): Promise<void> {
  const tasks: Promise<unknown>[] = [
    queryClient.invalidateQueries({
      queryKey: skillManifestsQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantAgentsQueryKey(tenantId),
    }),
  ];
  if (agentId) {
    tasks.push(
      queryClient.invalidateQueries({
        queryKey: skillBindingsKey(tenantId, agentId),
      }),
    );
  } else {
    tasks.push(
      queryClient.invalidateQueries({
        queryKey: ["teamhub", "agent-skills", tenantId],
      }),
    );
  }
  await Promise.all(tasks);
}
