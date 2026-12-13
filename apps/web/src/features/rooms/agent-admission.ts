import { resolveHelperProfileFromAgent } from "@/features/helpers/helper-surface-lite";
import type {
  TeamHubActor,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";

/**
 * The Agents TeamHub lets this Human add to a Room: active Workspace Agents
 * and the Human's own active helpers. Archived helpers are excluded from new
 * dispatches and room invitations.
 */
export function eligibleRoomAgents({
  agents,
  roomMemberIds,
  sponsorActorId,
}: {
  agents: TeamHubTenantAgent[];
  roomMemberIds: ReadonlySet<string>;
  sponsorActorId?: string;
}): TeamHubActor[] {
  return agents
    .filter(
      (agent) =>
        !resolveHelperProfileFromAgent({ agent }).archived &&
        (agent.visibility_scope === "workspace" ||
          agent.created_by.id === sponsorActorId) &&
        !roomMemberIds.has(agent.actor.id),
    )
    .map((agent) => agent.actor);
}
