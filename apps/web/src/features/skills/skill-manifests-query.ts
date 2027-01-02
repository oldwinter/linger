import { queryOptions } from "@tanstack/react-query";

import { loadAllManifestPages } from "@/features/rooms/members/manifest-pages";
import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubSkillManifest } from "@/features/teamhub/teamhub-types";
import {
  isPlainRecord,
  nonEmptyString,
  safeFiniteNumber,
  safeString,
} from "@/lib/payload-records";

/**
 * Normalizes raw `skill-manifests` entries at the shared query boundary so
 * null items, non-plain entries, or missing/object fields never crash Room Chat,
 * Live Panels, or Skills views.
 */
export function normalizeSkillManifests(
  items: unknown,
): TeamHubSkillManifest[] {
  if (!Array.isArray(items)) return [];
  return items.flatMap((entry): TeamHubSkillManifest[] => {
    if (!isPlainRecord(entry)) return [];
    const skillId = nonEmptyString(entry.skill_id);
    if (!skillId) return [];
    const packageName = nonEmptyString(entry.package_name);
    const name = nonEmptyString(entry.name) ?? packageName ?? skillId;
    return [
      {
        ...entry,
        access_scope:
          entry.access_scope === "platform" || entry.access_scope === "owner"
            ? entry.access_scope
            : "tenant",
        availability: entry.availability === "disabled" ? "disabled" : "active",
        config_schema: isPlainRecord(entry.config_schema)
          ? entry.config_schema
          : {},
        created_at: safeString(entry.created_at),
        created_by_actor_id: safeString(entry.created_by_actor_id),
        description: safeString(entry.description),
        file_count: safeFiniteNumber(entry.file_count, 0),
        manifest_version: safeString(entry.manifest_version),
        name,
        owner_actor_id: nonEmptyString(entry.owner_actor_id) ?? undefined,
        package_name: packageName ?? name,
        package_sha256: safeString(entry.package_sha256),
        size_bytes: safeFiniteNumber(entry.size_bytes, 0),
        skill_id: skillId,
        tenant_id: safeString(entry.tenant_id),
        updated_at: safeString(entry.updated_at),
        updated_by_actor_id: safeString(entry.updated_by_actor_id),
      },
    ];
  });
}

export function skillManifestsQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "skill-manifests"] as const;
}

export function skillManifestsQueryOptions(
  client: TeamHubClient,
  tenantId: string,
) {
  return queryOptions({
    queryKey: skillManifestsQueryKey(tenantId),
    queryFn: async () =>
      normalizeSkillManifests(
        await loadAllManifestPages((page) =>
          teamHubData(
            client.api.GET("/v0/tenants/{tenantId}/skill-manifests", {
              params: { path: { tenantId }, query: page },
            }),
          ),
        ),
      ),
    staleTime: 60_000,
  });
}
