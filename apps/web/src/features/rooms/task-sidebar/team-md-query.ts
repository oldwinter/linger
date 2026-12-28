import { queryOptions } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import type {
  TeamHubTeamMdDocument,
  TeamHubTeamMdParticipant,
} from "@/features/teamhub/teamhub-types";

import { roomTeamMdQueryKey } from "../room-queries";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      items.push(entry);
    }
  }
  return items;
}

function normalizeParticipant(value: unknown): TeamHubTeamMdParticipant | null {
  if (!isRecord(value)) return null;
  const role = typeof value.role === "string" ? value.role : undefined;
  return {
    actor_id: typeof value.actor_id === "string" ? value.actor_id : "",
    name: typeof value.name === "string" ? value.name : "",
    receive_from: normalizeStringList(value.receive_from),
    report_to: normalizeStringList(value.report_to),
    ...(role !== undefined ? { role } : {}),
  };
}

function emptyParticipant(): TeamHubTeamMdParticipant {
  return {
    actor_id: "",
    name: "",
    receive_from: [],
    report_to: [],
  };
}

/**
 * Normalizes raw `/v0/rooms/{roomId}/team-md` payloads so Go nil-slices,
 * missing participants, or malformed scalar fields cannot crash consumers.
 */
export function normalizeTeamMdDocument(
  raw: unknown,
): TeamHubTeamMdDocument | null {
  if (!isRecord(raw)) return null;
  const members: TeamHubTeamMdParticipant[] = [];
  if (Array.isArray(raw.members)) {
    for (const entry of raw.members) {
      const participant = normalizeParticipant(entry);
      if (participant) members.push(participant);
    }
  }
  const revision =
    typeof raw.revision === "number" && Number.isFinite(raw.revision)
      ? raw.revision
      : (undefined as unknown as number);
  return {
    collaborate_pattern: (typeof raw.collaborate_pattern === "string"
      ? raw.collaborate_pattern
      : "") as TeamHubTeamMdDocument["collaborate_pattern"],
    members,
    orchestrator: normalizeParticipant(raw.orchestrator) ?? emptyParticipant(),
    raw_markdown: typeof raw.raw_markdown === "string" ? raw.raw_markdown : "",
    revision,
    task_goal: typeof raw.task_goal === "string" ? raw.task_goal : "",
    updated_at: typeof raw.updated_at === "string" ? raw.updated_at : "",
  };
}

export function roomTeamMdQueryOptions(
  client: TeamHubClient,
  tenantId: string,
  roomId: string,
) {
  return queryOptions({
    queryKey: roomTeamMdQueryKey(tenantId, roomId),
    queryFn: async () => {
      try {
        const raw = await teamHubData(
          client.api.GET("/v0/rooms/{roomId}/team-md", {
            params: { path: { roomId } },
          }),
        );
        return normalizeTeamMdDocument(raw);
      } catch (error) {
        if (error instanceof TeamHubError && error.status === 404) return null;
        throw error;
      }
    },
    staleTime: 0,
    retry: false,
  });
}
