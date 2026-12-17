import type { TeamHubActorRef } from "@/features/teamhub/teamhub-types";

/**
 * The sidebar mosaic leads with whoever spoke last. Membership order stays
 * underneath, and a Room with no faces yet keeps its empty mark.
 */
export function spokenRoomFace(
  members: readonly TeamHubActorRef[],
  author: TeamHubActorRef | undefined,
): TeamHubActorRef[] {
  if (!Array.isArray(members)) {
    return [];
  }
  const safeMembers = members.filter(
    (member): member is TeamHubActorRef =>
      Boolean(member && typeof member === "object") && !Array.isArray(member),
  );
  if (
    !author ||
    typeof author !== "object" ||
    safeMembers.length === 0 ||
    safeMembers[0]?.id === author.id
  ) {
    return [...safeMembers];
  }
  return [author, ...safeMembers.filter((member) => member.id !== author.id)];
}
