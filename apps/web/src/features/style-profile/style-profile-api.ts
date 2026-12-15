import { queryOptions, type QueryClient } from "@tanstack/react-query";

import {
  detachKnowledgeSourceFromHelper,
  listHelperKnowledgeSources,
  searchMountedLocalVaults,
  type HelperKnowledgeSourceEntry,
} from "@/features/local-vaults/api";
import { helperKnowledgeSourcesQueryKey } from "@/features/helpers/helper-contract";
import { tenantAgentsQueryKey } from "@/features/rooms/room-queries";
import * as teamHubApi from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";

import {
  STYLE_PROFILE_DEFAULT_TITLE,
  STYLE_PROFILE_PROVENANCE,
  type LocalStyleSample,
} from "./style-analyzer";

export const helperStyleSourcesQueryKey = helperKnowledgeSourcesQueryKey;

export interface PersonalStyleProfileRecord {
  readonly exists: boolean;
  readonly markdown: string;
  readonly mirror_path: string;
  readonly updated_at?: string;
}

export const personalStyleProfileQueryKey = (tenantId: string) =>
  ["teamhub", tenantId, "personal-style-profile"] as const;

export function normalizePersonalStyleProfile(
  raw: Partial<PersonalStyleProfileRecord> | null | undefined,
): PersonalStyleProfileRecord {
  return {
    exists: Boolean(raw?.exists),
    markdown: typeof raw?.markdown === "string" ? raw.markdown : "",
    mirror_path: typeof raw?.mirror_path === "string" ? raw.mirror_path : "",
    ...(typeof raw?.updated_at === "string"
      ? { updated_at: raw.updated_at }
      : {}),
  };
}

export function personalStyleProfileQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
) {
  return queryOptions({
    queryKey: personalStyleProfileQueryKey(tenantId),
    queryFn: async (): Promise<PersonalStyleProfileRecord> =>
      normalizePersonalStyleProfile(
        await teamHubApi.teamHubData(
          client.api.GET("/v0/tenants/{tenantId}/style-profile", {
            params: { path: { tenantId } },
          }),
        ),
      ),
    staleTime: 15_000,
  });
}

export async function savePersonalStyleProfile(
  client: Pick<TeamHubClient, "api">,
  queryClient: QueryClient,
  tenantId: string,
  markdown: string,
): Promise<PersonalStyleProfileRecord> {
  const saved = normalizePersonalStyleProfile(
    await teamHubApi.teamHubData(
      client.api.PUT("/v0/tenants/{tenantId}/style-profile", {
        body: { markdown },
        params: { path: { tenantId } },
      }),
    ),
  );
  queryClient.setQueryData(personalStyleProfileQueryKey(tenantId), saved);
  await queryClient.invalidateQueries({ queryKey: ["vault-mirror", tenantId] });
  return saved;
}

export function findMountedStyleProfileSource(
  sources: readonly HelperKnowledgeSourceEntry[],
): HelperKnowledgeSourceEntry | undefined {
  if (!Array.isArray(sources)) return undefined;
  return sources.find(
    (source) =>
      Boolean(source) &&
      source.source_kind === "note" &&
      ((typeof (source as { provenance_label?: unknown }).provenance_label ===
        "string" &&
        (source as { provenance_label: string }).provenance_label
          .trim()
          .toLowerCase() === STYLE_PROFILE_PROVENANCE) ||
        (typeof source.title === "string" &&
          source.title.trim().toLowerCase() ===
            STYLE_PROFILE_DEFAULT_TITLE.toLowerCase())),
  );
}

/**
 * Mounts (or refreshes) `style-profile.md` as a structured knowledge note on a
 * Helper so runtime prompts inject `<writing-style-profile>` automatically.
 */
export async function mountStyleProfileToHelper(
  client: Pick<TeamHubClient, "api">,
  queryClient: QueryClient,
  input: {
    readonly tenantId: string;
    readonly agentId: string;
    readonly markdown: string;
  },
): Promise<void> {
  const existing = await listHelperKnowledgeSources({
    agentId: input.agentId,
    client: client.api,
    tenantId: input.tenantId,
  });
  const previous = findMountedStyleProfileSource(existing);
  if (previous) {
    await detachKnowledgeSourceFromHelper({
      agentId: input.agentId,
      client: client.api,
      sourceId: previous.id,
      tenantId: input.tenantId,
    });
  }

  await teamHubApi.teamHubData(
    client.api.POST(
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      {
        body: {
          content: input.markdown.trim().slice(0, 7500),
          provenance_label: STYLE_PROFILE_PROVENANCE,
          source_kind: "note",
          title: STYLE_PROFILE_DEFAULT_TITLE,
        },
        params: {
          header: teamHubApi.idempotencyHeader(createTeamHubIdempotencyKey()),
          path: { agentId: input.agentId, tenantId: input.tenantId },
        },
      },
    ),
  );

  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: helperKnowledgeSourcesQueryKey(input.tenantId, input.agentId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantAgentsQueryKey(input.tenantId),
    }),
  ]);
}

export async function unmountStyleProfileFromHelper(
  client: Pick<TeamHubClient, "api">,
  queryClient: QueryClient,
  input: {
    readonly tenantId: string;
    readonly agentId: string;
    readonly sourceId: string;
  },
): Promise<void> {
  await detachKnowledgeSourceFromHelper({
    agentId: input.agentId,
    client: client.api,
    sourceId: input.sourceId,
    tenantId: input.tenantId,
  });

  await Promise.all([
    queryClient.invalidateQueries({
      queryKey: helperKnowledgeSourcesQueryKey(input.tenantId, input.agentId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantAgentsQueryKey(input.tenantId),
    }),
  ]);
}

/**
 * Samples local note excerpts from user-authorized mounted Obsidian Vaults via
 * Desktop IPC / local daemon without sending any data to external models.
 */
export async function sampleAuthorizedVaultExcerpts(params: {
  readonly client: TeamHubClient;
  readonly tenantId: string;
  readonly computerId?: string;
  readonly vaults: readonly {
    readonly vaultId: string;
    readonly label: string;
    readonly pathPrefix?: string;
  }[];
}): Promise<LocalStyleSample[]> {
  const samples: LocalStyleSample[] = [];
  const seedQueries = ["*", "the", "\u7684"];

  for (const vault of params.vaults) {
    let collected = 0;
    const seenPaths = new Set<string>();
    const prefix = vault.pathPrefix?.trim().replace(/^\/+/u, "") ?? "";

    for (const q of seedQueries) {
      if (collected >= 8) break;
      try {
        const res = await searchMountedLocalVaults({
          client: params.client.api,
          computerId: params.computerId,
          limit: 12,
          query: q,
          tenantId: params.tenantId,
          vaultId: vault.vaultId,
        });
        for (const hit of res.hits) {
          if (collected >= 8) break;
          if (
            prefix &&
            !hit.rel_path.toLowerCase().startsWith(prefix.toLowerCase())
          ) {
            continue;
          }
          if (seenPaths.has(hit.rel_path)) continue;
          const excerpt = (hit.snippet ?? "").trim();
          if (excerpt.length < 16) continue;
          seenPaths.add(hit.rel_path);
          samples.push({
            label: `${vault.label}/${hit.rel_path}`,
            sourceKind: "obsidian_vault",
            text: excerpt,
          });
          collected += 1;
        }
      } catch {
        // Ignore a single failed query and proceed with other authorized sources.
      }
    }
  }

  return samples;
}
