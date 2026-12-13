import type { QueryClient } from "@tanstack/react-query";

import { idempotencyHeader, teamHubData } from "@/features/teamhub/teamhub-api";
import {
  createTeamHubIdempotencyKey,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import type {
  TeamHubAgentReasoningEffort,
  TeamHubLocalRuntimeType,
  TeamHubRoomListItem,
  TeamHubRoutine,
  TeamHubTenantAgent,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import {
  anotherMeQueryKey,
  roomRoutinesQueryKey,
  tenantActorsQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
  tenantRoomsQueryKey,
} from "@/features/rooms/room-queries";
import { createTenantAgent } from "@/features/rooms/members/create-tenant-agent";
import { agentMemoryQueryKey } from "@/features/rooms/members/agent-memory-panel";
import {
  isHelperPurpose,
  type HelperProfileSummary,
  type HelperPurpose,
  type ReuseExperienceDraft,
} from "./helper-model";

/**
 * Forward-compatible structured helper fields that `lx-helpers-core` will
 * surface on `TenantAgent` once the shared OpenAPI contract lands.
 * Reading them via a narrow guard lets the Web/Desktop client seamlessly
 * hydrate real backend helper metadata without fabricating a second store.
 */
interface CoreHelperExtensionFields {
  readonly helper_purpose?: unknown;
  readonly helper_expectation?: unknown;
  readonly helper_rule?: unknown;
  readonly archived_at?: unknown;
  readonly lifecycle_state?: unknown;
}

/**
 * Capability flags describing which dedicated `lx-helpers-core` backend
 * contracts are currently wired into `@linger/wire-contracts`.
 * Updated in one place when `lx-helpers-core` merges its OpenAPI contract.
 */
export const HELPER_CORE_CONTRACT_STATUS = {
  /** Dedicated structured helper_purpose / helper_expectation fields on Agent API. */
  structuredPurposeContract: false,
  /** Dedicated active-helper archive & restore endpoints with server-side preflight. */
  activeHelperArchiveContract: false,
  /** Dedicated atomic goal-completion + authorized handoff endpoint. */
  atomicHandoffContract: false,
  /** Dedicated structured reference note / citation contract. */
  structuredReferenceMaterialsContract: false,
} as const;

export interface HelperPlacementInput {
  readonly computerId: string;
  readonly workspaceGrantId: string;
  readonly runtimeType: TeamHubLocalRuntimeType;
  readonly model: string;
  readonly reasoningEffort?: TeamHubAgentReasoningEffort;
}

export interface CreateHelperInput {
  readonly tenantId: string;
  readonly name: string;
  readonly description: string;
  readonly purpose: HelperPurpose;
  readonly expectation: string;
  readonly placement: HelperPlacementInput;
  readonly confirmedExperiences?: readonly string[];
  readonly templateId?: string;
  readonly avatarKey?: string;
}

export interface CreateHelperResult {
  readonly actorId: string;
  readonly roomId: string;
}

export interface UpdateHelperInput {
  readonly tenantId: string;
  readonly agentId: string;
  readonly expectedConfigurationRevision: number;
  readonly name: string;
  readonly description: string;
  readonly purpose?: HelperPurpose;
  readonly expectation: string;
  readonly existingInstructions: string;
  readonly pauseEnabledRoutines?: readonly TeamHubRoutine[];
}

export interface SaveHelperSnippetInput {
  readonly tenantId: string;
  readonly targetAgentActorId: string;
  readonly topic: string;
  readonly content: string;
  readonly sourceLabel: string;
}

export interface CompleteHelperGoalInput {
  readonly tenantId: string;
  readonly roomId: string;
  readonly workItem: TeamHubWorkItem;
  readonly summaryNote?: string;
  readonly handoff?: {
    readonly targetAgentActorId: string;
    readonly sourceHelperName: string;
    readonly entries: readonly {
      readonly title: string;
      readonly content: string;
    }[];
  };
}

/** Reads structured helper fields from a TeamHub TenantAgent + optional Direct Room. */
export function resolveHelperProfileFromAgent({
  agent,
  currentActorId,
  directRoom,
}: {
  readonly agent: TeamHubTenantAgent;
  readonly currentActorId?: string;
  readonly directRoom?: TeamHubRoomListItem;
}): HelperProfileSummary {
  const ext = agent as TeamHubTenantAgent & CoreHelperExtensionFields;
  const purpose = isHelperPurpose(ext.helper_purpose)
    ? ext.helper_purpose
    : undefined;
  const rawExpectation =
    typeof ext.helper_expectation === "string"
      ? ext.helper_expectation
      : typeof ext.helper_rule === "string"
        ? ext.helper_rule
        : undefined;
  const archivedAt =
    typeof ext.archived_at === "string"
      ? ext.archived_at
      : directRoom?.archived_at;
  const archived = ext.lifecycle_state === "archived" || Boolean(archivedAt);
  const isAnotherMe = agent.agent_type === "anotherme";
  const sponsorOwned =
    currentActorId !== undefined && agent.created_by.id === currentActorId;

  return {
    actorId: agent.actor.id,
    roomId: directRoom?.id,
    name: agent.actor.display_name,
    description: agent.description ?? "",
    purpose,
    expectation: rawExpectation?.trim() || undefined,
    archived,
    archivedAt,
    isAnotherMe,
    canEdit: sponsorOwned && !isAnotherMe && !archived,
    canArchive: sponsorOwned && !isAnotherMe,
    canWriteMaterials: sponsorOwned && !isAnotherMe && !archived,
    configurationRevision: agent.configuration_revision,
  };
}

/** Builds a normalized list of HelperProfileSummary values from real TeamHub queries. */
export function buildHelperDirectory({
  agents,
  currentActorId,
  rooms,
}: {
  readonly agents: readonly TeamHubTenantAgent[];
  readonly currentActorId?: string;
  readonly rooms: readonly TeamHubRoomListItem[];
}): HelperProfileSummary[] {
  const directRoomByActorId = new Map<string, TeamHubRoomListItem>();
  for (const room of rooms) {
    if (room.kind === "direct" && room.direct_peer?.id) {
      directRoomByActorId.set(room.direct_peer.id, room);
    }
  }
  return agents
    .filter((agent) => Boolean(agent?.actor?.id))
    .map((agent) =>
      resolveHelperProfileFromAgent({
        agent,
        currentActorId,
        directRoom: directRoomByActorId.get(agent.actor.id),
      }),
    );
}

/**
 * Formats helper guidance for real Agent creation while keeping user-facing
 * boundaries explicit (reminders never auto-enabled; reference helpers stay quiet;
 * reused experience includes only explicitly confirmed items).
 */
export function composeHelperInstructions({
  confirmedExperiences,
  description,
  expectation,
  purpose,
}: {
  readonly confirmedExperiences?: readonly string[];
  readonly description: string;
  readonly expectation: string;
  readonly purpose: HelperPurpose;
}): string {
  const lines: string[] = [];
  if (purpose === "goal") {
    lines.push("Focus on completing the user's goal cleanly and clearly.");
    if (expectation.trim()) {
      lines.push(`Completion criteria: ${expectation.trim()}`);
    }
  } else if (purpose === "ongoing") {
    lines.push(
      "Provide ongoing follow-up help. Never enable proactive reminders without explicit user confirmation.",
    );
    if (expectation.trim()) {
      lines.push(`Preferred cadence: ${expectation.trim()}`);
    }
  } else {
    lines.push(
      "Answer questions on demand using saved notes and provided materials, citing sources whenever used. Stay quiet without proactive reminders.",
    );
    if (expectation.trim()) {
      lines.push(`Priority reference sources: ${expectation.trim()}`);
    }
  }
  if (description.trim()) {
    lines.push(`Scope: ${description.trim()}`);
  }
  if (confirmedExperiences && confirmedExperiences.length > 0) {
    lines.push("Confirmed reusable experience:");
    for (const item of confirmedExperiences) {
      const clean = item.trim();
      if (clean) lines.push(`- ${clean}`);
    }
  }
  return lines.join("\n");
}

export async function invalidateHelperQueries(
  queryClient: QueryClient,
  tenantId: string,
  roomId?: string,
) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: tenantActorsQueryKey(tenantId) }),
    queryClient.invalidateQueries({ queryKey: tenantAgentsQueryKey(tenantId) }),
    queryClient.invalidateQueries({
      queryKey: tenantAgentAvailabilityQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({ queryKey: anotherMeQueryKey(tenantId) }),
    queryClient.invalidateQueries({ queryKey: tenantRoomsQueryKey(tenantId) }),
    queryClient.invalidateQueries({
      queryKey: ["teamhub", tenantId, "work-items"],
    }),
    ...(roomId
      ? [
          queryClient.invalidateQueries({
            queryKey: roomRoutinesQueryKey(tenantId, roomId),
          }),
        ]
      : []),
  ]);
}

/**
 * Creates a real TeamHub Agent + Direct Room for a new Helper.
 * Reminders are NEVER auto-enabled during creation.
 */
export async function createHelperWithPlacement(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: CreateHelperInput,
): Promise<CreateHelperResult> {
  const instructions = composeHelperInstructions({
    confirmedExperiences: input.confirmedExperiences,
    description: input.description,
    expectation: input.expectation,
    purpose: input.purpose,
  });

  const actor = await createTenantAgent(client, {
    agentType: "general",
    ...(input.avatarKey ? { avatarKey: input.avatarKey } : {}),
    description: input.description.trim(),
    instructions,
    model: input.placement.model,
    name: input.name.trim(),
    placement: {
      computerId: input.placement.computerId,
      runtimeType: input.placement.runtimeType,
      type: "local",
      workspaceGrantId: input.placement.workspaceGrantId,
    },
    reasoningEffort: input.placement.reasoningEffort,
    ...(input.templateId ? { templateId: input.templateId } : {}),
    tenantId: input.tenantId,
    visibilityScope: "sponsor",
  });

  const directRoom = await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/direct-rooms", {
      params: { path: { tenantId: input.tenantId } },
      body: { peer_actor_id: actor.id },
    }),
  );

  await invalidateHelperQueries(queryClient, input.tenantId, directRoom.id);

  return { actorId: actor.id, roomId: directRoom.id };
}

/**
 * Updates a real TeamHub Agent's profile and pauses enabled routines if the
 * user confirmed a purpose change away from `ongoing` (or cadence change).
 */
export async function updateHelperProfile(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: UpdateHelperInput,
): Promise<void> {
  const nextInstructions = input.purpose
    ? composeHelperInstructions({
        description: input.description,
        expectation: input.expectation,
        purpose: input.purpose,
      })
    : input.existingInstructions;

  await teamHubData(
    client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
      params: { path: { tenantId: input.tenantId, agentId: input.agentId } },
      body: {
        description: input.description.trim(),
        expected_configuration_revision: input.expectedConfigurationRevision,
        instructions: nextInstructions,
        name: input.name.trim(),
      },
    }),
  );

  if (input.pauseEnabledRoutines && input.pauseEnabledRoutines.length > 0) {
    await Promise.all(
      input.pauseEnabledRoutines
        .filter((routine) => routine.enabled)
        .map((routine) =>
          teamHubData(
            client.api.PATCH("/v0/routines/{routineId}", {
              params: { path: { routineId: routine.id } },
              body: {
                enabled: false,
                expected_revision: routine.revision,
              },
            }),
          ),
        ),
    );
  }

  await invalidateHelperQueries(queryClient, input.tenantId);
}

/**
 * Appends a user-authored or conversation-selected snippet to an authorized
 * helper's real Agent Memory store with optimistic concurrency (`expected_revision`).
 */
export async function saveSnippetToHelperMemory(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: SaveHelperSnippetInput,
): Promise<void> {
  const current = await teamHubData(
    client.api.GET("/v0/tenants/{tenantId}/agents/{agentId}/memory", {
      params: {
        path: {
          tenantId: input.tenantId,
          agentId: input.targetAgentActorId,
        },
      },
    }),
  );

  const heading = input.topic.trim();
  const body = input.content.trim();
  const source = input.sourceLabel.trim();
  const block = [`### ${heading}`, body, source ? `Source: ${source}` : ""]
    .filter(Boolean)
    .join("\n");

  const existingMemory = current.memory.trim();
  const nextMemory = existingMemory ? `${existingMemory}\n\n${block}` : block;

  await teamHubData(
    client.api.PUT("/v0/tenants/{tenantId}/agents/{agentId}/memory", {
      params: {
        path: {
          tenantId: input.tenantId,
          agentId: input.targetAgentActorId,
        },
      },
      body: {
        expected_revision: current.revision,
        memory: nextMemory,
        note: `Saved material: ${heading}`,
        summary: current.summary,
      },
    }),
  );

  await queryClient.invalidateQueries({
    queryKey: agentMemoryQueryKey(input.tenantId, input.targetAgentActorId),
  });
}

/**
 * Completes a real goal WorkItem and optionally hands off ONLY explicitly
 * user-selected entries to an authorized target helper.
 */
export async function completeHelperGoalWithHandoff(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: CompleteHelperGoalInput,
): Promise<void> {
  await teamHubData(
    client.api.POST("/v0/work-items/{workItemId}/transitions", {
      params: {
        path: { workItemId: input.workItem.id },
        header: idempotencyHeader(createTeamHubIdempotencyKey()),
      },
      body: {
        expected_version: input.workItem.version,
        resolution: "completed",
        state: "resolved",
      },
    }),
  );

  if (input.handoff && input.handoff.entries.length > 0) {
    const mergedContent = input.handoff.entries
      .map((entry) => `- ${entry.title}: ${entry.content}`)
      .join("\n");
    await saveSnippetToHelperMemory(client, queryClient, {
      content: mergedContent,
      sourceLabel: input.handoff.sourceHelperName,
      targetAgentActorId: input.handoff.targetAgentActorId,
      tenantId: input.tenantId,
      topic: input.workItem.title,
    });
  }

  await invalidateHelperQueries(queryClient, input.tenantId, input.roomId);
}

/**
 * Creates a new goal WorkItem for a helper carrying ONLY explicitly confirmed
 * experience lines (never old chat history, permissions, or reminder schedules).
 */
export async function createHelperGoalFromExperience(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: {
    readonly tenantId: string;
    readonly roomId: string;
    readonly assigneeActorId: string;
    readonly title: string;
    readonly draft: ReuseExperienceDraft;
  },
): Promise<TeamHubWorkItem> {
  const descriptionParts: string[] = [];
  if (input.draft.goalPrompt) {
    descriptionParts.push(input.draft.goalPrompt);
  }
  if (input.draft.completionCriteria) {
    descriptionParts.push(`Done criteria: ${input.draft.completionCriteria}`);
  }
  if (input.draft.confirmedExperiences.length > 0) {
    descriptionParts.push(
      [
        "Confirmed experience:",
        ...input.draft.confirmedExperiences.map((line) => `- ${line}`),
      ].join("\n"),
    );
  }

  const created = await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/work-items", {
      params: {
        path: { tenantId: input.tenantId },
        header: idempotencyHeader(createTeamHubIdempotencyKey()),
      },
      body: {
        assignee_actor_ids: [input.assigneeActorId],
        description: descriptionParts.join("\n\n"),
        kind: "issue",
        origin_room_id: input.roomId,
        priority: "medium",
        title: input.title.trim(),
      },
    }),
  );

  await invalidateHelperQueries(queryClient, input.tenantId, input.roomId);
  return created;
}
