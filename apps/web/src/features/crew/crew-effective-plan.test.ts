import { describe, expect, it } from "vitest";

import {
  buildHelperRosterIndex,
  DEFAULT_DIRECT_REPORT_CONTENT_SCOPE,
  evaluateEffectiveCrewPlan,
  findScenariosWithArchivedHelpers,
  formatHelperOptionLabel,
  resolveRouteStepDirectReport,
} from "./crew-effective-plan";
import {
  buildOperationOverridesPayload,
  type CrewGroup,
  type CrewHelperSummary,
  type CrewProposedOperation,
  type CrewRouteStep,
  type CrewScenario,
} from "./crew-model";

function makeHelper(
  overrides: Partial<CrewHelperSummary> & {
    readonly actor_id: string;
    readonly display_name: string;
  },
): CrewHelperSummary {
  return {
    description: "",
    eligible_for_crew: true,
    group_ids: [],
    scenario_ids: [],
    status: "active",
    ...overrides,
  };
}

describe("crew-effective-plan", () => {
  it("normalizes NFC and whitespace to block visually identical duplicates while keeping distinguishable descriptions selectable without leaking raw IDs", () => {
    const cases: readonly {
      readonly name: string;
      readonly n1: string;
      readonly n2: string;
      readonly d1: string;
      readonly d2: string;
      readonly expectBlocked: boolean;
    }[] = [
      {
        d1: "\u5bb6\u5ead\u65e5\u5386",
        d2: "\u5bb6\u5ead\u65e5\u5386",
        expectBlocked: true,
        n1: "Caf\u00e9",
        n2: "Cafe\u0301",
        name: "NFC vs NFD",
      },
      {
        d1: "\u8dd1\u6b65",
        d2: "\u8dd1\u6b65",
        expectBlocked: true,
        n1: "\u5065\u5eb7  \u5c0f\u5e2e\u624b",
        n2: "\u5065\u5eb7 \u5c0f\u5e2e\u624b",
        name: "collapsed spaces in display name",
      },
      {
        d1: "\u751f\u6d3b \u65e5\u5386",
        d2: "\u751f\u6d3b\n\u65e5\u5386",
        expectBlocked: true,
        n1: "\u5bb6\u5ead\u52a9\u624b",
        n2: "\u5bb6\u5ead\u52a9\u624b",
        name: "newline vs space in description",
      },
      {
        d1: "\u751f\u6d3b\u65e5\u5386",
        d2: "\u751f\u6d3b\u65e5\u5386",
        expectBlocked: true,
        n1: "\u5bb6\u5ead\u52a9\u624b",
        n2: "\u5bb6\u5ead\u52a9\u624b",
        name: "identical name and description",
      },
      {
        d1: "\u53a8\u623f",
        d2: "\u5ba2\u5385",
        expectBlocked: false,
        n1: "\u5bb6\u5ead\u52a9\u624b",
        n2: "\u5bb6\u5ead\u52a9\u624b",
        name: "distinct descriptions",
      },
    ];

    for (const c of cases) {
      const helpers = [
        makeHelper({
          actor_id: "actor_dup_a",
          description: c.d1,
          display_name: c.n1,
        }),
        makeHelper({
          actor_id: "actor_dup_b",
          description: c.d2,
          display_name: c.n2,
        }),
      ];
      const roster = buildHelperRosterIndex(helpers, true);
      const labels = helpers.map((h) => formatHelperOptionLabel(h, roster));
      expect(labels[0]).not.toContain("actor_dup");
      expect(labels[1]).not.toContain("actor_dup");

      const plan = evaluateEffectiveCrewPlan({
        activeFocusAreas: ["family"],
        existingGroups: [],
        existingScenarios: [],
        helpers,
        helpersLoaded: true,
        operations: [
          {
            after_summary: "Create family group",
            before_summary: "None",
            evidence_ids: ["ev-1"],
            impact_scope: "Family group",
            kind: "upsert_group",
            operation_id: "op-g",
            payload: {
              focus_area: "family",
              group_key: "family_group",
              group_name: "\u5bb6\u5ead\u7ec4",
              member_actor_ids: ["actor_dup_a"],
              purpose_slot: "scenario_entry",
              template_kind: "life_wheel",
            },
            selectable: true,
            target_kind: "group",
            target_label: "\u5bb6\u5ead\u7ec4",
            template_lens: "life_wheel",
          },
        ],
        overridesByOperationId: {},
        selectedIds: new Set(["op-g"]),
      });

      expect(plan.hasBlockingSelectedIssues, c.name).toBe(c.expectBlocked);
      if (c.expectBlocked) {
        expect(plan.selectedBlockingIssues[0]?.code, c.name).toBe(
          "ambiguous_helper_name",
        );
        expect(roster.ambiguousHelperIds.has("actor_dup_a"), c.name).toBe(true);
        expect(roster.ambiguousHelperIds.has("actor_dup_b"), c.name).toBe(true);
      } else {
        expect(labels, c.name).toEqual([
          "\u5bb6\u5ead\u52a9\u624b \u00b7 \u53a8\u623f",
          "\u5bb6\u5ead\u52a9\u624b \u00b7 \u5ba2\u5385",
        ]);
        expect(roster.ambiguousHelperIds.size, c.name).toBe(0);
      }
    }
  });

  it("blocks assign_group_member and set_scenario_role when parent creations are unchecked and do not already exist, while allowing edits on existing parents", () => {
    const helpers = [
      makeHelper({ actor_id: "actor-mina", display_name: "Mina" }),
      makeHelper({ actor_id: "actor-kai", display_name: "Kai" }),
    ];
    const ops: CrewProposedOperation[] = [
      {
        after_summary: "Create group Studio",
        before_summary: "No group",
        evidence_ids: ["ev-1"],
        impact_scope: "New group",
        kind: "upsert_group",
        operation_id: "op-g",
        payload: {
          group_key: "studio_group",
          group_name: "Studio",
          purpose_slot: "scenario_entry",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_kind: "group",
        target_label: "Studio",
        template_lens: "expert_panel",
      },
      {
        after_summary: "Add Kai to Studio",
        before_summary: "Not grouped",
        evidence_ids: ["ev-1"],
        impact_scope: "Studio group",
        kind: "assign_group_member",
        operation_id: "op-gm",
        payload: {
          group_key: "studio_group",
          group_name: "Studio",
        },
        selectable: true,
        target_actor_id: "actor-kai",
        target_kind: "helper",
        target_label: "Kai",
        template_lens: "expert_panel",
      },
      {
        after_summary: "Create scenario Weekly Issue",
        before_summary: "Manual",
        evidence_ids: ["ev-1"],
        impact_scope: "Weekly Issue",
        kind: "upsert_scenario",
        operation_id: "op-sc",
        payload: {
          entry_agent_actor_id: "actor-mina",
          group_key: "studio_group",
          scenario_key: "weekly_issue",
          scenario_name: "Weekly Issue",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_kind: "scenario",
        target_label: "Weekly Issue",
        template_lens: "expert_panel",
      },
      {
        after_summary: "Assign Kai as researcher",
        before_summary: "Manual",
        evidence_ids: ["ev-1"],
        impact_scope: "Weekly Issue",
        kind: "set_scenario_role",
        operation_id: "op-role",
        payload: {
          handoff_mode: "ask_user_first",
          responsibility: "Gather references",
          role_kind: "specialist",
          scenario_key: "weekly_issue",
          scenario_name: "Weekly Issue",
        },
        selectable: true,
        target_actor_id: "actor-kai",
        target_kind: "helper",
        target_label: "Kai",
        template_lens: "expert_panel",
      },
    ];

    const blockedPlan = evaluateEffectiveCrewPlan({
      existingGroups: [],
      existingScenarios: [],
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: {},
      selectedIds: new Set(["op-gm", "op-role"]),
    });
    expect(blockedPlan.hasBlockingSelectedIssues).toBe(true);
    expect(
      blockedPlan.selectedBlockingIssues.map((issue) => issue.code),
    ).toEqual(["missing_parent_group", "missing_parent_scenario"]);
    expect(blockedPlan.itemsById.get("op-g")?.checked).toBe(false);
    expect(blockedPlan.itemsById.get("op-sc")?.checked).toBe(false);

    const unlinkedGroupPlan = evaluateEffectiveCrewPlan({
      existingGroups: [],
      existingScenarios: [],
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: {},
      selectedIds: new Set(["op-sc", "op-role"]),
    });
    expect(unlinkedGroupPlan.hasBlockingSelectedIssues).toBe(false);
    expect(
      unlinkedGroupPlan.itemsById.get("op-sc")?.unlinkedParentGroupName,
    ).toBe("Studio");

    const existingGroups: CrewGroup[] = [
      {
        group_key: "studio_group",
        id: "grp-1",
        member_actor_ids: ["actor-mina"],
        name: "Studio",
        purpose_slot: "scenario_entry",
        revision: 1,
        template_kind: "expert_panel",
        updated_at: "2026-12-13T08:00:00Z",
      },
    ];
    const existingScenarios: CrewScenario[] = [
      {
        entry_agent_actor_id: "actor-mina",
        group_id: "grp-1",
        id: "sc-1",
        name: "Weekly Issue",
        revision: 1,
        roles: [],
        scenario_key: "weekly_issue",
        single_helper_direct_preserved: true,
        template_kind: "expert_panel",
        updated_at: "2026-12-13T08:00:00Z",
      },
    ];
    const existingParentPlan = evaluateEffectiveCrewPlan({
      existingGroups,
      existingScenarios,
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: {},
      selectedIds: new Set(["op-gm", "op-role"]),
    });
    expect(existingParentPlan.hasBlockingSelectedIssues).toBe(false);
  });

  it("matches backend B5 direct_report scope and recipient rules across overrides, ask_user_first toggles, disclosure-only missing payloads, and route steps", () => {
    const helpers = [
      makeHelper({ actor_id: "actor-kai", display_name: "Kai" }),
      makeHelper({ actor_id: "actor-mina", display_name: "Mina" }),
      makeHelper({ actor_id: "actor-sora", display_name: "Sora" }),
    ];
    const existingScenarios: CrewScenario[] = [
      {
        entry_agent_actor_id: "actor-mina",
        id: "sc-1",
        name: "\u5468\u672b\u6d3b\u52a8",
        revision: 1,
        roles: [
          {
            actor_id: "actor-sora",
            display_name: "Sora",
            handoff_mode: "ask_user_first",
            ordinal: 1,
            responsibility: "Review outing checklist",
            role_kind: "reviewer",
          },
        ],
        scenario_key: "outing",
        single_helper_direct_preserved: true,
        template_kind: "expert_panel",
        updated_at: "2026-12-13T08:00:00Z",
      },
    ];
    const responsibility = "\u6574\u7406\u6bcf\u5468\u51fa\u884c\u8d44\u6599";
    const baseOp: CrewProposedOperation = {
      after_summary: "A".repeat(240),
      before_summary: "Manual",
      evidence_ids: ["ev-1"],
      impact_scope: "\u5bb6\u5ead\u52a9\u7406",
      kind: "set_scenario_role",
      operation_id: "op-dr",
      payload: {
        handoff_mode: "ask_user_first",
        responsibility,
        role_kind: "specialist",
        scenario_key: "outing",
        scenario_name: "\u5468\u672b\u6d3b\u52a8",
      },
      selectable: true,
      target_actor_id: "actor-kai",
      target_kind: "helper",
      target_label: "Kai",
      template_lens: "expert_panel",
    };
    const serverDisclosure = {
      content_scope: DEFAULT_DIRECT_REPORT_CONTENT_SCOPE,
      recipient_actor_id: "actor-mina",
      recipient_display_name: "Mina",
      sender_actor_id: "actor-kai",
      sender_display_name: "Kai",
    };

    // 1. ask_user_first -> direct_report + explicit recipient Sora uses canonical scope (NOT responsibility).
    const askToDirect = evaluateEffectiveCrewPlan({
      existingScenarios,
      helpers,
      helpersLoaded: true,
      operations: [baseOp],
      overridesByOperationId: {
        "op-dr": {
          handoffMode: "direct_report",
          handoffToActorId: "actor-sora",
        },
      },
      selectedIds: new Set(["op-dr"]),
    });
    expect(askToDirect.hasBlockingSelectedIssues).toBe(false);
    expect(askToDirect.items[0]?.directReport).toMatchObject({
      deliveryScope: DEFAULT_DIRECT_REPORT_CONTENT_SCOPE,
      recipient: expect.objectContaining({
        actorId: "actor-sora",
        label: "Sora",
      }),
      responsibility,
      sender: expect.objectContaining({ actorId: "actor-kai", label: "Kai" }),
    });

    // 2. Overriding direct_report recipient overrides stale op.direct_report_disclosure.
    const changedRecipient = evaluateEffectiveCrewPlan({
      existingScenarios,
      helpers,
      helpersLoaded: true,
      operations: [
        {
          ...baseOp,
          direct_report_disclosure: serverDisclosure,
          payload: {
            ...baseOp.payload,
            handoff_mode: "direct_report",
            handoff_to_actor_id: "actor-mina",
          },
        },
      ],
      overridesByOperationId: {
        "op-dr": { handoffToActorId: "actor-sora" },
      },
      selectedIds: new Set(["op-dr"]),
    });
    expect(changedRecipient.hasBlockingSelectedIssues).toBe(false);
    expect(changedRecipient.items[0]?.directReport?.recipient?.actorId).toBe(
      "actor-sora",
    );

    // 3. Switching back to ask_user_first clears directReport even if op.direct_report_disclosure existed.
    const backToAsk = evaluateEffectiveCrewPlan({
      existingScenarios,
      helpers,
      helpersLoaded: true,
      operations: [
        {
          ...baseOp,
          direct_report_disclosure: serverDisclosure,
          payload: {
            ...baseOp.payload,
            handoff_mode: "direct_report",
            handoff_to_actor_id: "actor-mina",
          },
        },
      ],
      overridesByOperationId: {
        "op-dr": { handoffMode: "ask_user_first" },
      },
      selectedIds: new Set(["op-dr"]),
    });
    expect(backToAsk.hasBlockingSelectedIssues).toBe(false);
    expect(backToAsk.items[0]?.directReport).toBeUndefined();

    // 4. Stale disclosure present while payload.handoff_to_actor_id is missing MUST still block.
    const disclosureOnlyMissingPayload = evaluateEffectiveCrewPlan({
      existingScenarios,
      helpers,
      helpersLoaded: true,
      operations: [
        {
          ...baseOp,
          direct_report_disclosure: serverDisclosure,
          payload: {
            ...baseOp.payload,
            handoff_mode: "direct_report",
            handoff_to_actor_id: undefined,
          },
        },
      ],
      overridesByOperationId: {},
      selectedIds: new Set(["op-dr"]),
    });
    expect(disclosureOnlyMissingPayload.hasBlockingSelectedIssues).toBe(true);
    expect(
      disclosureOnlyMissingPayload.selectedBlockingIssues.map((i) => i.code),
    ).toEqual(["missing_direct_report_recipient"]);

    // 5. Self handoff blocks.
    const selfHandoff = evaluateEffectiveCrewPlan({
      existingScenarios,
      helpers,
      helpersLoaded: true,
      operations: [
        {
          ...baseOp,
          direct_report_disclosure: serverDisclosure,
          payload: {
            ...baseOp.payload,
            handoff_mode: "direct_report",
            handoff_to_actor_id: "actor-mina",
          },
        },
      ],
      overridesByOperationId: {
        "op-dr": { handoffToActorId: "actor-kai" },
      },
      selectedIds: new Set(["op-dr"]),
    });
    expect(selfHandoff.selectedBlockingIssues.map((i) => i.code)).toEqual([
      "self_handoff_recipient",
    ]);

    // 6. CrewRouteStep.direct_report_disclosure resolves disambiguated names via roster.
    const dupHelpers = [
      makeHelper({
        actor_id: "actor-h1",
        description: "\u53a8\u623f",
        display_name: "\u5bb6\u5ead\u52a9\u624b",
      }),
      makeHelper({
        actor_id: "actor-h2",
        description: "\u5ba2\u5385",
        display_name: "\u5bb6\u5ead\u52a9\u624b",
      }),
    ];
    const dupRoster = buildHelperRosterIndex(dupHelpers, true);
    const routeStep: CrewRouteStep = {
      actor_id: "actor-h1",
      direct_report_disclosure: {
        content_scope: DEFAULT_DIRECT_REPORT_CONTENT_SCOPE,
        recipient_actor_id: "actor-h2",
        recipient_display_name: "\u5bb6\u5ead\u52a9\u624b",
        sender_actor_id: "actor-h1",
        sender_display_name: "\u5bb6\u5ead\u52a9\u624b",
      },
      display_name: "\u5bb6\u5ead\u52a9\u624b",
      handoff_mode: "direct_report",
      label: "\u5bb6\u5ead\u52a9\u624b -> \u5bb6\u5ead\u52a9\u624b",
      role_kind: "specialist",
    };
    const resolvedStep = resolveRouteStepDirectReport(routeStep, dupRoster);
    expect(resolvedStep).toMatchObject({
      deliveryScope: DEFAULT_DIRECT_REPORT_CONTENT_SCOPE,
      recipient: expect.objectContaining({
        label: "\u5bb6\u5ead\u52a9\u624b \u00b7 \u5ba2\u5385",
      }),
      sender: expect.objectContaining({
        label: "\u5bb6\u5ead\u52a9\u624b \u00b7 \u53a8\u623f",
      }),
    });
  });

  it("strictly blocks B3 out-of-scope or untagged existing groups, scenarios, and mixed operations when focus_areas are active, while allowing unfiltered and matching-area targets", () => {
    const helpers = [
      makeHelper({ actor_id: "actor-mina", display_name: "Mina" }),
    ];

    for (const existingArea of [undefined, "career", "family"] as const) {
      const groupPlan = evaluateEffectiveCrewPlan({
        activeFocusAreas: ["family"],
        existingGroups: [
          {
            focus_area: existingArea,
            group_key: "g1",
            id: "grp-1",
            member_actor_ids: [],
            name: "General Experts",
            purpose_slot: "scenario_entry",
            revision: 1,
            template_kind: "expert_panel",
            updated_at: "2026-12-13T08:00:00Z",
          },
        ],
        existingScenarios: [],
        helpers,
        helpersLoaded: true,
        operations: [
          {
            after_summary: "Add Mina",
            before_summary: "None",
            evidence_ids: ["ev-1"],
            impact_scope: "General Experts",
            kind: "assign_group_member",
            operation_id: "op-g",
            payload: {
              focus_area: "family",
              group_key: "g1",
              group_name: "General Experts",
            },
            selectable: true,
            target_actor_id: "actor-mina",
            target_kind: "helper",
            target_label: "Mina",
            template_lens: "life_wheel",
          },
        ],
        overridesByOperationId: {},
        selectedIds: new Set(["op-g"]),
      });
      expect(groupPlan.hasBlockingSelectedIssues).toBe(
        existingArea !== "family",
      );
      if (existingArea !== "family") {
        expect(groupPlan.selectedBlockingIssues[0]?.code).toBe(
          "focus_area_scope_mismatch",
        );
      }

      // Existing scenario with mixed template_lens under active family filter
      const scenarioMixedPlan = evaluateEffectiveCrewPlan({
        activeFocusAreas: ["family"],
        existingGroups: [],
        existingScenarios: [
          {
            entry_agent_actor_id: "actor-mina",
            focus_area: existingArea,
            id: "sc-1",
            name: "Weekly Plan",
            revision: 1,
            roles: [],
            scenario_key: "weekly_plan",
            single_helper_direct_preserved: true,
            template_kind: "by_purpose",
            updated_at: "2026-12-13T08:00:00Z",
          },
        ],
        helpers,
        helpersLoaded: true,
        operations: [
          {
            after_summary: "Update role",
            before_summary: "None",
            evidence_ids: ["ev-1"],
            impact_scope: "Weekly Plan",
            kind: "set_scenario_role",
            operation_id: "op-sc-role",
            payload: {
              focus_area: "family",
              handoff_mode: "ask_user_first",
              responsibility: "Coordinate",
              role_kind: "coordinator",
              scenario_key: "weekly_plan",
              scenario_name: "Weekly Plan",
              template_kind: "by_purpose",
            },
            selectable: true,
            target_actor_id: "actor-mina",
            target_kind: "helper",
            target_label: "Mina",
            template_lens: "mixed",
          },
        ],
        overridesByOperationId: {},
        selectedIds: new Set(["op-sc-role"]),
      });
      expect(scenarioMixedPlan.hasBlockingSelectedIssues).toBe(
        existingArea !== "family",
      );
      if (existingArea !== "family") {
        expect(scenarioMixedPlan.selectedBlockingIssues[0]?.code).toBe(
          "focus_area_scope_mismatch",
        );
      }
    }

    // Without activeFocusAreas (unfiltered), untagged and career groups stay legal.
    const unfilteredPlan = evaluateEffectiveCrewPlan({
      activeFocusAreas: [],
      existingGroups: [
        {
          group_key: "g1",
          id: "grp-1",
          member_actor_ids: [],
          name: "General Experts",
          purpose_slot: "scenario_entry",
          revision: 1,
          template_kind: "expert_panel",
          updated_at: "2026-12-13T08:00:00Z",
        },
      ],
      existingScenarios: [],
      helpers,
      helpersLoaded: true,
      operations: [
        {
          after_summary: "Add Mina",
          before_summary: "None",
          evidence_ids: ["ev-1"],
          impact_scope: "General Experts",
          kind: "assign_group_member",
          operation_id: "op-g",
          payload: {
            group_key: "g1",
            group_name: "General Experts",
          },
          selectable: true,
          target_actor_id: "actor-mina",
          target_kind: "helper",
          target_label: "Mina",
          template_lens: "expert_panel",
        },
      ],
      overridesByOperationId: {},
      selectedIds: new Set(["op-g"]),
    });
    expect(unfilteredPlan.hasBlockingSelectedIssues).toBe(false);
  });

  it("allows removing an archived helper from a group or scenario while blocking additions and flagging persisted scenarios with archived helpers", () => {
    const helpers = [
      makeHelper({
        actor_id: "actor-old",
        display_name: "Old Helper",
        eligible_for_crew: false,
        status: "archived",
      }),
      makeHelper({ actor_id: "actor-mina", display_name: "Mina" }),
    ];
    const existingScenarios: CrewScenario[] = [
      {
        entry_agent_actor_id: "actor-mina",
        id: "sc-1",
        name: "Weekly Issue",
        revision: 1,
        roles: [
          {
            actor_id: "actor-old",
            display_name: "Old Helper",
            handoff_mode: "ask_user_first",
            ordinal: 1,
            responsibility: "Old step",
            role_kind: "specialist",
          },
        ],
        scenario_key: "weekly_issue",
        single_helper_direct_preserved: true,
        template_kind: "expert_panel",
        updated_at: "2026-12-13T08:00:00Z",
      },
    ];
    const removeOp: CrewProposedOperation = {
      after_summary: "Remove archived Old Helper from Weekly Issue",
      before_summary: "Old Helper still assigned",
      evidence_ids: ["ev-1"],
      impact_scope: "Weekly Issue",
      kind: "remove_scenario_role",
      operation_id: "op-rm-old",
      payload: {
        scenario_key: "weekly_issue",
        scenario_name: "Weekly Issue",
      },
      selectable: true,
      target_actor_id: "actor-old",
      target_kind: "helper",
      target_label: "Old Helper",
      template_lens: "expert_panel",
    };
    const addOp: CrewProposedOperation = {
      after_summary: "Assign archived Old Helper",
      before_summary: "None",
      evidence_ids: ["ev-1"],
      impact_scope: "Weekly Issue",
      kind: "set_scenario_role",
      operation_id: "op-add-old",
      payload: {
        handoff_mode: "ask_user_first",
        responsibility: "Should be blocked",
        role_kind: "specialist",
        scenario_key: "weekly_issue",
        scenario_name: "Weekly Issue",
      },
      selectable: true,
      target_actor_id: "actor-old",
      target_kind: "helper",
      target_label: "Old Helper",
      template_lens: "expert_panel",
    };

    const plan = evaluateEffectiveCrewPlan({
      existingGroups: [],
      existingScenarios,
      helpers,
      helpersLoaded: true,
      operations: [removeOp, addOp],
      overridesByOperationId: {},
      selectedIds: new Set(["op-rm-old"]),
    });
    expect(plan.itemsById.get("op-rm-old")?.isArchivedCleanup).toBe(true);
    expect(plan.itemsById.get("op-rm-old")?.selectable).toBe(true);
    expect(plan.hasBlockingSelectedIssues).toBe(false);
    expect(plan.itemsById.get("op-add-old")?.selectable).toBe(false);
    expect(
      plan.itemsById.get("op-add-old")?.issues.map((i) => i.code),
    ).toContain("helper_archived");

    const helpersById = new Map(helpers.map((h) => [h.actor_id, h]));
    const archivedScenarioIds = findScenariosWithArchivedHelpers(
      existingScenarios,
      helpersById,
    );
    expect(archivedScenarioIds.has("sc-1")).toBe(true);
  });

  it("keeps existing scenario entry when only set_scenario_role is selected and always sends explicit role entry overrides even when equal to raw model default", () => {
    const helpers = [
      makeHelper({ actor_id: "a", display_name: "Kai" }),
      makeHelper({ actor_id: "b", display_name: "Mina" }),
      makeHelper({ actor_id: "c", display_name: "Sora" }),
    ];
    const existingScenario: CrewScenario = {
      entry_agent_actor_id: "b",
      id: "sc-1",
      name: "\u5468\u672b\u6d3b\u52a8",
      revision: 1,
      roles: [],
      scenario_key: "outing",
      single_helper_direct_preserved: true,
      template_kind: "expert_panel",
      updated_at: "2026-12-13T08:00:00Z",
    };
    const parentOp: CrewProposedOperation = {
      after_summary: "Change scenario entry to Sora",
      before_summary: "Mina is entry",
      evidence_ids: ["ev-1"],
      impact_scope: "\u5468\u672b\u6d3b\u52a8",
      kind: "upsert_scenario",
      operation_id: "parent",
      payload: {
        entry_agent_actor_id: "c",
        scenario_key: "outing",
        scenario_name: "\u5468\u672b\u6d3b\u52a8",
      },
      selectable: true,
      target_actor_id: "c",
      target_kind: "scenario",
      target_label: "\u5468\u672b\u6d3b\u52a8",
      template_lens: "expert_panel",
    };
    const roleWithEmbeddedEntry: CrewProposedOperation = {
      after_summary: "Assign Kai role",
      before_summary: "Manual",
      evidence_ids: ["ev-1"],
      impact_scope: "\u5468\u672b\u6d3b\u52a8",
      kind: "set_scenario_role",
      operation_id: "op",
      payload: {
        entry_agent_actor_id: "c",
        handoff_mode: "ask_user_first",
        responsibility: "\u6574\u7406\u6bcf\u5468\u51fa\u884c\u8d44\u6599",
        role_kind: "specialist",
        scenario_key: "outing",
        scenario_name: "\u5468\u672b\u6d3b\u52a8",
      },
      selectable: true,
      target_actor_id: "a",
      target_kind: "helper",
      target_label: "Kai",
      template_lens: "expert_panel",
    };
    const ops = [parentOp, roleWithEmbeddedEntry];

    // 1. Only role selected, no override: preserves existing entry "b", sends no entry override.
    const onlyRolePlan = evaluateEffectiveCrewPlan({
      existingScenarios: [existingScenario],
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: {},
      selectedIds: new Set(["op"]),
    });
    expect(onlyRolePlan.hasBlockingSelectedIssues).toBe(false);
    expect(onlyRolePlan.itemsById.get("op")?.entryHelper).toBeUndefined();
    expect(
      onlyRolePlan.itemsById.get("op")?.effectiveScenarioEntryHelper?.actorId,
    ).toBe("b");
    expect(
      buildOperationOverridesPayload({
        operations: ops,
        overridesByOperationId: {},
        selectedIds: new Set(["op"]),
      }),
    ).toEqual([]);

    // 2. Role selected with explicit entry override to "a": displays "a" and sends entry_agent_actor_id: "a".
    const overrideAPlan = evaluateEffectiveCrewPlan({
      existingScenarios: [existingScenario],
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: { op: { entryAgentActorId: "a" } },
      selectedIds: new Set(["op"]),
    });
    expect(overrideAPlan.itemsById.get("op")?.entryHelper?.actorId).toBe("a");
    expect(
      buildOperationOverridesPayload({
        operations: ops,
        overridesByOperationId: { op: { entryAgentActorId: "a" } },
        selectedIds: new Set(["op"]),
      }),
    ).toEqual([{ entry_agent_actor_id: "a", operation_id: "op" }]);

    // 3. Role selected with explicit entry override to "c" (same as raw model default!): MUST STILL send entry_agent_actor_id: "c".
    const overrideCPlan = evaluateEffectiveCrewPlan({
      existingScenarios: [existingScenario],
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: { op: { entryAgentActorId: "c" } },
      selectedIds: new Set(["op"]),
    });
    expect(overrideCPlan.itemsById.get("op")?.entryHelper?.actorId).toBe("c");
    expect(
      buildOperationOverridesPayload({
        operations: ops,
        overridesByOperationId: { op: { entryAgentActorId: "c" } },
        selectedIds: new Set(["op"]),
      }),
    ).toEqual([{ entry_agent_actor_id: "c", operation_id: "op" }]);

    // 4. Both parent upsert_scenario and role selected: entry updates to "c" via parent.
    const bothPlan = evaluateEffectiveCrewPlan({
      existingScenarios: [existingScenario],
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: {},
      selectedIds: new Set(["parent", "op"]),
    });
    expect(bothPlan.itemsById.get("parent")?.entryHelper?.actorId).toBe("c");
    expect(bothPlan.itemsById.get("op")?.entryHelper).toBeUndefined();
    expect(
      bothPlan.itemsById.get("op")?.effectiveScenarioEntryHelper?.actorId,
    ).toBe("c");
  });

  it("enforces direct_report recipient reachability across final scenario participants including added and removed roles", () => {
    const helpers = [
      makeHelper({ actor_id: "a", display_name: "Kai" }),
      makeHelper({ actor_id: "b", display_name: "Mina" }),
      makeHelper({ actor_id: "c", display_name: "Sora" }),
    ];
    const baseScenario: CrewScenario = {
      entry_agent_actor_id: "b",
      id: "sc-1",
      name: "\u5468\u672b\u6d3b\u52a8",
      revision: 1,
      roles: [],
      scenario_key: "outing",
      single_helper_direct_preserved: true,
      template_kind: "expert_panel",
      updated_at: "2026-12-13T08:00:00Z",
    };
    const directOp: CrewProposedOperation = {
      after_summary: "Kai reports to Sora",
      before_summary: "Manual",
      direct_report_disclosure: {
        content_scope: DEFAULT_DIRECT_REPORT_CONTENT_SCOPE,
        recipient_actor_id: "c",
        recipient_display_name: "Sora",
        sender_actor_id: "a",
        sender_display_name: "Kai",
      },
      evidence_ids: ["ev-1"],
      impact_scope: "\u5468\u672b\u6d3b\u52a8",
      kind: "set_scenario_role",
      operation_id: "op-direct",
      payload: {
        handoff_mode: "direct_report",
        handoff_to_actor_id: "c",
        responsibility: "\u6574\u7406\u6bcf\u5468\u51fa\u884c\u8d44\u6599",
        role_kind: "specialist",
        scenario_key: "outing",
        scenario_name: "\u5468\u672b\u6d3b\u52a8",
      },
      selectable: true,
      target_actor_id: "a",
      target_kind: "helper",
      target_label: "Kai",
      template_lens: "expert_panel",
    };
    const addCRoleOp: CrewProposedOperation = {
      after_summary: "Add Sora role",
      before_summary: "No role",
      evidence_ids: ["ev-1"],
      impact_scope: "\u5468\u672b\u6d3b\u52a8",
      kind: "set_scenario_role",
      operation_id: "op-add-c",
      payload: {
        handoff_mode: "ask_user_first",
        responsibility: "Review outing notes",
        role_kind: "reviewer",
        scenario_key: "outing",
        scenario_name: "\u5468\u672b\u6d3b\u52a8",
      },
      selectable: true,
      target_actor_id: "c",
      target_kind: "helper",
      target_label: "Sora",
      template_lens: "expert_panel",
    };
    const removeCRoleOp: CrewProposedOperation = {
      after_summary: "Remove Sora role",
      before_summary: "Sora holds role",
      evidence_ids: ["ev-1"],
      impact_scope: "\u5468\u672b\u6d3b\u52a8",
      kind: "remove_scenario_role",
      operation_id: "op-rm-c",
      payload: {
        scenario_key: "outing",
        scenario_name: "\u5468\u672b\u6d3b\u52a8",
      },
      selectable: true,
      target_actor_id: "c",
      target_kind: "helper",
      target_label: "Sora",
      template_lens: "expert_panel",
    };

    // 1. Recipient-only (not entry, no role) -> blocked, does NOT auto-select op-add-c.
    const recipientOnly = evaluateEffectiveCrewPlan({
      existingScenarios: [baseScenario],
      helpers,
      helpersLoaded: true,
      operations: [addCRoleOp, directOp],
      overridesByOperationId: {},
      selectedIds: new Set(["op-direct"]),
    });
    expect(recipientOnly.hasBlockingSelectedIssues).toBe(true);
    expect(recipientOnly.selectedBlockingIssues[0]?.code).toBe(
      "direct_report_recipient_not_in_scenario",
    );
    expect(recipientOnly.itemsById.get("op-add-c")?.checked).toBe(false);
    // Disclosure fields are still populated accurately while blocked.
    expect(
      recipientOnly.itemsById.get("op-direct")?.directReport?.deliveryScope,
    ).toBe(DEFAULT_DIRECT_REPORT_CONTENT_SCOPE);

    // 2. Selecting op-add-c alongside op-direct makes Sora a participant -> allowed.
    const addedInSameSelection = evaluateEffectiveCrewPlan({
      existingScenarios: [baseScenario],
      helpers,
      helpersLoaded: true,
      operations: [addCRoleOp, directOp],
      overridesByOperationId: {},
      selectedIds: new Set(["op-add-c", "op-direct"]),
    });
    expect(addedInSameSelection.hasBlockingSelectedIssues).toBe(false);

    // 3. Recipient is existing entry -> allowed.
    const recipientIsEntry = evaluateEffectiveCrewPlan({
      existingScenarios: [{ ...baseScenario, entry_agent_actor_id: "c" }],
      helpers,
      helpersLoaded: true,
      operations: [directOp],
      overridesByOperationId: {},
      selectedIds: new Set(["op-direct"]),
    });
    expect(recipientIsEntry.hasBlockingSelectedIssues).toBe(false);

    // 4. Recipient holds existing role -> allowed; removing that role in same selection -> blocked.
    const scenarioWithCRole: CrewScenario = {
      ...baseScenario,
      roles: [
        {
          actor_id: "c",
          display_name: "Sora",
          handoff_mode: "ask_user_first",
          ordinal: 1,
          responsibility: "Review",
          role_kind: "reviewer",
        },
      ],
    };
    const recipientIsRole = evaluateEffectiveCrewPlan({
      existingScenarios: [scenarioWithCRole],
      helpers,
      helpersLoaded: true,
      operations: [directOp],
      overridesByOperationId: {},
      selectedIds: new Set(["op-direct"]),
    });
    expect(recipientIsRole.hasBlockingSelectedIssues).toBe(false);

    const removedInSameSelection = evaluateEffectiveCrewPlan({
      existingScenarios: [scenarioWithCRole],
      helpers,
      helpersLoaded: true,
      operations: [directOp, removeCRoleOp],
      overridesByOperationId: {},
      selectedIds: new Set(["op-direct", "op-rm-c"]),
    });
    expect(removedInSameSelection.hasBlockingSelectedIssues).toBe(true);
    expect(
      removedInSameSelection.selectedBlockingIssues.map((i) => i.code),
    ).toContain("direct_report_recipient_not_in_scenario");

    // 5. Removing Sora when an existing untouched direct_report role targets Sora -> blocked.
    const scenarioWithExistingDirectToC: CrewScenario = {
      ...baseScenario,
      roles: [
        {
          actor_id: "a",
          display_name: "Kai",
          handoff_mode: "direct_report",
          handoff_to_actor_id: "c",
          ordinal: 0,
          responsibility: "Prepare notes",
          role_kind: "specialist",
        },
        {
          actor_id: "c",
          display_name: "Sora",
          handoff_mode: "ask_user_first",
          ordinal: 1,
          responsibility: "Review",
          role_kind: "reviewer",
        },
      ],
    };
    const removeTargetOfExistingDirect = evaluateEffectiveCrewPlan({
      existingScenarios: [scenarioWithExistingDirectToC],
      helpers,
      helpersLoaded: true,
      operations: [removeCRoleOp],
      overridesByOperationId: {},
      selectedIds: new Set(["op-rm-c"]),
    });
    expect(removeTargetOfExistingDirect.hasBlockingSelectedIssues).toBe(true);
    expect(removeTargetOfExistingDirect.selectedBlockingIssues[0]?.code).toBe(
      "direct_report_recipient_not_in_scenario",
    );
  });

  it("blocks self-handoff in ask_user_first mode while allowing omitted recipients and explicit valid alternatives", () => {
    const helpers = [
      makeHelper({
        actor_id: "actor_calendar",
        description: "Summarize family schedules",
        display_name: "Family calendar",
      }),
      makeHelper({
        actor_id: "actor_plan",
        description: "Compare weekend outings",
        display_name: "Weekend planner",
      }),
    ];
    const scenarioOp: CrewProposedOperation = {
      after_summary: "Create Weekend Family scenario",
      before_summary: "Manual",
      evidence_ids: ["ev-1"],
      impact_scope: "Family",
      kind: "upsert_scenario",
      operation_id: "op_sc",
      payload: {
        entry_agent_actor_id: "actor_calendar",
        focus_area: "family",
        scenario_key: "family_weekend",
        scenario_name: "Family weekend",
        template_kind: "life_wheel",
      },
      selectable: true,
      target_actor_id: "actor_calendar",
      target_kind: "scenario",
      target_label: "Family weekend",
      template_lens: "life_wheel",
    };

    const cases: readonly {
      readonly name: string;
      readonly recipient: string | undefined;
      readonly override: {
        readonly targetActorId?: string;
        readonly handoffToActorId?: string;
      };
      readonly expectBlock: boolean;
    }[] = [
      {
        expectBlock: true,
        name: "model-original self-handoff",
        override: {},
        recipient: "actor_calendar",
      },
      {
        expectBlock: false,
        name: "ask_user_first with no recipient",
        override: {},
        recipient: undefined,
      },
      {
        expectBlock: false,
        name: "different recipient",
        override: {},
        recipient: "actor_plan",
      },
      {
        expectBlock: true,
        name: "switch sender to match recipient",
        override: { targetActorId: "actor_plan" },
        recipient: "actor_plan",
      },
      {
        expectBlock: true,
        name: "retarget recipient to match sender",
        override: { handoffToActorId: "actor_calendar" },
        recipient: "actor_plan",
      },
      {
        expectBlock: false,
        name: "explicit valid alternative recovers",
        override: { handoffToActorId: "actor_plan" },
        recipient: "actor_calendar",
      },
    ];

    for (const c of cases) {
      const roleOp: CrewProposedOperation = {
        after_summary: "Gather schedule and ask before passing",
        before_summary: "Manual",
        evidence_ids: ["ev-1"],
        impact_scope: "Family",
        kind: "set_scenario_role",
        operation_id: "op_1",
        payload: {
          focus_area: "family",
          handoff_mode: "ask_user_first",
          handoff_to_actor_id: c.recipient,
          responsibility: "Gather schedule",
          role_kind: "specialist",
          scenario_key: "family_weekend",
          scenario_name: "Family weekend",
          template_kind: "life_wheel",
        },
        selectable: true,
        target_actor_id: "actor_calendar",
        target_kind: "helper",
        target_label: "Family calendar",
        template_lens: "life_wheel",
      };
      const plan = evaluateEffectiveCrewPlan({
        activeFocusAreas: ["family"],
        existingGroups: [],
        existingScenarios: [],
        helpers,
        helpersLoaded: true,
        operations: [scenarioOp, roleOp],
        overridesByOperationId: { op_1: c.override },
        selectedIds: new Set(["op_sc", "op_1"]),
      });
      const item = plan.itemsById.get("op_1");
      expect(plan.hasBlockingSelectedIssues, c.name).toBe(c.expectBlock);
      if (c.expectBlock) {
        expect(
          item?.issues.map((i) => i.code),
          c.name,
        ).toContain("self_handoff_recipient");
      } else {
        expect(item?.issues, c.name).toEqual([]);
      }
    }
  });
});
