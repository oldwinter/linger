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
        agent.created_by.id !== currentActorId ||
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
    const target = targets.get(message.author.id);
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
  const placement = agent.runtime.placement;
  if (
    placement?.type !== "local" ||
    placement.runtime_type !== "pi" ||
    !placement.computer_id
  ) {
    return undefined;
  }

  const configuredModel = agent.runtime.model;
  const directSource = managedPiModelSource(configuredModel);
  if (directSource === "byok") return undefined;

  const runtimeModels = computers
    ?.find((item) => item.computer_id === placement.computer_id)
    ?.runtimes.find((item) => item.type === "pi")?.models;
  const matched = configuredModel
    ? findRuntimeModelMatch(runtimeModels, "pi", configuredModel)
    : undefined;
  const effectiveModelId = matched?.id ?? configuredModel;
  const effectiveSource = managedPiModelSource(effectiveModelId);

  if (effectiveSource !== "local") {
    return undefined;
  }

  return {
    computerId: placement.computer_id,
    agentId: agent.agent_management_id,
    agentActorId: agent.actor.id,
    agentName: agent.actor.display_name,
    modelId: effectiveModelId,
    modelLabel: matched?.label,
  };
}
