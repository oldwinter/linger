import {
  queryOptions,
  useQueries,
  type QueryClient,
} from "@tanstack/react-query";
import { useMemo } from "react";

import type { MessageSkillOption } from "@/features/rooms/chat/message-composer-references";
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
  TeamHubLocalComputerPage,
  TeamHubLocalRuntimeType,
  TeamHubLocalSkillCandidate,
  TeamHubLocalSkillImportRequest,
  TeamHubLocalSkillImportResult,
  TeamHubRoomMember,
  TeamHubSkillManifest,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import {
  isPlainRecord,
  nonEmptyString,
  safeString,
} from "@/lib/payload-records";

import {
  isLocalSkillRuntime,
  type LocalSkillRuntimeType,
} from "./skill-frontmatter";
import {
  normalizeSkillManifests,
  skillManifestsQueryKey,
  skillManifestsQueryOptions,
} from "./skill-manifests-query";

export {
  normalizeSkillManifests,
  skillManifestsQueryKey,
  skillManifestsQueryOptions,
};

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
    queryFn: async () => {
      const content = await teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/content",
          {
            params: { path: { tenantId, skillId, manifestVersion } },
          },
        ),
      );
      return {
        ...content,
        files: Array.isArray(content.files) ? content.files : [],
        skill_md: typeof content.skill_md === "string" ? content.skill_md : "",
      };
    },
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
  runtimeType: LocalSkillRuntimeType,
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
  runtimeType: LocalSkillRuntimeType,
) {
  return queryOptions({
    queryKey: localSkillsScanQueryKey(tenantId, computerId, runtimeType),
    queryFn: async () => {
      const raw = await teamHubData(
        client.api.POST(
          "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-scans",
          {
            params: { path: { tenantId, computerId } },
            body: { runtime_type: runtimeType },
          },
        ),
      );
      const rawItems =
        isPlainRecord(raw) && Array.isArray(raw.items) ? raw.items : [];
      const items = rawItems.flatMap((entry): TeamHubLocalSkillCandidate[] => {
        if (!isPlainRecord(entry)) return [];
        const name = typeof entry.name === "string" ? entry.name : undefined;
        const ref = nonEmptyString(entry.candidate_ref);
        if (name === undefined && !ref) return [];
        return [
          {
            ...entry,
            candidate_ref: ref ?? safeString(name),
            description: safeString(entry.description),
            name,
            native_source: nonEmptyString(entry.native_source),
          } as unknown as TeamHubLocalSkillCandidate,
        ];
      });
      return { ...(isPlainRecord(raw) ? raw : {}), items } as typeof raw;
    },
    staleTime: 5 * 60_000,
    gcTime: 10 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
}

interface LocalSkillRequest {
  baseUrl: string;
  redirect: "error";
  cache: "no-store";
}

export async function uploadAgentSkillPackage(
  client: TeamHubClient,
  tenantId: string,
  agentId: string,
  file: File,
  idempotencyKey = createTeamHubIdempotencyKey(),
  expected?: { expected_binding_version: number; expected_skill_id: string },
  localRequest?: LocalSkillRequest,
): Promise<TeamHubAgentSkillBinding> {
  const form = new FormData();
  form.append("package", file, file.name);
  return teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/agents/{agentId}/skill-packages", {
      ...localRequest,
      params: {
        path: { tenantId, agentId },
        header: idempotencyHeader(idempotencyKey),
        query: expected,
      },
      // FormData is sent natively by fetch without forcing a JSON content-type.
      body: form as unknown as { package: string },
      bodySerializer: (value) => value as unknown as BodyInit,
    }),
  );
}

export async function publishSkillManifest(
  client: TeamHubClient,
  tenantId: string,
  file: File,
  options?: {
    readonly idempotencyKey?: string;
    readonly skillId?: string;
  },
): Promise<TeamHubSkillManifest> {
  const form = new FormData();
  form.append("package", file, file.name);
  return teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/skill-manifests", {
      params: {
        path: { tenantId },
        header: idempotencyHeader(
          options?.idempotencyKey ?? createTeamHubIdempotencyKey(),
        ),
        query: options?.skillId ? { skill_id: options.skillId } : undefined,
      },
      body: form as unknown as { package: string },
      bodySerializer: (value) => value as unknown as BodyInit,
    }),
  );
}

export function deleteSkillManifest(
  client: TeamHubClient,
  tenantId: string,
  skillId: string,
): Promise<void> {
  return teamHubDone(
    client.api.DELETE("/v0/tenants/{tenantId}/skill-manifests/{skillId}", {
      params: {
        path: { tenantId, skillId },
      },
    }),
  );
}

export function importLocalSkill(
  client: TeamHubClient,
  tenantId: string,
  computerId: string,
  body: TeamHubLocalSkillImportRequest,
  idempotencyKey = createTeamHubIdempotencyKey(),
): Promise<TeamHubLocalSkillImportResult> {
  return teamHubData(
    client.api.POST(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/skill-imports",
      {
        params: {
          path: { tenantId, computerId },
          header: idempotencyHeader(idempotencyKey),
        },
        body,
      },
    ),
  );
}

export function putAgentSkillBinding(
  client: TeamHubClient,
  tenantId: string,
  agentId: string,
  skillId: string,
  body: TeamHubAgentSkillBindingPutRequest,
  localRequest?: LocalSkillRequest,
): Promise<TeamHubAgentSkillBinding> {
  return teamHubData(
    client.api.PUT(
      "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}",
      {
        ...localRequest,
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

interface RoomLocalSkillTarget {
  readonly computerId: string;
  readonly runtimeType: LocalSkillRuntimeType;
}

/**
 * Discovers inherited local Computer Skills for the online local Agents in a Room
 * without blocking the message-send critical path.
 */
export function useRoomLocalSkillOptions({
  agents,
  client,
  computers,
  enabled = true,
  members,
  tenantId,
}: {
  readonly agents: readonly TeamHubTenantAgent[];
  readonly client: TeamHubClient;
  readonly computers: readonly TeamHubLocalComputerPage["items"][number][];
  readonly enabled?: boolean;
  readonly members: readonly TeamHubRoomMember[];
  readonly tenantId: string;
}): MessageSkillOption[] {
  const onlineComputerIds = useMemo(() => {
    const ids = new Set<string>();
    for (const computer of Array.isArray(computers) ? computers : []) {
      if (computer?.status === "online") ids.add(computer.computer_id);
    }
    return ids;
  }, [computers]);

  const { roomLocalAgents, scanTargets } = useMemo(() => {
    const roomAgentIds = new Set<string>();
    for (const member of Array.isArray(members) ? members : []) {
      if (member?.actor?.kind === "agent" && member.actor.id) {
        roomAgentIds.add(member.actor.id);
      }
    }
    const targetMap = new Map<string, RoomLocalSkillTarget>();
    const matchedAgents: Array<{
      readonly agent: TeamHubTenantAgent;
      readonly computerId: string;
      readonly runtimeType: TeamHubLocalRuntimeType;
    }> = [];

    for (const agent of Array.isArray(agents) ? agents : []) {
      if (!agent?.actor?.id || !roomAgentIds.has(agent.actor.id)) continue;
      const placement = agent.runtime?.placement;
      if (
        placement?.type !== "local" ||
        !placement.computer_id ||
        !placement.runtime_type ||
        !isLocalSkillRuntime(placement.runtime_type)
      ) {
        continue;
      }
      if (!onlineComputerIds.has(placement.computer_id)) continue;
      const key = `${placement.computer_id}\u0000${placement.runtime_type}`;
      if (!targetMap.has(key)) {
        targetMap.set(key, {
          computerId: placement.computer_id,
          runtimeType: placement.runtime_type,
        });
      }
      matchedAgents.push({
        agent,
        computerId: placement.computer_id,
        runtimeType: placement.runtime_type,
      });
    }

    return {
      roomLocalAgents: matchedAgents,
      scanTargets: [...targetMap.values()],
    };
  }, [agents, members, onlineComputerIds]);

  const scanResults = useQueries({
    queries: enabled
      ? scanTargets.map((target) =>
          localSkillsScanQueryOptions(
            client,
            tenantId,
            target.computerId,
            target.runtimeType,
          ),
        )
      : [],
  });

  // Compute a stable fingerprint of scan data timestamps so memoization stays calm.
  const scanSignature = scanResults
    .map(
      (result) =>
        `${result.dataUpdatedAt}:${Array.isArray(result.data?.items) ? result.data.items.length : 0}`,
    )
    .join("|");

  return useMemo(() => {
    if (!enabled || roomLocalAgents.length === 0 || scanTargets.length === 0) {
      return [];
    }
    const itemsByTargetKey = new Map<
      string,
      NonNullable<(typeof scanResults)[number]["data"]>["items"]
    >();
    scanTargets.forEach((target, index) => {
      const scan = scanResults[index]?.data;
      if (Array.isArray(scan?.items) && scan.items.length > 0) {
        itemsByTargetKey.set(
          `${target.computerId}\u0000${target.runtimeType}`,
          scan.items,
        );
      }
    });
    if (itemsByTargetKey.size === 0) return [];

    const options: MessageSkillOption[] = [];
    for (const { agent, computerId, runtimeType } of roomLocalAgents) {
      const candidates = itemsByTargetKey.get(
        `${computerId}\u0000${runtimeType}`,
      );
      if (!Array.isArray(candidates)) continue;
      const existingNames = new Set(
        (Array.isArray(agent.skill_bindings) ? agent.skill_bindings : []).map(
          (skill) =>
            isPlainRecord(skill)
              ? safeString(skill.name).trim().toLocaleLowerCase()
              : "",
        ),
      );
      const seenLocalNames = new Set<string>();
      for (const candidate of candidates) {
        if (!isPlainRecord(candidate)) continue;
        if (candidate.native_enabled === false) continue;
        const candidateName = safeString(candidate.name);
        const normalized = candidateName.trim().toLocaleLowerCase();
        if (!normalized || existingNames.has(normalized)) continue;
        if (seenLocalNames.has(normalized)) continue;
        seenLocalNames.add(normalized);
        options.push({
          agent: agent.actor,
          description: safeString(candidate.description) || undefined,
          localOrigin: nonEmptyString(candidate.native_source) ?? "local",
          localRuntime: runtimeType,
          manifestVersion: "",
          name: candidateName,
          skillId: `local:${runtimeType}:${candidateName}`,
          source: "local",
          structured: false,
        });
      }
    }
    options.sort(
      (left, right) =>
        left.name.localeCompare(right.name) ||
        safeString(left.agent.display_name).localeCompare(
          safeString(right.agent.display_name),
        ),
    );
    return options;
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scanSignature tracks scanResults data changes
  }, [enabled, roomLocalAgents, scanSignature, scanTargets]);
}
