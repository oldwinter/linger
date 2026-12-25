import type { QueryClient } from "@tanstack/react-query";
import type { TeamHubRoomMember } from "@/features/teamhub/teamhub-types";

export type Audience = { actor_id: string; joined_at: string }[];

export function roster(members: readonly TeamHubRoomMember[]): Audience {
  return members
    .map((member) => ({
      actor_id: member.actor.id,
      joined_at: member.joined_at,
    }))
    .sort((a, b) => a.actor_id.localeCompare(b.actor_id));
}

interface Join {
  client: QueryClient;
  tenantId: string;
  roomId: string;
  actorId?: string;
  removed?: boolean;
  member: TeamHubRoomMember;
}

const listeners = new Set<(event: Join) => void>();
export function onMembershipChange(listener: (event: Join) => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function notifyMembershipChange(event: Join) {
  for (const listener of listeners) listener(event);
}
