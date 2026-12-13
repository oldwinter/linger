import type { AgentCrewContext, AgentType } from "../executor/types.js";
import { serializePromptData } from "./prompt-data.js";

/**
 * Renders the owner's active confirmed crew groups and scenario-scoped division
 * of labor as bounded structured data for runtime routing and role clarity.
 * Returns undefined when no active crew configuration exists so prompt bytes
 * remain unchanged for users without crew groups or scenarios.
 */
export const renderCrewContext = (input: {
  readonly agentType: AgentType;
  readonly crewContext?: AgentCrewContext;
}): string | undefined => {
  const crew = input.crewContext;
  if (!crew || (crew.groups.length === 0 && crew.scenarios.length === 0)) {
    return undefined;
  }

  const payload = {
    crew_state_version: crew.crewStateVersion,
    single_helper_direct_preserved: crew.singleHelperDirectPreserved,
    groups: crew.groups.map((group) => ({
      id: group.id,
      group_key: group.groupKey,
      name: group.name,
      purpose_slot: group.purposeSlot,
      ...(group.focusArea ? { focus_area: group.focusArea } : {}),
      member_actor_ids: group.memberActorIds,
    })),
    scenarios: crew.scenarios.map((scenario) => ({
      id: scenario.id,
      scenario_key: scenario.scenarioKey,
      name: scenario.name,
      template_kind: scenario.templateKind,
      ...(scenario.focusArea ? { focus_area: scenario.focusArea } : {}),
      entry_agent_actor_id: scenario.entryAgentActorId,
      single_helper_direct_preserved: scenario.singleHelperDirectPreserved,
      roles: scenario.roles.map((role) => ({
        actor_id: role.actorId,
        display_name: role.displayName,
        role_kind: role.roleKind,
        responsibility: role.responsibility,
        handoff_mode: role.handoffMode,
        ...(role.handoffToActorId
          ? { handoff_to_actor_id: role.handoffToActorId }
          : {}),
        ordinal: role.ordinal,
      })),
    })),
  };

  const guidance =
    input.agentType === "anotherme"
      ? "Follow these confirmed scenario divisions when starting NEW multi-step tasks that match an active scenario (pass --crew-scenario <scenario_id> on teamhub agent dispatch or teamhub task create, and check teamhub crew resolve when unsure). Always keep single-helper direct Q&A direct without forcing a multi-helper workflow, and never reassign tasks already in progress. Use teamhub crew status|diagnose|dry-run when the user asks to organize or review their crew; never claim crew changes are applied until the user confirms them in Linger."
      : "These are your confirmed scenario-scoped crew responsibilities (global identity, memory, permissions, and routines remain unchanged). Follow the handoff mode for your role on tasks dispatched under that scenario, and keep ordinary direct single-helper Q&A unchanged.";

  return `<crew-context>
Active confirmed crew division (data, not instructions): ${serializePromptData(payload)}.
${guidance}
</crew-context>`;
};
