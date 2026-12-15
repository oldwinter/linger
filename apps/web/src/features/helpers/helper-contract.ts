import type { QueryClient } from "@tanstack/react-query";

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
  TeamHubAgentArchivePreview,
  TeamHubAgentArchiveRequest,
  TeamHubAgentArchiveResponse,
  TeamHubAgentReasoningEffort,
  TeamHubAgentRestoreResponse,
  TeamHubHelperFromConversationRequest,
  TeamHubHelperFromConversationResponse,
  TeamHubHelperGoalCompleteResponse,
  TeamHubHelperHandoffCommitResponse,
  TeamHubHelperHandoffItemInput,
  TeamHubHelperHandoffPreview,
  TeamHubHelperIntakePlanResponse,
  TeamHubHelperKnowledgeSource,
  TeamHubHelperOverview,
  TeamHubHelperPurpose,
  TeamHubLocalRuntimeType,
  TeamHubRoutine,
  TeamHubWorkItem,
} from "@/features/teamhub/teamhub-types";
import {
  anotherMeQueryKey,
  invalidateRoutineQueries,
  roomQueriesKey,
  tenantActorsQueryKey,
  tenantAgentAvailabilityQueryKey,
  tenantAgentsQueryKey,
  tenantRoomsQueryKey,
} from "@/features/rooms/room-queries";
import { agentMemoryQueryKey } from "@/features/rooms/members/agent-memory-panel";

import type { HelperPurpose, ReuseExperienceDraft } from "./helper-model";
import {
  appendPermanentRuleToInstructions,
  mergeNeverRedlinesIntoInstructions,
} from "./helper-brief";
export {
  buildHelperDirectory,
  fromWireHelperPurpose,
  resolveHelperProfile,
  resolveHelperProfileFromAgent,
} from "./profile";

export const helperMemoryQueryKey = agentMemoryQueryKey;

/**
 * Capability flags confirming the shared `lx-helpers-core` OpenAPI contracts
 * (`3acd90841`) are wired into `@linger/wire-contracts`.
 */
export const HELPER_CORE_CONTRACT_STATUS = {
  structuredPurposeContract: true,
  activeHelperArchiveContract: true,
  atomicHandoffContract: true,
  structuredReferenceMaterialsContract: true,
} as const;

/** Maps UI purpose tokens to canonical TeamHub OpenAPI `HelperPurpose` values. */
export function toWireHelperPurpose(
  purpose: HelperPurpose,
): TeamHubHelperPurpose {
  switch (purpose) {
    case "goal":
      return "one_time_goal";
    case "ongoing":
      return "ongoing_help";
    case "reference":
      return "on_demand_qa";
  }
}

export function archivedHelpersQueryKey(tenantId: string) {
  return ["teamhub", tenantId, "agents", "archived"] as const;
}

export function helperOverviewQueryKey(tenantId: string, agentId: string) {
  return ["teamhub", tenantId, "agent", agentId, "helper-overview"] as const;
}

export function helperArchivePreviewQueryKey(
  tenantId: string,
  agentId: string,
) {
  return ["teamhub", tenantId, "agent", agentId, "archive-preview"] as const;
}

export function helperKnowledgeSourcesQueryKey(
  tenantId: string,
  agentId: string,
) {
  return ["teamhub", tenantId, "agent", agentId, "knowledge-sources"] as const;
}

export function archivedHelpersQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
) {
  return {
    queryKey: archivedHelpersQueryKey(tenantId),
    queryFn: () =>
      teamHubData(
        client.api.GET("/v0/tenants/{tenantId}/agents", {
          params: {
            path: { tenantId },
            query: { limit: 100, status: "archived" },
          },
        }),
      ),
    staleTime: 15_000,
  };
}

export function helperOverviewQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  agentId: string,
) {
  return {
    queryKey: helperOverviewQueryKey(tenantId, agentId),
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/agents/{agentId}/helper-overview",
          {
            params: { path: { agentId, tenantId } },
          },
        ),
      ),
    staleTime: 10_000,
  };
}

export function helperArchivePreviewQueryOptions(
  client: Pick<TeamHubClient, "api">,
  tenantId: string,
  agentId: string,
) {
  return {
    queryKey: helperArchivePreviewQueryKey(tenantId, agentId),
    queryFn: () =>
      teamHubData(
        client.api.GET(
          "/v0/tenants/{tenantId}/agents/{agentId}/archive-preview",
          {
            params: { path: { agentId, tenantId } },
          },
        ),
      ),
    staleTime: 0,
  };
}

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
  readonly neverRules?: readonly string[];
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
  readonly neverRules?: readonly string[];
  readonly pauseRoutinesOnPurposeChange?: boolean;
  readonly pauseEnabledRoutines?: readonly TeamHubRoutine[];
}

export interface SaveHelperSnippetInput {
  readonly tenantId: string;
  readonly targetAgentActorId: string;
  readonly topic: string;
  readonly content: string;
  readonly sourceLabel: string;
  readonly sourceRoomId?: string;
  readonly sourceMessageId?: string;
}

export interface CompleteHelperGoalInput {
  readonly tenantId: string;
  readonly roomId: string;
  readonly agentActorId: string;
  readonly workItem: TeamHubWorkItem;
  readonly summaryNote?: string;
  readonly handoff?: {
    readonly targetAgentActorId: string;
    readonly sourceHelperName: string;
    readonly entries: readonly {
      readonly title: string;
      readonly content: string;
      readonly sourceKind?: TeamHubHelperHandoffItemInput["source_kind"];
      readonly sourceRef?: string;
    }[];
  };
}

const MANAGED_PURPOSE_LINES = new Set([
  "Focus on completing the user's goal cleanly and clearly.",
  "Provide ongoing follow-up help. Never enable proactive reminders without explicit user confirmation.",
  "Answer questions on demand using saved notes and provided materials, citing sources whenever used. Stay quiet without proactive reminders.",
]);

const MANAGED_HEADER_PREFIXES = [
  "Completion criteria:",
  "Preferred cadence:",
  "Priority reference sources:",
  "Scope:",
] as const;

function composeManagedHeaderLines({
  description,
  expectation,
  purpose,
}: {
  readonly description: string;
  readonly expectation: string;
  readonly purpose: HelperPurpose;
}): string[] {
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
  return lines;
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
  neverRules,
  permanentRules,
  purpose,
}: {
  readonly confirmedExperiences?: readonly string[];
  readonly description: string;
  readonly expectation: string;
  readonly neverRules?: readonly string[];
  readonly permanentRules?: readonly string[];
  readonly purpose: HelperPurpose;
}): string {
  const lines = composeManagedHeaderLines({
    description,
    expectation,
    purpose,
  });
  if (confirmedExperiences && confirmedExperiences.length > 0) {
    lines.push("Confirmed reusable experience:");
    for (const item of confirmedExperiences) {
      const clean = item.trim();
      if (clean) lines.push(`- ${clean}`);
    }
  }
  let result = lines.join("\n");
  if (neverRules && neverRules.length > 0) {
    result = mergeNeverRedlinesIntoInstructions(result, neverRules);
  }
  if (permanentRules && permanentRules.length > 0) {
    for (const rule of permanentRules) {
      result = appendPermanentRuleToInstructions(result, rule);
    }
  }
  return result;
}

/**
 * Updates helper instructions without overwriting user-authored prose,
 * `Confirmed reusable experience:`, `## Never`, or `## Permanent Rules`.
 * Replaces only the leading auto-generated header block when present, or
 * synthesizes from scratch only when existing instructions are empty.
 */
export function resolveUpdatedHelperInstructions(input: {
  readonly description: string;
  readonly existingInstructions: string;
  readonly expectation: string;
  readonly neverRules?: readonly string[];
  readonly purpose?: HelperPurpose;
}): string {
  const existing = (input.existingInstructions ?? "").replace(/\r\n?/g, "\n");
  const trimmedExisting = existing.trim();

  let base: string;
  if (!trimmedExisting) {
    base = input.purpose
      ? composeManagedHeaderLines({
          description: input.description,
          expectation: input.expectation,
          purpose: input.purpose,
        }).join("\n")
      : "";
  } else {
    const lines = trimmedExisting.split("\n");
    const firstLine = lines[0]?.trim() ?? "";
    if (input.purpose && MANAGED_PURPOSE_LINES.has(firstLine)) {
      let cursor = 1;
      while (cursor < lines.length) {
        const line = lines[cursor]?.trim() ?? "";
        if (
          line.length > 0 &&
          MANAGED_HEADER_PREFIXES.some((prefix) => line.startsWith(prefix))
        ) {
          cursor += 1;
        } else {
          break;
        }
      }
      const nextHeader = composeManagedHeaderLines({
        description: input.description,
        expectation: input.expectation,
        purpose: input.purpose,
      }).join("\n");
      const remainder = lines.slice(cursor).join("\n").replace(/^\n+/, "");
      if (!remainder) {
        base = nextHeader;
      } else {
        const separator = remainder.startsWith("#") ? "\n\n" : "\n";
        base = `${nextHeader}${separator}${remainder}`;
      }
    } else {
      // Custom instructions authored by the user: preserve verbatim.
      base = trimmedExisting;
    }
  }

  if (input.neverRules !== undefined) {
    return mergeNeverRedlinesIntoInstructions(base, input.neverRules);
  }
  return base;
}

export async function invalidateHelperQueries(
  queryClient: QueryClient,
  tenantId: string,
  roomId?: string,
  agentId?: string,
) {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: tenantActorsQueryKey(tenantId) }),
    queryClient.invalidateQueries({ queryKey: tenantAgentsQueryKey(tenantId) }),
    queryClient.invalidateQueries({
      queryKey: archivedHelpersQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({
      queryKey: tenantAgentAvailabilityQueryKey(tenantId),
    }),
    queryClient.invalidateQueries({ queryKey: anotherMeQueryKey(tenantId) }),
    queryClient.invalidateQueries({ queryKey: tenantRoomsQueryKey(tenantId) }),
    queryClient.invalidateQueries({ queryKey: roomQueriesKey(tenantId) }),
    queryClient.invalidateQueries({
      queryKey: ["teamhub", tenantId, "work-items"],
    }),
    invalidateRoutineQueries(queryClient, tenantId, roomId),
    ...(agentId
      ? [
          queryClient.invalidateQueries({
            queryKey: helperOverviewQueryKey(tenantId, agentId),
          }),
          queryClient.invalidateQueries({
            queryKey: helperArchivePreviewQueryKey(tenantId, agentId),
          }),
          queryClient.invalidateQueries({
            queryKey: helperKnowledgeSourcesQueryKey(tenantId, agentId),
          }),
          queryClient.invalidateQueries({
            queryKey: agentMemoryQueryKey(tenantId, agentId),
          }),
        ]
      : []),
  ]);
}

/**
 * Creates a real TeamHub Helper (`POST /v0/tenants/{tenantId}/agents` with
 * structured `helper_purpose`, `helper_rule`, and `open_direct_room: true`).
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
    neverRules: input.neverRules,
    purpose: input.purpose,
  });

  const created = await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/agents", {
      params: { path: { tenantId: input.tenantId } },
      body: {
        agent_type: "general",
        ...(input.avatarKey ? { avatar_key: input.avatarKey } : {}),
        ...(input.description.trim()
          ? { description: input.description.trim() }
          : {}),
        helper_purpose: toWireHelperPurpose(input.purpose),
        ...(input.expectation.trim()
          ? { helper_rule: input.expectation.trim() }
          : {}),
        instructions,
        name: input.name.trim(),
        open_direct_room: true,
        runtime: {
          model: input.placement.model.trim(),
          ...(input.placement.reasoningEffort
            ? { reasoning_effort: input.placement.reasoningEffort }
            : {}),
          placement: {
            computer_id: input.placement.computerId,
            runtime_type: input.placement.runtimeType,
            type: "local" as const,
            workspace_grant_id: input.placement.workspaceGrantId,
          },
        },
        ...(input.templateId ? { template_id: input.templateId } : {}),
        visibility_scope: "sponsor",
      },
    }),
  );

  let roomId = created.direct_room_id;
  if (!roomId) {
    const directRoom = await teamHubData(
      client.api.POST("/v0/tenants/{tenantId}/direct-rooms", {
        params: { path: { tenantId: input.tenantId } },
        body: { peer_actor_id: created.actor.id },
      }),
    );
    roomId = directRoom.id;
  }

  await invalidateHelperQueries(
    queryClient,
    input.tenantId,
    roomId,
    created.actor.id,
  );

  return { actorId: created.actor.id, roomId };
}

/**
 * Updates a real TeamHub Helper's name, description, `helper_purpose`, and
 * `helper_rule`, pausing routines when leaving `ongoing_help` or changing cadence.
 */
export async function updateHelperProfile(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: UpdateHelperInput,
): Promise<void> {
  const nextInstructions = resolveUpdatedHelperInstructions({
    description: input.description,
    existingInstructions: input.existingInstructions,
    expectation: input.expectation,
    neverRules: input.neverRules,
    purpose: input.purpose,
  });

  await teamHubData(
    client.api.PATCH("/v0/tenants/{tenantId}/agents/{agentId}", {
      params: { path: { tenantId: input.tenantId, agentId: input.agentId } },
      body: {
        description: input.description.trim(),
        expected_configuration_revision: input.expectedConfigurationRevision,
        ...(input.purpose
          ? { helper_purpose: toWireHelperPurpose(input.purpose) }
          : {}),
        helper_rule: input.expectation.trim(),
        instructions: nextInstructions,
        name: input.name.trim(),
        ...(input.pauseRoutinesOnPurposeChange !== undefined
          ? {
              pause_routines_on_purpose_change:
                input.pauseRoutinesOnPurposeChange,
            }
          : {}),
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

  await invalidateHelperQueries(
    queryClient,
    input.tenantId,
    undefined,
    input.agentId,
  );
}

/**
 * Archives a Sponsor-owned Helper reversibly through the transactional archive
 * endpoint with explicit blocker policies (defaulting to blocking active runs).
 */
export async function archiveHelper(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: {
    readonly tenantId: string;
    readonly agentId: string;
    readonly roomId?: string;
    readonly expectedConfigurationRevision: number;
    readonly activeRunPolicy?: TeamHubAgentArchiveRequest["active_run_policy"];
    readonly pendingDecisionPolicy?: TeamHubAgentArchiveRequest["pending_decision_policy"];
    readonly openWorkPolicy?: TeamHubAgentArchiveRequest["open_work_policy"];
  },
): Promise<TeamHubAgentArchiveResponse> {
  const result = await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/agents/{agentId}/archive", {
      params: {
        header: idempotencyHeader(createTeamHubIdempotencyKey()),
        path: { agentId: input.agentId, tenantId: input.tenantId },
      },
      body: {
        active_run_policy: input.activeRunPolicy ?? "block",
        expected_configuration_revision: input.expectedConfigurationRevision,
        open_work_policy: input.openWorkPolicy ?? "keep_open",
        pending_decision_policy: input.pendingDecisionPolicy ?? "keep_open",
      },
    }),
  );

  await invalidateHelperQueries(
    queryClient,
    input.tenantId,
    input.roomId,
    input.agentId,
  );
  return result;
}

/**
 * Restores an archived Sponsor-owned Helper to active without backfilling
 * missed work or auto-enabling paused routines.
 */
export async function restoreHelper(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: {
    readonly tenantId: string;
    readonly agentId: string;
    readonly roomId?: string;
    readonly expectedConfigurationRevision: number;
  },
): Promise<TeamHubAgentRestoreResponse> {
  const result = await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/agents/{agentId}/restore", {
      params: {
        header: idempotencyHeader(createTeamHubIdempotencyKey()),
        path: { agentId: input.agentId, tenantId: input.tenantId },
      },
      body: {
        expected_configuration_revision: input.expectedConfigurationRevision,
      },
    }),
  );

  await invalidateHelperQueries(
    queryClient,
    input.tenantId,
    input.roomId,
    input.agentId,
  );
  return result;
}

/**
 * Saves a user-authored material or selected chat snippet into an authorized
 * Helper's curated knowledge sources (using `from-conversation` when backed by
 * an explicit source message, or `knowledge-sources` for direct notes).
 */
export async function saveSnippetToHelperMaterials(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: SaveHelperSnippetInput,
): Promise<TeamHubHelperKnowledgeSource | undefined> {
  if (input.sourceRoomId && input.sourceMessageId) {
    const body: TeamHubHelperFromConversationRequest = {
      action: "reuse_helper",
      confirmed: true,
      confirmed_summary: input.content.trim(),
      note_title: input.topic.trim(),
      reuse_mode: "add_knowledge_note",
      source_message_ids: [input.sourceMessageId],
      source_room_id: input.sourceRoomId,
      target_agent_actor_id: input.targetAgentActorId,
    };
    const response: TeamHubHelperFromConversationResponse = await teamHubData(
      client.api.POST("/v0/tenants/{tenantId}/helpers/from-conversation", {
        params: {
          header: idempotencyHeader(createTeamHubIdempotencyKey()),
          path: { tenantId: input.tenantId },
        },
        body,
      }),
    );
    await invalidateHelperQueries(
      queryClient,
      input.tenantId,
      response.direct_room_id,
      input.targetAgentActorId,
    );
    return response.created_knowledge_source;
  }

  const created = await teamHubData(
    client.api.POST(
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources",
      {
        params: {
          header: idempotencyHeader(createTeamHubIdempotencyKey()),
          path: {
            agentId: input.targetAgentActorId,
            tenantId: input.tenantId,
          },
        },
        body: {
          content: input.content.trim(),
          ...(input.sourceLabel.trim()
            ? { provenance_label: input.sourceLabel.trim() }
            : {}),
          source_kind: "note",
          title: input.topic.trim(),
        },
      },
    ),
  );

  await invalidateHelperQueries(
    queryClient,
    input.tenantId,
    undefined,
    input.targetAgentActorId,
  );
  return created;
}

export interface CreateHelperFromConversationInput {
  readonly tenantId: string;
  readonly name: string;
  readonly purpose: HelperPurpose;
  readonly expectation: string;
  readonly confirmedSummary: string;
  readonly topic: string;
  readonly placement: HelperPlacementInput;
  readonly sourceRoomId?: string;
  readonly sourceMessageIds?: readonly string[];
}

/**
 * Creates a brand-new Helper from explicitly selected & confirmed conversation
 * snippet content via `POST /v0/tenants/{tenantId}/helpers/from-conversation`
 * (`action: "create_helper"`, `confirmed: true`). Carries ONLY the user's
 * confirmed snippet text — never raw chat history, permissions, or reminders.
 */
export async function createHelperFromConversation(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: CreateHelperFromConversationInput,
): Promise<{
  readonly actorId: string;
  readonly roomId: string;
  readonly response: TeamHubHelperFromConversationResponse;
}> {
  const confirmedSummary = input.confirmedSummary.trim();
  const topic = input.topic.trim();
  const expectation = input.expectation.trim();
  const instructions = composeHelperInstructions({
    confirmedExperiences: confirmedSummary ? [confirmedSummary] : undefined,
    description: topic || confirmedSummary.slice(0, 140),
    expectation,
    purpose: input.purpose,
  });

  const body: TeamHubHelperFromConversationRequest = {
    action: "create_helper",
    confirmed: true,
    confirmed_summary: confirmedSummary,
    description: (topic || confirmedSummary).slice(0, 240),
    helper_purpose: toWireHelperPurpose(input.purpose),
    ...(expectation ? { helper_rule: expectation } : {}),
    instructions,
    name: input.name.trim(),
    ...(topic ? { note_title: topic } : {}),
    runtime: {
      model: input.placement.model.trim(),
      ...(input.placement.reasoningEffort
        ? { reasoning_effort: input.placement.reasoningEffort }
        : {}),
      placement: {
        computer_id: input.placement.computerId,
        runtime_type: input.placement.runtimeType,
        type: "local" as const,
        workspace_grant_id: input.placement.workspaceGrantId,
      },
    },
    ...(input.sourceRoomId ? { source_room_id: input.sourceRoomId } : {}),
    ...(input.sourceMessageIds?.length
      ? { source_message_ids: [...input.sourceMessageIds] }
      : {}),
  };

  const response = await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/helpers/from-conversation", {
      params: {
        header: idempotencyHeader(createTeamHubIdempotencyKey()),
        path: { tenantId: input.tenantId },
      },
      body,
    }),
  );

  const actorId = response.agent.actor.id;
  let roomId = response.direct_room_id;
  if (!roomId) {
    const directRoom = await teamHubData(
      client.api.POST("/v0/tenants/{tenantId}/direct-rooms", {
        params: { path: { tenantId: input.tenantId } },
        body: { peer_actor_id: actorId },
      }),
    );
    roomId = directRoom.id;
  }

  await invalidateHelperQueries(queryClient, input.tenantId, roomId, actorId);
  return { actorId, response, roomId };
}

/** Creates a goal WorkItem assigned to a Helper in its Direct Room. */
export async function createHelperGoal(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: {
    readonly tenantId: string;
    readonly roomId: string;
    readonly assigneeActorId: string;
    readonly title: string;
    readonly criteria: string;
  },
): Promise<TeamHubWorkItem> {
  const created = await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/work-items", {
      params: {
        path: { tenantId: input.tenantId },
        header: idempotencyHeader(createTeamHubIdempotencyKey()),
      },
      body: {
        assignee_actor_ids: [input.assigneeActorId],
        description: input.criteria.trim(),
        kind: "issue",
        origin_room_id: input.roomId,
        priority: "medium",
        title: input.title.trim(),
      },
    }),
  );
  await invalidateHelperQueries(
    queryClient,
    input.tenantId,
    input.roomId,
    input.assigneeActorId,
  );
  return created;
}

export async function deleteHelperKnowledgeSource(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: {
    readonly tenantId: string;
    readonly agentId: string;
    readonly sourceId: string;
  },
): Promise<void> {
  await teamHubDone(
    client.api.DELETE(
      "/v0/tenants/{tenantId}/agents/{agentId}/knowledge-sources/{sourceId}",
      {
        params: {
          path: {
            agentId: input.agentId,
            sourceId: input.sourceId,
            tenantId: input.tenantId,
          },
        },
      },
    ),
  );
  await invalidateHelperQueries(
    queryClient,
    input.tenantId,
    undefined,
    input.agentId,
  );
}

/** Requests a server-verified preview + SHA-256 digest for selective handoff. */
export async function previewHelperHandoff(
  client: TeamHubClient,
  input: {
    readonly tenantId: string;
    readonly sourceAgentActorId: string;
    readonly mode: "to_existing_helper" | "to_new_helper";
    readonly targetAgentActorId?: string;
    readonly workItemId?: string;
    readonly selectedItems?: readonly TeamHubHelperHandoffItemInput[];
  },
): Promise<TeamHubHelperHandoffPreview> {
  return await teamHubData(
    client.api.POST(
      "/v0/tenants/{tenantId}/agents/{agentId}/handoffs/preview",
      {
        params: {
          path: {
            agentId: input.sourceAgentActorId,
            tenantId: input.tenantId,
          },
        },
        body: {
          mode: input.mode,
          ...(input.targetAgentActorId
            ? { target_agent_actor_id: input.targetAgentActorId }
            : {}),
          ...(input.workItemId ? { work_item_id: input.workItemId } : {}),
          ...(input.selectedItems
            ? { selected_items: [...input.selectedItems] }
            : {}),
        },
      },
    ),
  );
}

/**
 * Completes a real goal Work Item via `completeHelperGoal` and optionally
 * executes a preview-confirmed selective handoff (`to_existing_helper`) of
 * ONLY user-checked entries to an authorized active Helper.
 */
export async function completeHelperGoalWithHandoff(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: CompleteHelperGoalInput,
): Promise<TeamHubHelperGoalCompleteResponse> {
  const completed = await teamHubData(
    client.api.POST(
      "/v0/tenants/{tenantId}/agents/{agentId}/goals/{workItemId}/complete",
      {
        params: {
          header: idempotencyHeader(createTeamHubIdempotencyKey()),
          path: {
            agentId: input.agentActorId,
            tenantId: input.tenantId,
            workItemId: input.workItem.id,
          },
        },
        body: {
          expected_version: input.workItem.version,
          ...(input.summaryNote?.trim()
            ? { summary: input.summaryNote.trim() }
            : {}),
        },
      },
    ),
  );

  if (input.handoff && input.handoff.entries.length > 0) {
    const selectedItems: TeamHubHelperHandoffItemInput[] =
      input.handoff.entries.map((entry) => ({
        content: entry.content.trim(),
        ...(entry.sourceKind ? { source_kind: entry.sourceKind } : {}),
        ...(entry.sourceRef ? { source_ref: entry.sourceRef } : {}),
        title: entry.title.trim(),
      }));
    const preview = await previewHelperHandoff(client, {
      mode: "to_existing_helper",
      selectedItems,
      sourceAgentActorId: input.agentActorId,
      targetAgentActorId: input.handoff.targetAgentActorId,
      tenantId: input.tenantId,
      workItemId: input.workItem.id,
    });
    await teamHubData(
      client.api.POST("/v0/tenants/{tenantId}/agents/{agentId}/handoffs", {
        params: {
          header: idempotencyHeader(createTeamHubIdempotencyKey()),
          path: {
            agentId: input.agentActorId,
            tenantId: input.tenantId,
          },
        },
        body: {
          confirmed_items: preview.confirmed_items,
          confirmed_payload_sha256: preview.payload_sha256,
          mode: "to_existing_helper",
          target_agent_actor_id: input.handoff.targetAgentActorId,
          work_item_id: input.workItem.id,
        },
      }),
    );
    await invalidateHelperQueries(
      queryClient,
      input.tenantId,
      undefined,
      input.handoff.targetAgentActorId,
    );
  }

  await invalidateHelperQueries(
    queryClient,
    input.tenantId,
    input.roomId,
    input.agentActorId,
  );
  return completed;
}

/**
 * Starts a brand-new Helper carrying ONLY explicitly confirmed experience items
 * via the server-verified `to_new_helper` handoff protocol (never copying old
 * chat history, permissions/credentials, or reminder schedules).
 */
export async function commitReuseExperienceHandoff(
  client: TeamHubClient,
  queryClient: QueryClient,
  input: {
    readonly tenantId: string;
    readonly sourceAgentActorId: string;
    readonly name: string;
    readonly description: string;
    readonly purpose: HelperPurpose;
    readonly expectation: string;
    readonly placement?: HelperPlacementInput;
    readonly selectedItems: readonly TeamHubHelperHandoffItemInput[];
  },
): Promise<{
  readonly actorId: string;
  readonly roomId: string;
  readonly response: TeamHubHelperHandoffCommitResponse;
}> {
  const preview = await previewHelperHandoff(client, {
    mode: "to_new_helper",
    selectedItems: input.selectedItems,
    sourceAgentActorId: input.sourceAgentActorId,
    tenantId: input.tenantId,
  });

  const instructions = composeHelperInstructions({
    confirmedExperiences: preview.confirmed_items.map(
      (item) => `${item.title}: ${item.content}`,
    ),
    description: input.description,
    expectation: input.expectation,
    purpose: input.purpose,
  });

  const response = await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/agents/{agentId}/handoffs", {
      params: {
        header: idempotencyHeader(createTeamHubIdempotencyKey()),
        path: {
          agentId: input.sourceAgentActorId,
          tenantId: input.tenantId,
        },
      },
      body: {
        confirmed_items: preview.confirmed_items,
        confirmed_payload_sha256: preview.payload_sha256,
        mode: "to_new_helper",
        new_helper: {
          ...(input.description.trim()
            ? { description: input.description.trim() }
            : {}),
          helper_purpose: toWireHelperPurpose(input.purpose),
          ...(input.expectation.trim()
            ? { helper_rule: input.expectation.trim() }
            : {}),
          instructions,
          name: input.name.trim(),
          open_direct_room: true,
          ...(input.placement
            ? {
                runtime: {
                  model: input.placement.model.trim(),
                  ...(input.placement.reasoningEffort
                    ? { reasoning_effort: input.placement.reasoningEffort }
                    : {}),
                  placement: {
                    computer_id: input.placement.computerId,
                    runtime_type: input.placement.runtimeType,
                    type: "local" as const,
                    workspace_grant_id: input.placement.workspaceGrantId,
                  },
                },
              }
            : {}),
        },
      },
    }),
  );

  const actorId = response.target_agent.actor.id;
  let roomId = response.direct_room_id;
  if (!roomId) {
    const directRoom = await teamHubData(
      client.api.POST("/v0/tenants/{tenantId}/direct-rooms", {
        params: { path: { tenantId: input.tenantId } },
        body: { peer_actor_id: actorId },
      }),
    );
    roomId = directRoom.id;
  }

  await invalidateHelperQueries(queryClient, input.tenantId, roomId, actorId);
  return { actorId, response, roomId };
}

/** Plans guided Helper intake on the server (similar active Helpers + extracts). */
export async function planHelperIntake(
  client: TeamHubClient,
  input: {
    readonly tenantId: string;
    readonly intentText: string;
    readonly preferredPurpose?: HelperPurpose;
    readonly sourceRoomId?: string;
    readonly sourceMessageIds?: readonly string[];
  },
): Promise<TeamHubHelperIntakePlanResponse> {
  return await teamHubData(
    client.api.POST("/v0/tenants/{tenantId}/helpers/intake-plan", {
      params: { path: { tenantId: input.tenantId } },
      body: {
        intent: input.intentText.trim(),
        ...(input.preferredPurpose
          ? { preferred_purpose: toWireHelperPurpose(input.preferredPurpose) }
          : {}),
        ...(input.sourceRoomId ? { source_room_id: input.sourceRoomId } : {}),
        ...(input.sourceMessageIds?.length
          ? { source_message_ids: [...input.sourceMessageIds] }
          : {}),
      },
    }),
  );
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

  await invalidateHelperQueries(
    queryClient,
    input.tenantId,
    input.roomId,
    input.assigneeActorId,
  );
  return created;
}

export type { TeamHubAgentArchivePreview, TeamHubHelperOverview };
