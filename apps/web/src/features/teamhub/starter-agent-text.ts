import type { Translate } from "@/i18n/language";

import { starterAgentMessages as m } from "./starter-agent.messages";
import type { TeamHubActorRef, TeamHubTenantAgent } from "./teamhub-types";

/** Word the built-in labels at the point of display. Actors in the directory
 * still carry the names used by the composer and TeamHub. */
export function agentDisplayName(
  name: string | null | undefined,
  t: Translate,
): string {
  const safeName = typeof name === "string" ? name : "";
  if (safeName === m.newAgentName.source) return t(m.newAgentName);
  if (safeName === m.researchName.source) return t(m.researchName);
  if (safeName === m.reviewName.source) return t(m.reviewName);
  return safeName;
}

export function actorDisplayName(
  actor: Pick<TeamHubActorRef, "kind" | "display_name"> | null | undefined,
  t: Translate,
): string {
  const rawName =
    typeof actor?.display_name === "string" ? actor.display_name : "";
  return actor?.kind === "agent" ? agentDisplayName(rawName, t) : rawName;
}

export function agentDisplayDescription(
  { description = "", agent_type, created_by }: TeamHubTenantAgent,
  t: Translate,
): string {
  const safeDescription = typeof description === "string" ? description : "";
  if (safeDescription === m.researchDescription.source)
    return t(m.researchDescription);
  if (safeDescription === m.reviewDescription.source)
    return t(m.reviewDescription);
  const creatorName =
    typeof created_by?.display_name === "string" ? created_by.display_name : "";
  if (
    agent_type === "anotherme" &&
    creatorName &&
    safeDescription === `Private delegate for ${creatorName}`
  ) {
    return t(m.anotherMeDescription, { name: creatorName });
  }
  return safeDescription;
}
