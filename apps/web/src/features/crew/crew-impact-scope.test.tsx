import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import {
  getTranslation,
  resetLanguageForTest,
  setLanguage,
} from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { CrewAppliedReviewView } from "./crew-applied-review-view";
import {
  formatEffectiveImpactScope,
  formatEffectiveSummary,
} from "./crew-effective-copy";
import {
  DEFAULT_DIRECT_REPORT_CONTENT_SCOPE,
  evaluateEffectiveCrewPlan,
} from "./crew-effective-plan";
import {
  buildOperationOverridesPayload,
  createInitialCrewDraft,
  crewDraftReducer,
  type CrewDraftState,
  type CrewHelperSummary,
  type CrewOverview,
  type CrewProposedOperation,
  type CrewRevisionSummary,
  type CrewSuggestion,
} from "./crew-model";
import { CrewOrganizerDialog } from "./crew-organizer-dialog";
import type { CrewApiAdapter } from "./crew-transport";

const FUTURE_ISO = "2099-01-01T00:00:00Z";

afterEach(() => {
  resetLanguageForTest();
});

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

function makeSuggestion(
  overrides: Partial<CrewSuggestion> = {},
): CrewSuggestion {
  return {
    base_crew_version: 2,
    bottlenecks: [],
    created_at: "2026-12-13T08:00:00Z",
    evidence_items: [],
    expires_at: FUTURE_ISO,
    facts: [
      {
        basis: "observed_fact",
        evidence_ids: ["ev-1"],
        statement: "5 of 6 recent tasks had manual handoffs.",
      },
    ],
    headline: "Streamline family handoffs.",
    id: "csug-impact-1",
    matter_key: "scenario:family_handoff_workflow:manual_handoff",
    operations: [],
    origin: "manual",
    out_of_scope_followups: [],
    recommended_template: "life_wheel",
    stale: false,
    status: "proposed",
    summary: "Observed repeated handoffs in recent tasks.",
    template_lens: "life_wheel",
    unchanged_guarantees: [{ code: "history_preserved" }],
    verdict: "propose",
    ...overrides,
  };
}

function makeRevision(
  overrides: Partial<CrewRevisionSummary> = {},
): CrewRevisionSummary {
  return {
    applied_at: "2026-12-13T08:10:00Z",
    applied_crew_version: 3,
    applied_operation_ids: ["op-entry-only"],
    base_crew_version: 2,
    id: "crev-impact-1",
    review: {
      after: {
        comparable_task_count: 0,
        manual_handoff_count: 0,
        reassignment_count: 0,
        repeat_reminder_count: 0,
        window_days: 14,
      },
      before: {
        comparable_task_count: 6,
        manual_handoff_count: 5,
        reassignment_count: 0,
        repeat_reminder_count: 0,
        window_days: 28,
      },
      feedback: [],
      minimum_comparable_tasks: 2,
      readiness: "insufficient_data",
      revision_id: "crev-impact-1",
    },
    summary: "Set Family calendar as entry helper",
    template_kind: "life_wheel",
    undoable: true,
    ...overrides,
  };
}

function makeOverview(overrides: Partial<CrewOverview> = {}): CrewOverview {
  return {
    active_suggestion: makeSuggestion(),
    another_me_room_id: "room-am",
    availability: { status: "ready" },
    crew_state_version: 2,
    groups: [],
    helpers: [
      makeHelper({
        actor_id: "actor-kai",
        description: "Travel notes helper",
        display_name: "Kai",
      }),
      makeHelper({
        actor_id: "actor-mina",
        description: "Planning coordinator",
        display_name: "Mina",
      }),
      makeHelper({
        actor_id: "actor-sora",
        description: "Checklist reviewer",
        display_name: "Sora",
      }),
    ],
    preferences: {
      declined_matter_keys: [],
      preferred_templates: ["life_wheel"],
      proactive_enabled: true,
      updated_at: "2026-12-13T08:00:00Z",
    },
    recent_revisions: [],
    recent_suggestions: [],
    scenarios: [],
    templates: [],
    ...overrides,
  };
}

function createAdapter(
  overview: CrewOverview,
  overrides: Partial<CrewApiAdapter> = {},
): CrewApiAdapter {
  return {
    actOnSuggestion: vi.fn(),
    applySuggestion: vi.fn().mockResolvedValue({
      applied_operation_ids: ["op-entry-only"],
      crew_state_version: 3,
      groups: [],
      revision: makeRevision(),
      scenarios: [],
      unchanged_guarantees: [{ code: "history_preserved" }],
    }),
    diagnose: vi.fn(),
    dryRun: vi.fn(),
    getOverview: vi.fn().mockResolvedValue(overview),
    getRevisionReview: vi.fn().mockResolvedValue(makeRevision().review),
    submitRevisionFeedback: vi.fn(),
    undoRevision: vi.fn(),
    updatePreferences: vi.fn(),
    ...overrides,
  };
}

function renderDialog(adapter: CrewApiAdapter) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider
        runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
      >
        <CrewOrganizerDialog
          accountId="acct-1"
          adapter={adapter}
          anotherMeActorId="actor-am"
          intent={{ entry: "manual" }}
          onClose={vi.fn()}
          tenantId="tenant-1"
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("Crew effective impact scope & localization", () => {
  it("formats localized impact scope across all operation kinds, overrides, and partial selections in en and zh-CN", async () => {
    const helpers = [
      makeHelper({
        actor_id: "actor-planner",
        display_name: "Weekend planner",
      }),
      makeHelper({
        actor_id: "actor-calendar",
        display_name: "Family calendar",
      }),
      makeHelper({
        actor_id: "actor-old",
        display_name: "Old helper",
        eligible_for_crew: false,
        status: "archived",
      }),
    ];

    const operations: CrewProposedOperation[] = [
      {
        after_summary: "Legacy group summary",
        before_summary: "Ungrouped",
        evidence_ids: ["ev-1"],
        impact_scope: "Legacy English group scope",
        kind: "upsert_group",
        operation_id: "op-grp",
        payload: {
          group_key: "family_desk",
          group_name: "Family Desk",
          member_actor_ids: ["actor-planner"],
          purpose_slot: "scenario_entry",
          template_kind: "life_wheel",
        },
        selectable: true,
        target_kind: "group",
        target_label: "Family Desk",
        template_lens: "life_wheel",
      },
      {
        after_summary: "Legacy member summary",
        before_summary: "Ungrouped",
        evidence_ids: ["ev-1"],
        impact_scope: "Legacy English member scope",
        kind: "assign_group_member",
        operation_id: "op-add",
        payload: {
          group_key: "family_desk",
          group_name: "Family Desk",
        },
        selectable: true,
        target_actor_id: "actor-calendar",
        target_kind: "helper",
        target_label: "Family calendar",
        template_lens: "life_wheel",
      },
      {
        after_summary: "Legacy archived cleanup",
        before_summary: "Archived in group",
        evidence_ids: ["ev-1"],
        impact_scope: "Legacy English remove scope",
        kind: "remove_group_member",
        operation_id: "op-rem-member",
        payload: {
          group_key: "family_desk",
          group_name: "Family Desk",
        },
        selectable: true,
        target_actor_id: "actor-old",
        target_kind: "helper",
        target_label: "Old helper",
        template_lens: "life_wheel",
      },
      {
        after_summary:
          'Set Weekend planner as the entry helper for new "Family handoff workflow" tasks (no role handoff rules configured).',
        before_summary: "Manual",
        evidence_ids: ["ev-1"],
        impact_scope:
          'Sets only the entry helper (Weekend planner) for new "Family handoff workflow" tasks; no automatic or direct handoffs, and existing tasks stay unchanged.',
        kind: "upsert_scenario",
        operation_id: "op-sc",
        payload: {
          entry_agent_actor_id: "actor-planner",
          focus_area: "family",
          scenario_key: "family_handoff_workflow",
          scenario_name: "Family handoff workflow",
          template_kind: "life_wheel",
        },
        selectable: true,
        target_kind: "scenario",
        target_label: "Family handoff workflow",
        template_lens: "life_wheel",
      },
      {
        after_summary: "Legacy direct report summary",
        before_summary: "Manual",
        evidence_ids: ["ev-1"],
        impact_scope: "Legacy English role scope",
        kind: "set_scenario_role",
        operation_id: "op-role",
        payload: {
          handoff_mode: "direct_report",
          handoff_to_actor_id: "actor-calendar",
          responsibility: "Prepare checklist",
          role_kind: "specialist",
          scenario_key: "family_handoff_workflow",
          scenario_name: "Family handoff workflow",
        },
        selectable: true,
        target_actor_id: "actor-planner",
        target_kind: "helper",
        target_label: "Weekend planner",
        template_lens: "life_wheel",
      },
      {
        after_summary: "Legacy remove role",
        before_summary: "Assigned",
        evidence_ids: ["ev-1"],
        impact_scope: "Legacy English remove role scope",
        kind: "remove_scenario_role",
        operation_id: "op-rem-role",
        payload: {
          scenario_key: "family_handoff_workflow",
          scenario_name: "Family handoff workflow",
        },
        selectable: true,
        target_actor_id: "actor-old",
        target_kind: "helper",
        target_label: "Old helper",
        template_lens: "life_wheel",
      },
    ];

    // 1. Entry-only (role unchecked) + renamed group + entry overridden to Family calendar in zh-CN.
    await setLanguage("zh-CN");
    const zhT = getTranslation().t;
    const entryOnlyPlan = evaluateEffectiveCrewPlan({
      existingGroups: [],
      existingScenarios: [],
      helpers,
      helpersLoaded: true,
      operations,
      overridesByOperationId: {
        "op-grp": { groupName: "Home Hub" },
        "op-sc": { entryAgentActorId: "actor-calendar" },
      },
      selectedIds: new Set([
        "op-grp",
        "op-add",
        "op-rem-member",
        "op-sc",
        "op-rem-role",
      ]),
    });

    const zhScScope = formatEffectiveImpactScope(
      entryOnlyPlan.itemsById.get("op-sc")!,
      zhT,
    );
    expect(zhScScope).toContain("Family calendar");
    expect(zhScScope).not.toContain("Weekend planner");
    expect(zhScScope).not.toContain("Sets only");
    expect(zhScScope).toContain("\u4e0d\u914d\u7f6e\u81ea\u52a8\u4ea4\u63a5");
    expect(
      formatEffectiveSummary(entryOnlyPlan.itemsById.get("op-sc")!, zhT),
    ).toContain("Family calendar");

    const zhGrpScope = formatEffectiveImpactScope(
      entryOnlyPlan.itemsById.get("op-grp")!,
      zhT,
    );
    expect(zhGrpScope).toContain("Home Hub");
    expect(zhGrpScope).toContain("Weekend planner");
    expect(zhGrpScope).not.toContain("Family Desk");

    const zhAddScope = formatEffectiveImpactScope(
      entryOnlyPlan.itemsById.get("op-add")!,
      zhT,
    );
    expect(zhAddScope).toContain("Home Hub");
    expect(zhAddScope).toContain("Family calendar");
    expect(zhAddScope).not.toContain("Family Desk");

    expect(
      formatEffectiveImpactScope(
        entryOnlyPlan.itemsById.get("op-rem-member")!,
        zhT,
      ),
    ).toContain("\u5df2\u5f52\u6863\u52a9\u624b Old helper");
    expect(
      formatEffectiveImpactScope(
        entryOnlyPlan.itemsById.get("op-rem-role")!,
        zhT,
      ),
    ).toContain("\u5df2\u5f52\u6863\u52a9\u624b Old helper");

    // 2. With role selected in en: upsert_scenario switches to with-roles wording and direct_report states bounded scope.
    resetLanguageForTest();
    const enT = getTranslation().t;
    const withRolePlan = evaluateEffectiveCrewPlan({
      existingGroups: [],
      existingScenarios: [],
      helpers,
      helpersLoaded: true,
      operations,
      overridesByOperationId: {
        "op-sc": { entryAgentActorId: "actor-calendar" },
      },
      selectedIds: new Set(["op-sc", "op-role"]),
    });
    const enScScope = formatEffectiveImpactScope(
      withRolePlan.itemsById.get("op-sc")!,
      enT,
    );
    expect(enScScope).toContain("Family calendar");
    expect(enScScope).not.toContain("Weekend planner");
    expect(enScScope).not.toContain("no automatic handoffs");

    const enRoleScope = formatEffectiveImpactScope(
      withRolePlan.itemsById.get("op-role")!,
      enT,
    );
    expect(enRoleScope).toContain("Weekend planner");
    expect(enRoleScope).toContain("Family calendar");
    expect(enRoleScope).toContain(DEFAULT_DIRECT_REPORT_CONTENT_SCOPE);

    // 3. Switching role handoff mode to on_demand updates scope dynamically.
    const onDemandPlan = evaluateEffectiveCrewPlan({
      existingGroups: [],
      existingScenarios: [],
      helpers,
      helpersLoaded: true,
      operations,
      overridesByOperationId: {
        "op-role": { handoffMode: "on_demand" },
      },
      selectedIds: new Set(["op-sc", "op-role"]),
    });
    expect(
      formatEffectiveImpactScope(onDemandPlan.itemsById.get("op-role")!, enT),
    ).toContain("joins only when needed");
  });

  it("localizes entry-only impact scope in zh-CN when unedited and updates Preview, Confirm, Life Wheel, and Applied summary after entry helper override without stale names", async () => {
    await setLanguage("zh-CN");
    const entryOp: CrewProposedOperation = {
      after_summary:
        'Set Weekend planner as the entry helper for new "Family handoff workflow" tasks (no role handoff rules configured).',
      before_summary:
        "Family tasks still require manual sequential transfers between Weekend planner and Family calendar.",
      evidence_ids: ["ev-1"],
      impact_scope:
        'Sets only the entry helper (Weekend planner) for new "Family handoff workflow" tasks; no automatic or direct handoffs, and existing tasks stay unchanged.',
      kind: "upsert_scenario",
      operation_id: "op-entry-only",
      payload: {
        entry_agent_actor_id: "actor-planner",
        focus_area: "family",
        scenario_key: "family_handoff_workflow",
        scenario_name: "Family handoff workflow",
        template_kind: "life_wheel",
      },
      selectable: true,
      target_kind: "scenario",
      target_label: "Family handoff workflow scenario",
      template_lens: "life_wheel",
    };

    const overview = makeOverview({
      active_suggestion: makeSuggestion({
        evidence_items: [
          {
            evidence_id: "ev-1",
            helper_actor_ids: ["actor-planner", "actor-calendar"],
            kind: "manual_handoff_pattern",
            summary:
              "5 of 6 recent tasks required sequential transfer between Weekend planner and Family calendar.",
            window_days: 28,
          },
        ],
        focus_areas: ["family"],
        operations: [entryOp],
      }),
      helpers: [
        makeHelper({
          actor_id: "actor-planner",
          description: "Weekend schedule planner",
          display_name: "Weekend planner",
        }),
        makeHelper({
          actor_id: "actor-calendar",
          description: "Family calendar coordinator",
          display_name: "Family calendar",
        }),
      ],
    });
    const adapter = createAdapter(overview);

    renderDialog(adapter);
    const diffList = await screen.findByTestId("crew-diff-list");
    const previewRow = diffList.querySelector(
      '[data-crew-row-id="op-entry-only"]',
    )!;

    // Unedited zh-CN Preview & Confirm must NOT leak raw English fixed op.impact_scope or op.after_summary.
    expect(previewRow.textContent).toContain("Weekend planner");
    expect(previewRow.textContent).not.toContain("Sets only the entry helper");
    expect(previewRow.textContent).not.toContain(
      "no role handoff rules configured",
    );
    expect(previewRow.textContent).toContain(
      "\u4e0d\u914d\u7f6e\u81ea\u52a8\u4ea4\u63a5",
    );

    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    const uneditedConfirmRow = screen
      .getByTestId("crew-confirm-step")
      .querySelector('[data-crew-confirm-row="op-entry-only"]')!;
    expect(uneditedConfirmRow.textContent).toContain("Weekend planner");
    expect(uneditedConfirmRow.textContent).not.toContain(
      "Sets only the entry helper",
    );
    expect(uneditedConfirmRow.textContent).toContain(
      "\u4e0d\u914d\u7f6e\u81ea\u52a8\u4ea4\u63a5",
    );

    // Return to edit, swap entry helper Weekend planner -> Family calendar.
    fireEvent.click(
      within(screen.getByTestId("crew-confirm-step")).getByRole("button", {
        name: zhCN.crew.backToEdit,
      }),
    );
    const previewAfterBack = await screen.findByTestId("crew-diff-list");
    fireEvent.click(
      previewAfterBack.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-entry-only"]',
      )!,
    );
    const editor = screen.getByTestId("crew-row-editor-op-entry-only");
    fireEvent.click(
      within(editor).getByRole("combobox", {
        name: zhCN.crew.diffAssigneeLabel,
      }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Family calendar" }),
    );

    // Preview, Life Wheel small adjustment, Confirm, and Applied summary must reflect Family calendar with zero stale Weekend planner.
    const editedPreviewRow = previewAfterBack.querySelector(
      '[data-crew-row-id="op-entry-only"]',
    )!;
    expect(editedPreviewRow.textContent).toContain("Family calendar");
    expect(editedPreviewRow.textContent).not.toContain(
      "Sets only the entry helper",
    );
    expect(editedPreviewRow.textContent).toContain(
      "\u4e0d\u914d\u7f6e\u81ea\u52a8\u4ea4\u63a5",
    );
    const smallAdj = screen.getByTestId("crew-life-wheel-small-adjustment");
    expect(smallAdj.textContent).toContain("Family calendar");
    expect(smallAdj.textContent).not.toContain("Weekend planner");

    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    const confirmStep = screen.getByTestId("crew-confirm-step");
    expect(confirmStep.textContent).toContain("Family calendar");
    expect(confirmStep.textContent).not.toContain("Weekend planner");
    expect(confirmStep.textContent).not.toContain("Sets only the entry helper");
    expect(confirmStep.textContent).toContain(
      "\u4e0d\u914d\u7f6e\u81ea\u52a8\u4ea4\u63a5",
    );

    fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));
    const appliedView = await screen.findByTestId("crew-applied-review-view");
    expect(appliedView.textContent).toContain("Family calendar");
    expect(appliedView.textContent).not.toContain("Weekend planner");
    expect(appliedView.textContent).not.toContain("Sets only the entry helper");
  });

  it("updates effective impact scope for group rename, entry override in en, and partial selection unchecking scenario roles", async () => {
    const overview = makeOverview({
      active_suggestion: makeSuggestion({
        operations: [
          {
            after_summary: "Create group Newsletter Desk",
            before_summary: "Ungrouped",
            evidence_ids: ["ev-1"],
            impact_scope: "Legacy Newsletter Desk scope",
            kind: "upsert_group",
            operation_id: "op-grp-rename",
            payload: {
              group_key: "newsletter_desk",
              group_name: "Newsletter Desk",
              purpose_slot: "scenario_entry",
              template_kind: "expert_panel",
            },
            selectable: true,
            target_kind: "group",
            target_label: "Newsletter Desk",
            template_lens: "expert_panel",
          },
          {
            after_summary: "Add Kai to Newsletter Desk",
            before_summary: "Ungrouped",
            evidence_ids: ["ev-1"],
            impact_scope: "Legacy Newsletter Desk member scope",
            kind: "assign_group_member",
            operation_id: "op-member-rename",
            payload: {
              group_key: "newsletter_desk",
              group_name: "Newsletter Desk",
            },
            selectable: true,
            target_actor_id: "actor-kai",
            target_kind: "helper",
            target_label: "Kai",
            template_lens: "expert_panel",
          },
          {
            after_summary: "Set Mina as entry for Weekly Issue",
            before_summary: "No scenario",
            evidence_ids: ["ev-1"],
            impact_scope:
              "Legacy entry scope for Mina in Weekly Issue with roles",
            kind: "upsert_scenario",
            operation_id: "op-sc-partial",
            payload: {
              entry_agent_actor_id: "actor-mina",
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
            after_summary: "Assign Kai to Weekly Issue",
            before_summary: "Manual",
            evidence_ids: ["ev-1"],
            impact_scope: "Legacy role scope for Kai",
            kind: "set_scenario_role",
            operation_id: "op-role-partial",
            payload: {
              handoff_mode: "ask_user_first",
              responsibility: "Draft summary",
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
        ],
        recommended_template: "expert_panel",
        template_lens: "expert_panel",
      }),
    });
    const adapter = createAdapter(overview);

    renderDialog(adapter);
    const diffList = await screen.findByTestId("crew-diff-list");

    // 1. Rename Newsletter Desk -> Weekly Studio; both group and member rows update scope without legacy name.
    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-grp-rename"]',
      )!,
    );
    const grpInput = diffList.querySelector<HTMLInputElement>(
      '[data-crew-group-input="op-grp-rename"]',
    )!;
    fireEvent.change(grpInput, { target: { value: "Weekly Studio" } });

    const grpRow = diffList.querySelector(
      '[data-crew-row-id="op-grp-rename"]',
    )!;
    const memberRow = diffList.querySelector(
      '[data-crew-row-id="op-member-rename"]',
    )!;
    expect(grpRow.textContent).toContain("Weekly Studio");
    expect(grpRow.textContent).not.toContain("Newsletter Desk");
    expect(memberRow.textContent).toContain("Weekly Studio");
    expect(memberRow.textContent).not.toContain("Newsletter Desk");

    // 2. While role row is checked, scenario entry scope does NOT say "no automatic handoffs".
    const scRow = diffList.querySelector('[data-crew-row-id="op-sc-partial"]')!;
    expect(scRow.textContent).not.toContain("no automatic handoffs");
    expect(scRow.textContent).not.toContain("Legacy entry scope");

    // 3. Uncheck role row (partial selection) AND swap scenario entry Mina -> Sora.
    fireEvent.click(
      diffList.querySelector<HTMLInputElement>(
        '[data-crew-checkbox="op-role-partial"]',
      )!,
    );
    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-sc-partial"]',
      )!,
    );
    const scEditor = screen.getByTestId("crew-row-editor-op-sc-partial");
    fireEvent.click(within(scEditor).getByRole("combobox", { name: "Helper" }));
    fireEvent.click(await screen.findByRole("option", { name: "Sora" }));

    // Confirm page reflects renamed Weekly Studio, entry-only Sora with "no automatic handoffs", and zero stale Mina/Newsletter Desk.
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    const confirmStep = screen.getByTestId("crew-confirm-step");
    const confirmGrp = confirmStep.querySelector(
      '[data-crew-confirm-row="op-grp-rename"]',
    )!;
    const confirmMember = confirmStep.querySelector(
      '[data-crew-confirm-row="op-member-rename"]',
    )!;
    const confirmSc = confirmStep.querySelector(
      '[data-crew-confirm-row="op-sc-partial"]',
    )!;
    expect(confirmGrp.textContent).toContain("Weekly Studio");
    expect(confirmGrp.textContent).not.toContain("Newsletter Desk");
    expect(confirmMember.textContent).toContain("Weekly Studio");
    expect(confirmMember.textContent).not.toContain("Newsletter Desk");
    expect(confirmSc.textContent).toContain("Sora");
    expect(confirmSc.textContent).not.toContain("Mina");
    expect(confirmSc.textContent).toContain("no automatic handoffs");
  });

  it("blocks conflicting explicit scenario entry overrides across parent and historical embedded-entry roles while allowing unified, single-override, and unchecked selections", async () => {
    const helpers = [
      makeHelper({ actor_id: "a", display_name: "Kai" }),
      makeHelper({ actor_id: "b", display_name: "Mina" }),
      makeHelper({ actor_id: "c", display_name: "Sora" }),
    ];
    const scenario = {
      entry_agent_actor_id: "b",
      id: "sc1",
      name: "\u5468\u672b\u6d3b\u52a8",
      revision: 1,
      roles: [],
      scenario_key: "outing",
      single_helper_direct_preserved: true,
      template_kind: "expert_panel" as const,
      updated_at: "2026-12-13T08:00:00Z",
    };
    const parentOp: CrewProposedOperation = {
      after_summary: "Set Sora as entry",
      before_summary: "Mina is entry",
      evidence_ids: ["ev-1"],
      impact_scope: "Outing",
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
    const roleOne: CrewProposedOperation = {
      after_summary: "Assign Kai",
      before_summary: "Manual",
      evidence_ids: ["ev-1"],
      impact_scope: "Outing",
      kind: "set_scenario_role",
      operation_id: "op",
      payload: {
        entry_agent_actor_id: "c",
        handoff_mode: "ask_user_first",
        responsibility: "Prepare notes",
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
    const roleTwo: CrewProposedOperation = {
      ...roleOne,
      operation_id: "second",
      target_actor_id: "b",
      target_label: "Mina",
    };
    const operations = [parentOp, roleOne, roleTwo];

    const cases: readonly {
      readonly title: string;
      readonly selection: readonly string[];
      readonly edits: Readonly<Record<string, string>>;
      readonly expectConflict: boolean;
    }[] = [
      {
        edits: { op: "a", parent: "b" },
        expectConflict: true,
        selection: ["parent", "op"],
        title: "parent + role conflicting entries",
      },
      {
        edits: { op: "b", second: "a" },
        expectConflict: true,
        selection: ["parent", "op", "second"],
        title: "two roles conflicting entries",
      },
      {
        edits: { op: "b", parent: "b" },
        expectConflict: false,
        selection: ["parent", "op"],
        title: "same explicit entry intent",
      },
      {
        edits: { op: "a", parent: "b" },
        expectConflict: false,
        selection: ["parent"],
        title: "unchecked conflicting role ignored",
      },
      {
        edits: { op: "b" },
        expectConflict: false,
        selection: ["parent", "op"],
        title: "single explicit override over model default",
      },
    ];

    for (const c of cases) {
      const selectedIds = new Set(c.selection);
      let draft: CrewDraftState = {
        ...createInitialCrewDraft({
          crewStateVersion: 2,
          scopeKey: "acct-1:tenant-1",
          suggestion: makeSuggestion({
            operations,
            recommended_template: "expert_panel",
            template_lens: "expert_panel",
          }),
        }),
        selectedIds,
      };
      for (const [operationId, entryAgentActorId] of Object.entries(c.edits)) {
        draft = crewDraftReducer(draft, {
          operationId,
          override: { entryAgentActorId },
          type: "set_override",
        });
      }
      const plan = evaluateEffectiveCrewPlan({
        existingScenarios: [scenario],
        helpers,
        helpersLoaded: true,
        operations,
        overridesByOperationId: draft.overridesByOperationId,
        selectedIds,
      });
      const payload = buildOperationOverridesPayload({
        operations,
        overridesByOperationId: draft.overridesByOperationId,
        selectedIds,
      });
      if (c.expectConflict) {
        expect(plan.hasBlockingSelectedIssues, c.title).toBe(true);
        expect(
          plan.selectedBlockingIssues.every(
            (i) => i.code === "conflicting_scenario_entry_override",
          ),
          c.title,
        ).toBe(true);
      } else {
        expect(plan.hasBlockingSelectedIssues, c.title).toBe(false);
        expect(payload.length, c.title).toBeGreaterThan(0);
        expect(
          payload.every((item) => item.entry_agent_actor_id === "b"),
          c.title,
        ).toBe(true);
      }
    }

    // Verify localized zh-CN UI warning blocks dry-run and confirm on conflict, then clears when unified.
    await setLanguage("zh-CN");
    const adapter = createAdapter(
      makeOverview({
        active_suggestion: makeSuggestion({
          operations: [parentOp, roleOne],
          recommended_template: "expert_panel",
          template_lens: "expert_panel",
        }),
        helpers,
        scenarios: [scenario],
      }),
    );
    renderDialog(adapter);
    const diffList = await screen.findByTestId("crew-diff-list");

    // Set parent entry to Mina, role entry to Kai -> conflict banner blocks Review & Dry-run!
    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="parent"]',
      )!,
    );
    fireEvent.click(
      within(screen.getByTestId("crew-row-editor-parent")).getByRole(
        "combobox",
        { name: zhCN.crew.diffAssigneeLabel },
      ),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Mina" }));

    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op"]',
      )!,
    );
    fireEvent.click(
      within(screen.getByTestId("crew-row-editor-op")).getByRole("combobox", {
        name: zhCN.crew.diffEntryAgentLabel,
      }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Kai" }));

    expect(
      diffList.querySelectorAll(
        '[data-crew-row-issue="conflicting_scenario_entry_override"]',
      ).length,
    ).toBe(2);
    expect(screen.getByTestId("crew-plan-blocking-guard")).toBeInTheDocument();
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();

    // Unify role entry to Mina -> conflict clears immediately and Review re-enables!
    fireEvent.click(
      within(screen.getByTestId("crew-row-editor-op")).getByRole("combobox", {
        name: zhCN.crew.diffEntryAgentLabel,
      }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Mina" }));
    expect(screen.queryByTestId("crew-plan-blocking-guard")).toBeNull();
    expect(screen.getByTestId("crew-review-selected-button")).toBeEnabled();
  });

  it("pluralizes reviewWindowBefore and reviewWindowAfter for 1 day / 1 task in English while preserving Chinese wording", async () => {
    const revision = makeRevision({
      review: {
        after: {
          comparable_task_count: 1,
          manual_handoff_count: 0,
          reassignment_count: 0,
          repeat_reminder_count: 0,
          window_days: 1,
        },
        before: {
          comparable_task_count: 2,
          manual_handoff_count: 2,
          reassignment_count: 1,
          repeat_reminder_count: 0,
          window_days: 1,
        },
        feedback: [],
        minimum_comparable_tasks: 1,
        readiness: "ready",
        revision_id: "crev-impact-1",
      },
    });

    const first = render(
      <CrewAppliedReviewView
        actionError={null}
        feedbackPending={false}
        isReviewStep
        onClose={vi.fn()}
        onFeedback={vi.fn()}
        onUndo={vi.fn()}
        revision={revision}
        undoing={false}
      />,
    );
    const enCard = screen.getByTestId("crew-review-metrics-card");
    expect(enCard.textContent).toContain("Before · last 1 day (2 tasks)");
    expect(enCard.textContent).toContain("After · last 1 day (1 task)");
    expect(enCard.textContent).not.toContain("1 days");
    expect(enCard.textContent).not.toContain("1 tasks");
    first.unmount();

    await setLanguage("zh-CN");
    render(
      <CrewAppliedReviewView
        actionError={null}
        feedbackPending={false}
        isReviewStep
        onClose={vi.fn()}
        onFeedback={vi.fn()}
        onUndo={vi.fn()}
        revision={revision}
        undoing={false}
      />,
    );
    const zhCard = screen.getByTestId("crew-review-metrics-card");
    expect(zhCard.textContent).toContain(
      "\u8c03\u6574\u524d \u00b7 \u8fd1 1 \u5929\uff08\u5171 2 \u6b21\u540c\u7c7b\u4efb\u52a1\uff09",
    );
    expect(zhCard.textContent).toContain(
      "\u8c03\u6574\u540e \u00b7 \u8fd1 1 \u5929\uff08\u5171 1 \u6b21\u540c\u7c7b\u4efb\u52a1\uff09",
    );
  });
});
