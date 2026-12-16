import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { CrewAppliedReviewView } from "./crew-applied-review-view";
import type {
  CrewHelperSummary,
  CrewOverview,
  CrewRevisionSummary,
  CrewSuggestion,
} from "./crew-model";
import { CrewOrganizerDialog } from "./crew-organizer-dialog";
import { CrewProactiveCard } from "./crew-proactive-card";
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

function makeBe231Suggestion(
  overrides: Partial<CrewSuggestion> = {},
): CrewSuggestion {
  return {
    base_crew_version: 1,
    bottlenecks: [],
    created_at: "2026-12-13T15:00:00Z",
    evidence_items: [
      {
        evidence_id: "ev-1",
        helper_actor_ids: ["actor-planner", "actor-calendar"],
        kind: "manual_handoff_pattern",
        summary: "3 of 4 recent tasks transferred manually.",
        window_days: 28,
      },
    ],
    expires_at: FUTURE_ISO,
    facts: [
      {
        basis: "observed_fact",
        evidence_ids: ["ev-1"],
        statement:
          "3 of 4 recent tasks involved manual reassignment between Weekend planner and Family calendar.",
      },
    ],
    focus_areas: ["family"],
    headline:
      'Organize group "\u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4" (2 helpers); add Family calendar to "\u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4"; set Weekend planner as entry for "Family handoff workflow" (entry helper only)',
    id: "csug-be231-1",
    matter_key: "family_handoff_workflow",
    operations: [
      {
        after_summary:
          'Set Weekend planner as the entry helper for new "Family handoff workflow" tasks (no role handoff rules configured).',
        before_summary: "No dedicated entry helper yet",
        evidence_ids: ["ev-1"],
        impact_scope:
          'Sets only the entry helper (Weekend planner) for new "Family handoff workflow" tasks; no automatic or direct handoffs, and existing tasks stay unchanged.',
        kind: "upsert_scenario",
        operation_id: "op_family_entry",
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
      },
      {
        after_summary:
          "Organize \u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4 with Weekend planner",
        before_summary: "Ungrouped",
        evidence_ids: ["ev-1"],
        impact_scope: "Legacy group scope",
        kind: "upsert_group",
        operation_id: "op_family_group",
        payload: {
          focus_area: "family",
          group_key: "family_desk",
          group_name: "\u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4",
          member_actor_ids: ["actor-planner"],
          purpose_slot: "ongoing_help",
          template_kind: "life_wheel",
        },
        selectable: true,
        target_kind: "group",
        target_label: "\u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4",
        template_lens: "life_wheel",
      },
      {
        after_summary:
          "Add Family calendar to \u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4",
        before_summary: "Not in group",
        evidence_ids: ["ev-1"],
        impact_scope: "Legacy member scope",
        kind: "assign_group_member",
        operation_id: "op_family_member_cal",
        payload: {
          focus_area: "family",
          group_key: "family_desk",
          group_name: "\u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4",
        },
        selectable: true,
        target_actor_id: "actor-calendar",
        target_kind: "helper",
        target_label: "Family calendar",
        template_lens: "life_wheel",
      },
    ],
    origin: "manual",
    out_of_scope_followups: [],
    recommended_template: "life_wheel",
    stale: false,
    status: "proposed",
    summary:
      'Applies only the effective changes: organize group "\u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4" (2 helpers); add Family calendar to "\u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4"; set Weekend planner as entry for "Family handoff workflow" (entry helper only). Existing tasks and all other helpers stay unchanged.',
    template_lens: "life_wheel",
    unchanged_guarantees: [{ code: "history_preserved" }],
    verdict: "propose",
    warm_note:
      "Stale English pre-edit warm_note referencing Weekend planner and old group.",
    ...overrides,
  };
}

function makeRevision(
  overrides: Partial<CrewRevisionSummary> = {},
): CrewRevisionSummary {
  return {
    applied_at: "2026-12-13T15:10:00Z",
    applied_crew_version: 2,
    applied_operation_ids: ["op_family_entry", "op_family_group"],
    base_crew_version: 1,
    id: "crev-be231-1",
    review: {
      after: {
        comparable_task_count: 0,
        manual_handoff_count: 0,
        reassignment_count: 0,
        repeat_reminder_count: 0,
        window_days: 14,
      },
      before: {
        comparable_task_count: 4,
        manual_handoff_count: 3,
        reassignment_count: 3,
        repeat_reminder_count: 0,
        window_days: 28,
      },
      feedback: [],
      minimum_comparable_tasks: 2,
      readiness: "insufficient_data",
      revision_id: "crev-be231-1",
    },
    summary:
      'Organize group "\u5468\u672b\u534f\u4f5c\u7ec4" (1 helper); set Family calendar as entry for "Family handoff workflow" (entry helper only) (2 changes applied)',
    template_kind: "life_wheel",
    undoable: true,
    warm_note:
      "Stale English pre-edit warm_note referencing Weekend planner and old group.",
    ...overrides,
  };
}

function makeOverview(overrides: Partial<CrewOverview> = {}): CrewOverview {
  return {
    active_suggestion: makeBe231Suggestion(),
    another_me_room_id: "room-am",
    availability: { status: "ready" },
    crew_state_version: 1,
    groups: [],
    helpers: [
      makeHelper({
        actor_id: "actor-planner",
        description: "Weekend schedule planning",
        display_name: "Weekend planner",
      }),
      makeHelper({
        actor_id: "actor-calendar",
        description: "Family calendar coordination",
        display_name: "Family calendar",
      }),
    ],
    preferences: {
      declined_matter_keys: [],
      preferred_templates: ["life_wheel"],
      proactive_enabled: true,
      updated_at: "2026-12-13T15:00:00Z",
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
  let currentOverview = overview;
  return {
    actOnSuggestion: vi.fn(),
    applySuggestion: vi.fn().mockImplementation(async () => {
      const revision = makeRevision();
      // Mirror real TeamHub refetch where applied suggestion is no longer active!
      currentOverview = {
        ...currentOverview,
        active_suggestion: undefined,
        crew_state_version: 2,
        groups: [
          {
            focus_area: "family",
            group_key: "family_desk",
            id: "grp-1",
            member_actor_ids: ["actor-planner"],
            name: "\u5468\u672b\u534f\u4f5c\u7ec4",
            purpose_slot: "ongoing_help",
            revision: 1,
            template_kind: "life_wheel",
            updated_at: "2026-12-13T15:10:00Z",
          },
        ],
        recent_revisions: [revision],
        scenarios: [
          {
            entry_agent_actor_id: "actor-calendar",
            focus_area: "family",
            id: "sc-1",
            name: "Family handoff workflow",
            revision: 1,
            roles: [],
            scenario_key: "family_handoff_workflow",
            single_helper_direct_preserved: true,
            template_kind: "life_wheel",
            updated_at: "2026-12-13T15:10:00Z",
          },
        ],
      };
      return {
        applied_operation_ids: revision.applied_operation_ids,
        crew_state_version: 2,
        groups: currentOverview.groups,
        revision,
        scenarios: currentOverview.scenarios,
        unchanged_guarantees: [{ code: "history_preserved" }],
      };
    }),
    diagnose: vi.fn(),
    dryRun: vi.fn(),
    getOverview: vi.fn().mockImplementation(async () => currentOverview),
    getRevisionReview: vi.fn().mockResolvedValue(makeRevision().review),
    submitRevisionFeedback: vi.fn(),
    undoRevision: vi.fn(),
    updatePreferences: vi.fn(),
    ...overrides,
  };
}

function renderDialog(adapter: CrewApiAdapter, withCard = false) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider
        runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
      >
        {withCard ? (
          <CrewProactiveCard
            accountId="acct-1"
            activeRoomId="room-am"
            adapter={adapter}
            anotherMeRoomId="room-am"
            isDirectRoom
            onOpenOrganizer={vi.fn()}
            tenantId="tenant-1"
          />
        ) : null}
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

describe("CrewOrganizerDialog hero header presentation across preview, confirm, back-to-edit, applied, and review", () => {
  it.each(["zh-CN", "en"] as const)(
    "renders the same structured %s proposal in the room, rehearsal and confirmation",
    async (language) => {
      await setLanguage(language);
      const zh = language === "zh-CN";
      const legacy =
        "Organize group / Applies only the effective changes / asks you before passing to / reports directly to / assists on demand / Existing tasks and all other helpers stay unchanged";
      const suggestion = makeBe231Suggestion({
        dry_run_example: {
          after_steps: [
            { operation_id: "op_family_group", step_label: legacy },
            { step_label: legacy },
            {
              actor_id: "actor-planner",
              handoff_mode: "ask_user_first",
              operation_id: "op_family_role",
              step_label:
                "Planner -> asks you before passing output to Calendar",
            },
          ],
          before_summary: legacy,
          sample_request: "Plan a weekend",
        },
        origin: "proactive",
      });
      const [entry, group] = suggestion.operations;
      suggestion.operations = [
        group!,
        entry!,
        {
          ...entry!,
          kind: "set_scenario_role",
          operation_id: "op_family_role",
          payload: {
            focus_area: "family",
            handoff_mode: "ask_user_first",
            handoff_to_actor_id: "actor-calendar",
            role_kind: "coordinator",
            scenario_key: "family_handoff_workflow",
          },
          target_actor_id: "actor-planner",
          target_kind: "helper",
          target_label: "Weekend planner",
        },
      ];
      const adapter = createAdapter(
        makeOverview({ active_suggestion: suggestion }),
        {
          dryRun: vi.fn().mockResolvedValue({
            after_route: {
              mode: "crew_scenario",
              scenario_key: "family_handoff_workflow",
              scenario_name: "Family handoff workflow",
              steps: [
                {
                  actor_id: "actor-planner",
                  handoff_mode: "ask_user_first",
                  label:
                    "Planner -> asks you before passing output to Calendar",
                },
                {
                  display_name: "Family calendar",
                  handoff_mode: "on_demand",
                  label: "Calendar -> joins on demand to support Planner",
                },
              ],
              summary: legacy,
            },
            before_route: {
              mode: "crew_scenario",
              steps: [
                {
                  display_name: "Planner",
                  handoff_mode: "direct_report",
                  label: legacy,
                },
              ],
              summary: legacy,
            },
            dispatched: false,
            sample_request: "Plan a weekend",
          }),
        },
      );
      renderDialog(adapter, true);
      const card = await screen.findByTestId("crew-proactive-card");
      const hero = await screen.findByTestId("crew-hero-header");
      const groupTitle = zh
        ? zhCN.crew.diffUpsertGroupSummary.replace(
            "{group}",
            group!.payload.group_name!,
          )
        : "Save group “\u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4”";
      const entryText = zh
        ? zhCN.crew.diffUpsertScenarioSummary
            .replace("{scenario}", "Family handoff workflow")
            .replace("{helper}", "Weekend planner")
        : "Set entry helper Weekend planner for “Family handoff workflow”";
      const leaked =
        /Organize group|Applies only the effective changes|asks you before passing|reports directly to|assists on demand|Existing tasks and all other helpers stay unchanged|joins on demand to support/u;
      for (const surface of [card, hero]) {
        expect(surface).toHaveTextContent(groupTitle);
        expect(surface).toHaveTextContent(entryText);
        expect(surface).not.toHaveTextContent(leaked);
      }
      fireEvent.click(screen.getByTestId("crew-dry-run-toggle"));
      const example = screen.getByTestId("crew-dry-run-example");
      const ask = zh
        ? zhCN.crew.diffConstraintNextAskFirst.replace(
            "{recipient}",
            "Family calendar",
          )
        : "Next: Family calendar (asks you first)";
      expect(example).toHaveTextContent(groupTitle);
      expect(example).toHaveTextContent(
        zh ? zhCN.crew.diffFlowLabel : "Suggested path",
      );
      expect(example).toHaveTextContent(ask);
      expect(example).not.toHaveTextContent(leaked);
      fireEvent.click(screen.getByTestId("crew-dry-run-submit"));
      const result = await screen.findByTestId("crew-dry-run-result");
      expect(result).toHaveTextContent(ask);
      expect(result).toHaveTextContent(
        zh ? zhCN.crew.diffFlowGateOnDemand : "On demand",
      );
      expect(result).toHaveTextContent(
        zh ? zhCN.crew.diffFlowGateDirectReport : "Direct report",
      );
      expect(result).not.toHaveTextContent(leaked);
      fireEvent.click(screen.getByTestId("crew-review-selected-button"));
      expect(hero).toHaveTextContent(groupTitle);
      expect(hero).toHaveTextContent(entryText);
      expect(hero).not.toHaveTextContent(leaked);
      expect(screen.getByTestId("crew-confirm-step")).toHaveTextContent(ask);
      expect(screen.getByTestId("crew-confirm-step")).not.toHaveTextContent(
        leaked,
      );
    },
  );

  it.each([{ operations: [] }, { operations: [{ kind: "future_operation" }] }])(
    "does not expose legacy copy for an unsupported proposal %#",
    async ({ operations }) => {
      await setLanguage("zh-CN");
      const suggestion = makeBe231Suggestion({
        operations: operations as unknown as CrewSuggestion["operations"],
      });
      renderDialog(
        createAdapter(makeOverview({ active_suggestion: suggestion })),
        true,
      );
      for (const id of ["crew-proactive-card", "crew-hero-header"]) {
        const surface = await screen.findByTestId(id);
        expect(surface).toHaveTextContent(zhCN.crew.diagnosisInvalidNotice);
        expect(surface).not.toHaveTextContent(/Organize group|Applies only/u);
      }
    },
  );

  it("updates full-dialog hero header in zh-CN on uncheck, entry override, group rename, confirm, back-to-edit, and partial apply without leaking stale names or warm_note while keeping real group member and expandable evidence", async () => {
    await setLanguage("zh-CN");
    const adapter = createAdapter(makeOverview());
    renderDialog(adapter);

    const diffList = await screen.findByTestId("crew-diff-list");

    // 1. Uncheck add Family calendar, override entry -> Family calendar, rename group -> Weekend Collaboration Group
    fireEvent.click(
      diffList.querySelector<HTMLInputElement>(
        '[data-crew-checkbox="op_family_member_cal"]',
      )!,
    );
    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op_family_entry"]',
      )!,
    );
    fireEvent.click(
      within(screen.getByTestId("crew-row-editor-op_family_entry")).getByRole(
        "combobox",
        { name: zhCN.crew.diffAssigneeLabel },
      ),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Family calendar" }),
    );
    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op_family_group"]',
      )!,
    );
    fireEvent.change(
      diffList.querySelector<HTMLInputElement>(
        '[data-crew-group-input="op_family_group"]',
      )!,
      { target: { value: "\u5468\u672b\u534f\u4f5c\u7ec4" } },
    );

    // Preview hero header updates immediately and drops stale pre-edit English headline/summary.
    const previewHero = screen.getByTestId("crew-hero-header");
    expect(previewHero.textContent).toContain("Family calendar");
    expect(previewHero.textContent).toContain("\u5468\u672b\u534f\u4f5c\u7ec4");
    expect(previewHero.textContent).not.toContain(
      "\u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4",
    );
    expect(previewHero.textContent).not.toContain(
      "set Weekend planner as entry",
    );
    expect(previewHero.textContent).not.toContain("add Family calendar to");

    // Real group member Weekend planner is still preserved on the group row!
    expect(
      diffList.querySelector('[data-crew-group-members="op_family_group"]')
        ?.textContent,
    ).toContain("Weekend planner");

    // 2. Enter Confirm step: hero header is concise, localized zh-CN, accurate, and evidence stays expandable!
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    const confirmStep = screen.getByTestId("crew-confirm-step");
    const confirmHero = screen.getByTestId("crew-hero-header");
    expect(confirmHero.textContent).toContain("Family calendar");
    expect(confirmHero.textContent).toContain("\u5468\u672b\u534f\u4f5c\u7ec4");
    expect(confirmHero.textContent).not.toContain(
      "\u5bb6\u5ead\u5468\u8ba1\u5212\u7ec4",
    );
    expect(confirmHero.textContent).not.toContain(
      "set Weekend planner as entry",
    );
    expect(confirmHero.textContent).not.toContain("add Family calendar to");
    expect(confirmHero.textContent).not.toContain(
      "Applies only the effective changes",
    );
    expect(
      confirmStep.querySelector(
        '[data-crew-confirm-group-members="op_family_group"]',
      )?.textContent,
    ).toContain("Weekend planner");

    // Evidence panel remains expandable on Confirm!
    fireEvent.click(screen.getByTestId("crew-evidence-toggle"));
    expect(screen.getByTestId("crew-evidence-panel")).toHaveTextContent(
      "3 of 4 recent tasks involved manual reassignment",
    );
    fireEvent.click(screen.getByTestId("crew-evidence-toggle"));

    // 3. Back to edit -> rename group again to Family Rhythm Group -> re-Confirm updates hero header live!
    fireEvent.click(
      within(confirmStep).getByRole("button", { name: zhCN.crew.backToEdit }),
    );
    const backDiffList = await screen.findByTestId("crew-diff-list");
    fireEvent.click(
      backDiffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op_family_group"]',
      )!,
    );
    fireEvent.change(
      backDiffList.querySelector<HTMLInputElement>(
        '[data-crew-group-input="op_family_group"]',
      )!,
      { target: { value: "\u5bb6\u5ead\u8282\u594f\u7ec4" } },
    );
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    const reconfirmHero = screen.getByTestId("crew-hero-header");
    expect(reconfirmHero.textContent).toContain(
      "\u5bb6\u5ead\u8282\u594f\u7ec4",
    );
    expect(reconfirmHero.textContent).not.toContain(
      "\u5468\u672b\u534f\u4f5c\u7ec4",
    );

    // 4. Apply partially -> even after overview refetches and clears active_suggestion,
    //    Applied hero header must keep localized partial subtitle and NEVER leak stale warm_note!
    fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));
    await screen.findByTestId("crew-applied-review-view");
    await waitFor(() => {
      expect(adapter.getOverview).toHaveBeenCalledTimes(2);
    });
    const appliedHero = screen.getByTestId("crew-hero-header");
    expect(appliedHero.textContent).toContain(zhCN.crew.appliedPartialSubtitle);
    expect(appliedHero.textContent).not.toContain("Stale English pre-edit");
  });

  it("updates full-dialog hero header cleanly in English and preserves no_change_needed and cold_start paths", async () => {
    const adapter = createAdapter(makeOverview());
    const first = renderDialog(adapter);
    const diffList = await screen.findByTestId("crew-diff-list");

    fireEvent.click(
      diffList.querySelector<HTMLInputElement>(
        '[data-crew-checkbox="op_family_member_cal"]',
      )!,
    );
    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op_family_entry"]',
      )!,
    );
    fireEvent.click(
      within(screen.getByTestId("crew-row-editor-op_family_entry")).getByRole(
        "combobox",
        { name: "Helper" },
      ),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Family calendar" }),
    );
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));

    const enConfirmHero = screen.getByTestId("crew-hero-header");
    expect(enConfirmHero.textContent).toContain("2 of 3");
    expect(enConfirmHero.textContent).toContain("Family calendar");
    expect(enConfirmHero.textContent).not.toContain(
      "set Weekend planner as entry",
    );
    expect(enConfirmHero.textContent).not.toContain("add Family calendar to");
    first.unmount();

    // Preserve no_change_needed path
    const noChangeAdapter = createAdapter(
      makeOverview({
        active_suggestion: makeBe231Suggestion({
          headline: "Your helpers already work smoothly.",
          operations: [],
          summary: "No adjustments are needed right now.",
          verdict: "no_change_needed",
        }),
      }),
    );
    const second = renderDialog(noChangeAdapter);
    await screen.findByTestId("crew-no-change-footer");
    expect(screen.getByTestId("crew-hero-header").textContent).toContain(
      "This setup is working smoothly. Keeping it as is.",
    );
    second.unmount();

    // Preserve cold_start / needs_input (no evidence) path
    const coldStartAdapter = createAdapter(
      makeOverview({
        active_suggestion: makeBe231Suggestion({
          clarifying_question: "Which weekly routine feels busiest right now?",
          evidence_items: [],
          facts: [],
          headline: "Start with one routine",
          operations: [],
          summary:
            "Share one goal so Another Me can suggest a calm starting point.",
          verdict: "needs_input",
        }),
      }),
    );
    const third = renderDialog(coldStartAdapter);
    await screen.findByTestId("crew-cold-start-view");
    expect(screen.getByTestId("crew-hero-header").textContent).toContain(
      "Which weekly routine feels busiest right now?",
    );
    third.unmount();
  });

  it("suppresses stale warm_note on full-selection overridden apply and keeps reopened review header localized in zh-CN and en", async () => {
    await setLanguage("zh-CN");
    const singleOpSuggestion = makeBe231Suggestion({
      operations: [makeBe231Suggestion().operations[0]!],
    });
    const singleRevision = makeRevision({
      applied_operation_ids: ["op_family_entry"],
      summary:
        'Set Family calendar as entry for "Family handoff workflow" (entry helper only) (1 change applied)',
    });
    const adapter = createAdapter(
      makeOverview({ active_suggestion: singleOpSuggestion }),
      {
        applySuggestion: vi.fn().mockResolvedValue({
          applied_operation_ids: ["op_family_entry"],
          crew_state_version: 2,
          groups: [],
          revision: singleRevision,
          scenarios: [],
          unchanged_guarantees: [{ code: "history_preserved" }],
        }),
        getOverview: vi
          .fn()
          .mockResolvedValueOnce(
            makeOverview({ active_suggestion: singleOpSuggestion }),
          )
          .mockResolvedValue(
            makeOverview({
              active_suggestion: undefined,
              crew_state_version: 2,
              recent_revisions: [singleRevision],
            }),
          ),
      },
    );

    const first = renderDialog(adapter);
    const diffList = await screen.findByTestId("crew-diff-list");
    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op_family_entry"]',
      )!,
    );
    fireEvent.click(
      within(screen.getByTestId("crew-row-editor-op_family_entry")).getByRole(
        "combobox",
        { name: zhCN.crew.diffAssigneeLabel },
      ),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Family calendar" }),
    );
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));

    await screen.findByTestId("crew-applied-review-view");
    await waitFor(() => {
      expect(adapter.getOverview).toHaveBeenCalledTimes(2);
    });
    const appliedHero = screen.getByTestId("crew-hero-header");
    expect(appliedHero.textContent).toContain(
      zhCN.crew.appliedCustomizedSubtitle,
    );
    expect(appliedHero.textContent).not.toContain("Stale English pre-edit");
    first.unmount();

    // Reopened review step in zh-CN shows localized review hero description without duplicating English receipt
    const reviewAdapter = createAdapter(
      makeOverview({
        active_suggestion: undefined,
        recent_revisions: [makeRevision()],
      }),
    );
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const second = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
        >
          <CrewOrganizerDialog
            accountId="acct-1"
            adapter={reviewAdapter}
            anotherMeActorId="actor-am"
            intent={{
              entry: "manual",
              initialStep: "review",
              revisionId: "crev-be231-1",
            }}
            onClose={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    await screen.findByTestId("crew-applied-review-view");
    const reviewHero = screen.getByTestId("crew-hero-header");
    expect(reviewHero.textContent).toContain(zhCN.crew.reviewTitle);
    expect(reviewHero.textContent).toContain(
      zhCN.crew.reviewHeroDescription.other.replace("{count}", "2"),
    );
    expect(reviewHero.textContent).not.toContain("Organize group");
    const reviewView = screen.getByTestId("crew-applied-review-view");
    expect(reviewView.textContent).not.toContain("Organize group");
    expect(reviewView.textContent).toContain(zhCN.crew.templateLifeWheel);
    const originalToggle = screen.getByTestId(
      "crew-revision-original-record-toggle",
    );
    expect(originalToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(originalToggle);
    expect(originalToggle).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByTestId("crew-revision-original-record").textContent,
    ).toContain("\u5468\u672b\u534f\u4f5c\u7ec4");
    second.unmount();
  });

  it("localizes reloaded revision summary from structured fields in zh-CN and en with accessible original-record disclosure, revision-switch reset, and appliedSummaryItems priority", async () => {
    // 1. Exact role4 zh-CN reload scenario: single role for XiaoXia under expert_panel
    await setLanguage("zh-CN");
    const role4Revision = makeRevision({
      applied_at: "2026-12-13T15:40:00Z",
      applied_operation_ids: ["op_exp_role"],
      id: "crev-role4",
      summary:
        '\u5c0f\u590f asks you first in "Weekend Outing" (1 change applied)',
      template_kind: "expert_panel",
    });

    const zhRender = render(
      <CrewAppliedReviewView
        actionError={null}
        feedbackPending={false}
        isReviewStep
        onClose={vi.fn()}
        onFeedback={vi.fn()}
        onUndo={vi.fn()}
        revision={role4Revision}
        undoing={false}
      />,
    );

    const zhSummary = screen.getByTestId("crew-revision-structured-summary");
    expect(zhSummary.textContent).toContain(zhCN.crew.templateExpertPanel);
    expect(zhSummary.textContent).toContain("1");
    expect(
      screen.getByTestId("crew-applied-review-view").textContent,
    ).not.toContain("asks you first");
    expect(screen.queryByTestId("crew-revision-original-record")).toBeNull();

    const zhToggle = screen.getByTestId("crew-revision-original-record-toggle");
    expect(zhToggle).toHaveAttribute("aria-expanded", "false");
    expect(zhToggle).not.toHaveAttribute("data-voice-close");
    expect(zhToggle).toHaveAttribute("type", "button");
    const controlsId = zhToggle.getAttribute("aria-controls");
    expect(controlsId).toBeTruthy();
    fireEvent.click(zhToggle);
    expect(zhToggle).toHaveAttribute("aria-expanded", "true");
    expect(zhToggle).toHaveAttribute("data-voice-close", "");
    const zhOriginal = screen.getByTestId("crew-revision-original-record");
    expect(zhOriginal).toHaveAttribute("id", controlsId!);
    expect(zhOriginal.textContent).toContain(
      '\u5c0f\u590f asks you first in "Weekend Outing" (1 change applied)',
    );
    fireEvent.click(zhToggle);
    expect(zhToggle).toHaveAttribute("aria-expanded", "false");
    expect(zhToggle).not.toHaveAttribute("data-voice-close");
    expect(screen.queryByTestId("crew-revision-original-record")).toBeNull();
    fireEvent.click(zhToggle);
    expect(zhToggle).toHaveAttribute("aria-expanded", "true");
    expect(zhToggle).toHaveAttribute("data-voice-close", "");

    // Switching to another revision resets the disclosure to collapsed automatically.
    const nextRevision = makeRevision({
      applied_operation_ids: ["op_1", "op_2"],
      id: "crev-next",
      summary: 'Organize group "Home" (2 changes applied)',
      template_kind: "by_purpose",
      undone_at: "2026-12-13T15:45:00Z",
    });
    zhRender.rerender(
      <CrewAppliedReviewView
        actionError={null}
        feedbackPending={false}
        isReviewStep
        onClose={vi.fn()}
        onFeedback={vi.fn()}
        onUndo={vi.fn()}
        revision={nextRevision}
        undoing={false}
      />,
    );
    const resetToggle = screen.getByTestId(
      "crew-revision-original-record-toggle",
    );
    expect(resetToggle).toHaveAttribute("aria-expanded", "false");
    expect(resetToggle).not.toHaveAttribute("data-voice-close");
    expect(screen.queryByTestId("crew-revision-original-record")).toBeNull();
    expect(
      screen.getByTestId("crew-revision-structured-summary").textContent,
    ).toContain(zhCN.crew.templateByPurpose);
    expect(
      screen.getByTestId("crew-applied-review-view").textContent,
    ).toContain(zhCN.crew.revisionUndoneBadge);
    zhRender.unmount();

    // 2. English singular/plural ("1 change" vs "2 changes") and original record toggle
    resetLanguageForTest();
    const enRender = render(
      <CrewAppliedReviewView
        actionError={null}
        feedbackPending={false}
        isReviewStep
        onClose={vi.fn()}
        onFeedback={vi.fn()}
        onUndo={vi.fn()}
        revision={role4Revision}
        undoing={false}
      />,
    );
    expect(
      screen.getByTestId("crew-revision-structured-summary").textContent,
    ).toContain("Applied 1 change using");
    expect(
      screen.getByTestId("crew-revision-structured-summary").textContent,
    ).toContain("Specialist team");
    expect(
      screen.getByTestId("crew-revision-structured-summary").textContent,
    ).not.toContain("1 changes");

    enRender.rerender(
      <CrewAppliedReviewView
        actionError={null}
        feedbackPending={false}
        isReviewStep
        onClose={vi.fn()}
        onFeedback={vi.fn()}
        onUndo={vi.fn()}
        revision={nextRevision}
        undoing={false}
      />,
    );
    expect(
      screen.getByTestId("crew-revision-structured-summary").textContent,
    ).toContain("Applied 2 changes using");
    expect(
      screen.getByTestId("crew-revision-structured-summary").textContent,
    ).toContain("By purpose");
    enRender.unmount();

    // 3. In-session appliedSummaryItems continue to take priority over historical fallback!
    render(
      <CrewAppliedReviewView
        actionError={null}
        appliedSummaryItems={[
          {
            afterSummary: 'Assign \u5c0f\u590f in "Weekend Outing"',
            id: "op_exp_role",
            impactScope: "Applies only to new Weekend Outing tasks",
            targetLabel: "\u5c0f\u590f",
          },
        ]}
        feedbackPending={false}
        isReviewStep={false}
        onClose={vi.fn()}
        onFeedback={vi.fn()}
        onUndo={vi.fn()}
        revision={role4Revision}
        undoing={false}
      />,
    );
    expect(
      screen.getByTestId("crew-applied-review-view").textContent,
    ).toContain('Assign \u5c0f\u590f in "Weekend Outing"');
    expect(screen.queryByTestId("crew-revision-structured-summary")).toBeNull();
    expect(
      screen.queryByTestId("crew-revision-original-record-toggle"),
    ).toBeNull();
  });
});
