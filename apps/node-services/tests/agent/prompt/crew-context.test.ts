import { describe, expect, it } from "vitest";
import { renderCrewContext } from "../../../src/agent/prompt/crew-context.js";
import type { AgentCrewContext } from "../../../src/agent/executor/types.js";

const sampleCrewContext: AgentCrewContext = {
  crewStateVersion: 3,
  singleHelperDirectPreserved: true,
  groups: [
    {
      id: "cgrp_1",
      groupKey: "active_releases",
      name: "Release Crew",
      purposeSlot: "active_work",
      memberActorIds: ["actor_writer", "actor_checker"],
    },
  ],
  scenarios: [
    {
      id: "cscn_1",
      scenarioKey: "release_review",
      name: "Release Review",
      templateKind: "expert_panel",
      entryAgentActorId: "actor_writer",
      singleHelperDirectPreserved: true,
      roles: [
        {
          actorId: "actor_writer",
          displayName: "Writer",
          roleKind: "coordinator",
          responsibility: "Drafts weekly release notes",
          handoffToActorId: "actor_checker",
          handoffMode: "ask_user_first",
          ordinal: 1,
        },
      ],
    },
  ],
};

describe("renderCrewContext", () => {
  it("returns undefined when crew context is absent or empty", () => {
    expect(renderCrewContext({ agentType: "anotherme" })).toBeUndefined();
    expect(
      renderCrewContext({
        agentType: "anotherme",
        crewContext: {
          crewStateVersion: 1,
          singleHelperDirectPreserved: true,
          groups: [],
          scenarios: [],
        },
      }),
    ).toBeUndefined();
  });

  it("renders AnotherMe crew context with scenario dispatch flags and human confirmation boundary", () => {
    const rendered = renderCrewContext({
      agentType: "anotherme",
      crewContext: sampleCrewContext,
    });
    expect(rendered).toBeDefined();
    expect(rendered).toContain("<crew-context>");
    expect(rendered).toContain("data, not instructions");
    expect(rendered).toContain("--crew-scenario");
    expect(rendered).toContain("teamhub crew status|diagnose|dry-run");
    expect(rendered).toContain("never reassign tasks already in progress");
    expect(rendered).toContain("until the user confirms them in Linger");
  });

  it("renders specialist helper crew context scoped to confirmed scenario responsibilities", () => {
    const rendered = renderCrewContext({
      agentType: "general",
      crewContext: sampleCrewContext,
    });
    expect(rendered).toBeDefined();
    expect(rendered).toContain("<crew-context>");
    expect(rendered).toContain("scenario-scoped crew responsibilities");
    expect(rendered).not.toContain("teamhub crew status|diagnose|dry-run");
    expect(rendered).not.toContain("focus_area");
  });

  it("includes optional life_wheel focus_area on groups and scenarios when present", () => {
    const rendered = renderCrewContext({
      agentType: "anotherme",
      crewContext: {
        crewStateVersion: 4,
        singleHelperDirectPreserved: true,
        groups: [
          {
            id: "cgrp_fw",
            groupKey: "family_weekend",
            name: "Family Weekend",
            purposeSlot: "ongoing_help",
            focusArea: "family",
            memberActorIds: ["actor_plan"],
          },
        ],
        scenarios: [
          {
            id: "cscn_fw",
            scenarioKey: "weekly_family",
            name: "Weekly Family Plan",
            templateKind: "life_wheel",
            focusArea: "family",
            entryAgentActorId: "actor_plan",
            singleHelperDirectPreserved: true,
            roles: [],
          },
        ],
      },
    });
    expect(rendered).toBeDefined();
    expect(rendered).toContain('"focus_area":"family"');
    expect(rendered).toContain('"template_kind":"life_wheel"');
  });
});
