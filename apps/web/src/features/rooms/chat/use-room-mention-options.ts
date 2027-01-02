import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type {
  TeamHubActorRef,
  TeamHubRoomMemberPage,
} from "@/features/teamhub/teamhub-types";
import { safeString } from "@/lib/payload-records";

import { roomCatalogRetry } from "./room-catalog-retry";

import {
  tenantAgentAvailabilityQueryOptions,
  tenantAgentsQueryOptions,
} from "../room-queries";

export function useRoomMentionOptions({
  client,
  currentActorId,
  includeAdmittableAgents = false,
  members,
  tenantId,
  thisComputerId,
}: {
  client: TeamHubClient;
  currentActorId?: string;
  /**
   * When true (collaboration Rooms), also offer ready eligible tenant Agents
   * that are not yet Room members so TeamHub can atomically admit them on
   * first `@` mention across local and remote Computers.
   */
  includeAdmittableAgents?: boolean;
  members: TeamHubRoomMemberPage;
  tenantId: string;
  thisComputerId?: string;
}) {
  const agentDirectory = useQuery({
    ...tenantAgentsQueryOptions(client, tenantId),
    ...roomCatalogRetry,
  });
  const agentAvailability = useQuery({
    ...tenantAgentAvailabilityQueryOptions(client, tenantId),
    ...roomCatalogRetry,
  });
  const { admittableAgentIds, memberMentionOptions, mentionOptions } =
    useMemo(() => {
      const safeActor = (actor: TeamHubActorRef): TeamHubActorRef =>
        typeof actor.display_name === "string"
          ? actor
          : { ...actor, display_name: safeString(actor.display_name) };
      const agents = new Map(
        (agentDirectory.data?.items ?? [])
          .filter((agent) => Boolean(agent?.actor?.id))
          .map((agent) => [agent.actor.id, agent]),
      );
      const availabilityByActorId = new Map(
        (agentAvailability.data?.items ?? [])
          .filter((snapshot) => Boolean(snapshot?.actor_id))
          .map((snapshot) => [snapshot.actor_id, snapshot]),
      );
      const memberIds = new Set<string>();
      const blockedAgentIds = new Set<string>();
      for (const member of members.items) {
        if (!member?.actor?.id) continue;
        memberIds.add(member.actor.id);
        if (member.actor.kind !== "agent") continue;
        const agent = agents.get(member.actor.id);
        if (
          !agent ||
          (agent.runtime?.placement?.type === "local" &&
            availabilityByActorId.get(agent.actor.id)?.local_runtime_status
              ?.status !== "ready")
        ) {
          blockedAgentIds.add(member.actor.id);
        }
      }

      const memberActors: TeamHubActorRef[] = [];
      for (const member of members.items) {
        if (!member?.actor?.id || member.actor.id === currentActorId) continue;
        if (!blockedAgentIds.has(member.actor.id)) {
          memberActors.push(safeActor(member.actor));
        }
      }

      if (!includeAdmittableAgents) {
        return {
          admittableAgentIds: new Set<string>(),
          memberMentionOptions: memberActors,
          mentionOptions: memberActors,
        };
      }

      const admittableCandidates: Array<{
        actor: TeamHubActorRef;
        computerName: string;
        isThisComputer: boolean;
      }> = [];
      for (const agent of agents.values()) {
        const actor = agent.actor;
        if (
          !actor?.id ||
          actor.id === currentActorId ||
          memberIds.has(actor.id)
        ) {
          continue;
        }
        const eligible =
          agent.visibility_scope === "workspace" ||
          (Boolean(currentActorId) && agent.created_by?.id === currentActorId);
        if (!eligible) continue;

        const placement = agent.runtime?.placement;
        const runtimeStatus = availabilityByActorId.get(
          actor.id,
        )?.local_runtime_status;
        if (placement?.type === "local" && runtimeStatus?.status !== "ready") {
          continue;
        }
        const computerId =
          safeString(placement?.computer_id) ||
          safeString(runtimeStatus?.computer_id);
        admittableCandidates.push({
          actor: safeActor(actor),
          computerName:
            safeString(runtimeStatus?.display_name).trim() || computerId || "",
          isThisComputer: Boolean(
            thisComputerId && computerId && computerId === thisComputerId,
          ),
        });
      }

      admittableCandidates.sort((left, right) => {
        if (left.isThisComputer !== right.isThisComputer) {
          return left.isThisComputer ? -1 : 1;
        }
        return (
          left.computerName.localeCompare(right.computerName) ||
          safeString(left.actor.display_name).localeCompare(
            safeString(right.actor.display_name),
          ) ||
          safeString(left.actor.id).localeCompare(safeString(right.actor.id))
        );
      });

      const admittableIds = new Set(
        admittableCandidates.map((entry) => entry.actor.id),
      );
      const admittableActors = admittableCandidates.map((entry) => entry.actor);

      return {
        admittableAgentIds: admittableIds,
        memberMentionOptions: memberActors,
        mentionOptions:
          admittableActors.length > 0
            ? [...memberActors, ...admittableActors]
            : memberActors,
      };
    }, [
      agentAvailability.data?.items,
      agentDirectory.data?.items,
      currentActorId,
      includeAdmittableAgents,
      members.items,
      thisComputerId,
    ]);

  return {
    admittableAgentIds,
    agentAvailability,
    agentDirectory,
    memberMentionOptions,
    mentionOptions,
  };
}
