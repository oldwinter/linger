import { useQuery } from "@tanstack/react-query";
import { localComputersQueryOptions } from "@/features/local-computer/local-computer-queries";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

interface AgentActorRef {
  readonly kind: string;
}

interface RoomMemberRef {
  readonly actor: AgentActorRef;
}

export function useRoomLocalComputersQuery(
  client: TeamHubClient,
  tenantId: string,
  targetComputerId: string | undefined,
  directPeerKind: string | undefined,
  members: readonly RoomMemberRef[],
  mentionOptions: readonly AgentActorRef[],
) {
  const enabled =
    Boolean(targetComputerId) ||
    directPeerKind === "agent" ||
    members.some((member) => member.actor.kind === "agent") ||
    mentionOptions.some((actor) => actor.kind === "agent");
  return useQuery({
    ...localComputersQueryOptions(client, tenantId),
    ...(targetComputerId ? { refetchInterval: 3000 } : {}),
    enabled,
    retry: false,
  });
}
