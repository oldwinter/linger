import {
  findRuntimeModelMatch,
  managedPiModelSource,
} from "@linger/service-kit/local-pi-model";

import { isServerSeededAgentOpeningGreeting } from "@/features/rooms/cards/agent-opening";
import type {
  TeamHubLocalComputerPage,
  TeamHubMessage,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { isPlainRecord, safeString } from "@/lib/payload-records";

export interface LocalModelMetricsTarget {
  readonly computerId: string;
  readonly agentId: string;
  readonly agentActorId: string;
  readonly agentName: string;
  readonly modelId?: string;
  readonly modelLabel?: string;
}

export interface LocalModelMetricsMessageContext {
  readonly directPeerId?: string;
  readonly hasEarlierMessages?: boolean;
  readonly isEarliestInRoom?: boolean;
  readonly nextMessage?: TeamHubMessage;
  readonly roomCreatedAt?: string;
}

interface LocalModelMetricsDirectory {
  agents: readonly TeamHubTenantAgent[] | undefined;
  computers?: readonly TeamHubLocalComputerPage["items"][number][];
  currentActorId: string | undefined;
}

export function resolveLocalModelMetricsTarget(
  input: LocalModelMetricsDirectory &
    LocalModelMetricsMessageContext & { message: TeamHubMessage },
) {
  if (!input.agents?.length) return undefined;
  return createLocalModelMetricsResolver(input)(input.message, input);
}

/** Resolve each owned local Pi model once per directory and computer inventory. */
export function createLocalModelMetricsResolver({
  agents,
  computers,
  currentActorId,
}: LocalModelMetricsDirectory) {
  const targets = new Map<string, LocalModelMetricsTarget>();
  if (currentActorId) {
    for (const agent of agents ?? []) {
      if (
        !agent ||
        agent.created_by?.id !== currentActorId ||
        !agent.actor?.id ||
        agent.actor.id === currentActorId
      )
        continue;
      const target = localModelTarget(agent, computers);
      if (target) targets.set(agent.actor.id, target);
    }
  }

  return (
    message: TeamHubMessage,
    context: LocalModelMetricsMessageContext = {},
  ) => {
    const target = message?.author?.id
      ? targets.get(message.author.id)
      : undefined;
    if (
      !target ||
      message.author.kind !== "agent" ||
      message.message_kind !== "conversation" ||
      message.continues === true ||
      message.card !== undefined ||
      message.card_title ||
      message.card_context_message_id ||
      isServerSeededAgentOpeningGreeting(message, {
        directPeerId: context.directPeerId,
        hasEarlierMessages: context.hasEarlierMessages,
        isEarliestInRoom: context.isEarliestInRoom,
        next: context.nextMessage,
        roomCreatedAt: context.roomCreatedAt,
      })
    )
      return undefined;
    return target;
  };
}

function localModelTarget(
  agent: TeamHubTenantAgent,
  computers: readonly TeamHubLocalComputerPage["items"][number][] | undefined,
): LocalModelMetricsTarget | undefined {
  const runtime = isPlainRecord(agent.runtime) ? agent.runtime : undefined;
  const placement = isPlainRecord(runtime?.placement)
    ? runtime.placement
    : undefined;
  const computerId =
    placement?.type === "local" && placement.runtime_type === "pi"
      ? safeString(placement.computer_id)
      : "";
  if (!computerId) {
    return undefined;
  }

  const configuredModel =
    typeof runtime?.model === "string" ? runtime.model : undefined;
  const directSource = managedPiModelSource(configuredModel);
  if (directSource === "byok") return undefined;

  const runtimeModels = computers
    ?.find((item) => item?.computer_id === computerId)
    ?.runtimes?.find((item) => item?.type === "pi")?.models;
  const matched = configuredModel
    ? findRuntimeModelMatch(runtimeModels, "pi", configuredModel)
    : undefined;
  const effectiveModelId = matched?.id ?? configuredModel;
  const effectiveSource = managedPiModelSource(effectiveModelId);

  if (effectiveSource !== "local") {
    return undefined;
  }

  const agentId = safeString(agent.agent_management_id);
  const agentActorId = safeString(agent.actor?.id);
  if (!agentId || !agentActorId) {
    return undefined;
  }

  return {
    computerId,
    agentId,
    agentActorId,
    agentName: safeString(agent.actor?.display_name),
    modelId: effectiveModelId,
    modelLabel: matched?.label,
  };
}
