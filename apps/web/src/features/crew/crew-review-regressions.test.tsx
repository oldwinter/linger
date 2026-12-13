import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TeamHubError,
  TeamHubTransportError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { DEFAULT_DIRECT_REPORT_CONTENT_SCOPE } from "./crew-effective-plan";
import type {
  CrewDryRunResponse,
  CrewOverview,
  CrewRevisionSummary,
  CrewSuggestion,
} from "./crew-model";
import { CrewOrganizerDialog } from "./crew-organizer-dialog";
import type { CrewApiAdapter } from "./crew-transport";

const FUTURE_ISO = "2099-01-01T00:00:00Z";
const PAST_ISO = "2020-01-01T00:00:00Z";

afterEach(() => {
  resetLanguageForTest();
});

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
        statement: "3 of 4 weekly tasks had manual handoffs.",
      },
    ],
    headline: "Streamline weekly handoffs.",
    id: "csug-reg-1",
    matter_key: "scenario:outing:manual_handoff",
    operations: [
      {
        after_summary: "Assign Kai to Weekend Outing",
        before_summary: "Manual",
        evidence_ids: ["ev-1"],
        impact_scope: "Weekend Outing only",
        kind: "set_scenario_role",
        operation_id: "op-role-kai",
        payload: {
          handoff_mode: "ask_user_first",
          responsibility: "\u6574\u7406\u6bcf\u5468\u51fa\u884c\u8d44\u6599",
          role_kind: "specialist",
          scenario_key: "outing",
          scenario_name: "\u5468\u672b\u6d3b\u52a8",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-kai",
        target_kind: "helper",
        target_label: "Kai",
        template_lens: "expert_panel",
      },
    ],
    origin: "manual",
    out_of_scope_followups: [],
    recommended_template: "expert_panel",
    stale: false,
    status: "proposed",
    summary: "Observed repeated handoffs in recent tasks.",
    template_lens: "expert_panel",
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
    applied_operation_ids: ["op-role-kai"],
    base_crew_version: 2,
    id: "crev-reg-1",
    review: {
      after: {
        comparable_task_count: 2,
        manual_handoff_count: 0,
        reassignment_count: 0,
        repeat_reminder_count: 0,
        window_days: 14,
      },
      before: {
        comparable_task_count: 4,
        manual_handoff_count: 3,
        reassignment_count: 0,
        repeat_reminder_count: 0,
        window_days: 28,
      },
      feedback: [],
      minimum_comparable_tasks: 2,
      readiness: "ready",
      revision_id: "crev-reg-1",
    },
    summary: "Updated Weekend Outing roles",
    template_kind: "expert_panel",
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
      {
        actor_id: "actor-kai",
        description: "Travel notes helper",
        display_name: "Kai",
        eligible_for_crew: true,
        group_ids: [],
        scenario_ids: [],
        status: "active",
      },
      {
        actor_id: "actor-mina",
        description: "Planning coordinator",
        display_name: "Mina",
        eligible_for_crew: true,
        group_ids: [],
        scenario_ids: [],
        status: "active",
      },
      {
        actor_id: "actor-sora",
        description: "Checklist reviewer",
        display_name: "Sora",
        eligible_for_crew: true,
        group_ids: [],
        scenario_ids: ["sc-outing"],
        status: "active",
      },
      {
        actor_id: "actor-liam",
        description: "Unrelated general helper",
        display_name: "Liam",
        eligible_for_crew: true,
        group_ids: [],
        scenario_ids: [],
        status: "active",
      },
    ],
    preferences: {
      declined_matter_keys: [],
      preferred_templates: ["expert_panel"],
      proactive_enabled: true,
      updated_at: "2026-12-13T08:00:00Z",
    },
    recent_revisions: [],
    recent_suggestions: [],
    scenarios: [
      {
        entry_agent_actor_id: "actor-mina",
        id: "sc-outing",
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
    ],
    templates: [],
    ...overrides,
  };
}

function createAdapter(
  overrides: Partial<CrewApiAdapter> = {},
): CrewApiAdapter {
  const overview = makeOverview();
  return {
    actOnSuggestion: vi.fn().mockResolvedValue({
      preferences: overview.preferences,
      suggestion: makeSuggestion({ status: "snoozed" }),
    }),
    applySuggestion: vi.fn().mockResolvedValue({
      applied_operation_ids: ["op-role-kai"],
      crew_state_version: 3,
      groups: [],
      revision: makeRevision(),
      scenarios: overview.scenarios,
      unchanged_guarantees: [{ code: "history_preserved" }],
    }),
    diagnose: vi.fn().mockResolvedValue({
      crew_state_version: 2,
      suggestion: makeSuggestion(),
    }),
    dryRun: vi.fn().mockResolvedValue({
      after_route: {
        mode: "crew_scenario",
        scenario_key: "outing",
        scenario_name: "\u5468\u672b\u6d3b\u52a8",
        steps: [
          {
            actor_id: "actor-kai",
            direct_report_disclosure: {
              content_scope: DEFAULT_DIRECT_REPORT_CONTENT_SCOPE,
              recipient_actor_id: "actor-sora",
              recipient_display_name: "Sora",
              sender_actor_id: "actor-kai",
              sender_display_name: "Kai",
            },
            display_name: "Kai",
            handoff_mode: "direct_report",
            label: "Kai prepares notes and hands off to Sora",
            role_kind: "specialist",
          },
        ],
        summary: "Routes Weekend Outing to Kai then Sora.",
      },
      before_route: {
        mode: "manual_handoff",
        steps: [{ label: "Manual forwarding" }],
        summary: "Manual forwarding.",
      },
      dispatched: false,
      sample_request: "Plan this Saturday outing",
      single_helper_direct_preserved: true,
      unchanged_guarantees: [{ code: "history_preserved" }],
    } satisfies CrewDryRunResponse),
    getOverview: vi.fn().mockResolvedValue(overview),
    getRevisionReview: vi.fn().mockResolvedValue(makeRevision().review),
    submitRevisionFeedback: vi.fn(),
    undoRevision: vi.fn(),
    updatePreferences: vi.fn(),
    ...overrides,
  };
}

function renderDialog(
  adapter: CrewApiAdapter,
  props: Partial<React.ComponentProps<typeof CrewOrganizerDialog>> = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return {
    queryClient,
    ...render(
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
            {...props}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

describe("CrewOrganizerDialog review regressions", () => {
  it("shows layered data-scope disclosure BEFORE starting manual diagnosis and honors zh-CN wording accurately", async () => {
    await setLanguage("zh-CN");
    const diagnose = vi.fn().mockResolvedValue({
      crew_state_version: 2,
      suggestion: makeSuggestion(),
    });
    const adapter = createAdapter({
      diagnose,
      getOverview: vi
        .fn()
        .mockResolvedValue(makeOverview({ active_suggestion: undefined })),
    });

    renderDialog(adapter, { intent: { entry: "manual" } });

    expect(
      await screen.findByTestId("crew-pre-diagnose-panel"),
    ).toBeInTheDocument();
    expect(diagnose).not.toHaveBeenCalled();

    const notice = screen.getByTestId("crew-data-scope-notice-diagnose");
    expect(notice).toHaveTextContent(
      zhCN.crewProactive.dataScopeSummaryDiagnose,
    );

    fireEvent.click(screen.getByTestId("crew-data-scope-toggle-diagnose"));
    const details = screen.getByTestId("crew-data-scope-details-diagnose");
    expect(details).toHaveTextContent(zhCN.crewProactive.dataScopeDetailSent);
    expect(details).toHaveTextContent(
      zhCN.crewProactive.dataScopeDetailNotScanned,
    );
    expect(details).toHaveTextContent(
      zhCN.crewProactive.dataScopeDetailModelRetention,
    );

    fireEvent.click(screen.getByTestId("crew-start-diagnose-button"));
    await waitFor(() => {
      expect(diagnose).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps Preview, Dry-run, and Confirm direct_report disclosure localized, separates responsibility from delivery scope, and blocks missing payload recipients", async () => {
    await setLanguage("zh-CN");
    const adapter = createAdapter();
    renderDialog(adapter);

    const diffList = await screen.findByTestId("crew-diff-list");
    const expectedSender = zhCN.crew.diffDirectReportSender.replace(
      "{name}",
      "Kai",
    );
    const expectedRecipient = zhCN.crew.diffDirectReportRecipient.replace(
      "{name}",
      "Sora",
    );
    const expectedResponsibility =
      zhCN.crew.diffDirectReportResponsibility.replace(
        "{responsibility}",
        "\u6574\u7406\u6bcf\u5468\u51fa\u884c\u8d44\u6599",
      );
    const expectedScope = zhCN.crew.diffDirectReportScope.replace(
      "{scope}",
      zhCN.crew.diffDirectReportDefaultScope,
    );

    // Switch ask_user_first -> direct_report, verify missing recipient blocks until Sora is picked.
    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-role-kai"]',
      )!,
    );
    const editor = screen.getByTestId("crew-row-editor-op-role-kai");
    fireEvent.click(
      within(editor).getByRole("combobox", {
        name: zhCN.crew.handoffModeLabel,
      }),
    );
    fireEvent.click(
      await screen.findByRole("option", {
        name: zhCN.crew.handoffDirectReport,
      }),
    );
    expect(screen.getByTestId("crew-plan-blocking-guard")).toBeInTheDocument();
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();

    fireEvent.click(
      within(editor).getByRole("combobox", {
        name: zhCN.crew.diffHandoffTargetLabel,
      }),
    );
    // Non-participant Liam is disabled in direct_report recipient selector; participant Sora is enabled.
    const liamOption = await screen.findByRole("option", { name: "Liam" });
    expect(liamOption).toBeDisabled();
    fireEvent.click(await screen.findByRole("option", { name: "Sora" }));
    expect(screen.queryByTestId("crew-plan-blocking-guard")).toBeNull();

    const previewDisclosure = diffList.querySelector(
      '[data-crew-direct-report="op-role-kai"]',
    )!;
    expect(previewDisclosure).toHaveTextContent(expectedSender);
    expect(previewDisclosure).toHaveTextContent(expectedRecipient);
    expect(
      previewDisclosure.querySelector(
        '[data-crew-direct-report-responsibility="op-role-kai"]',
      ),
    ).toHaveTextContent(expectedResponsibility);
    expect(
      previewDisclosure.querySelector(
        '[data-crew-direct-report-scope="op-role-kai"]',
      ),
    ).toHaveTextContent(expectedScope);

    // Dry-run renders CrewRouteStep.direct_report_disclosure with matching localized scope.
    fireEvent.click(screen.getByTestId("crew-dry-run-toggle"));
    fireEvent.change(screen.getByTestId("crew-dry-run-input"), {
      target: { value: "\u5b89\u6392\u5468\u516d\u51fa\u6e38" },
    });
    fireEvent.click(screen.getByTestId("crew-dry-run-submit"));
    const dryRunResult = await screen.findByTestId("crew-dry-run-result");
    const dryRunDisclosure = dryRunResult.querySelector(
      '[data-crew-dry-run-direct-report="after"]',
    )!;
    expect(dryRunDisclosure).toHaveTextContent(expectedSender);
    expect(dryRunDisclosure).toHaveTextContent(expectedRecipient);
    expect(dryRunDisclosure).toHaveTextContent(expectedScope);

    // Confirm screen displays exact same sender, recipient, responsibility, and bounded scope.
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    const confirmStep = screen.getByTestId("crew-confirm-step");
    const confirmDisclosure = confirmStep.querySelector(
      '[data-crew-confirm-direct-report="op-role-kai"]',
    )!;
    expect(confirmDisclosure).toHaveTextContent(expectedSender);
    expect(confirmDisclosure).toHaveTextContent(expectedRecipient);
    expect(
      confirmDisclosure.querySelector(
        '[data-crew-confirm-direct-report-responsibility="op-role-kai"]',
      ),
    ).toHaveTextContent(expectedResponsibility);
    expect(
      confirmDisclosure.querySelector(
        '[data-crew-confirm-direct-report-scope="op-role-kai"]',
      ),
    ).toHaveTextContent(expectedScope);
  });

  it("blocks disclosure-only direct_report missing payload.handoff_to_actor_id and blocks indistinguishable duplicates while allowing distinguishable ones", async () => {
    const adapter = createAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            operations: [
              {
                after_summary: "A".repeat(240),
                before_summary: "Manual",
                direct_report_disclosure: {
                  content_scope: DEFAULT_DIRECT_REPORT_CONTENT_SCOPE,
                  recipient_actor_id: "actor-mina",
                  recipient_display_name: "Mina",
                  sender_actor_id: "actor-cafe-1",
                  sender_display_name: "Caf\u00e9",
                },
                evidence_ids: ["ev-1"],
                impact_scope: "Outing",
                kind: "set_scenario_role",
                operation_id: "op-stale-disclosure",
                payload: {
                  handoff_mode: "direct_report",
                  responsibility: "Prepare checklist",
                  role_kind: "specialist",
                  scenario_key: "outing",
                  scenario_name: "\u5468\u672b\u6d3b\u52a8",
                },
                selectable: true,
                target_actor_id: "actor-cafe-1",
                target_kind: "helper",
                target_label: "Caf\u00e9",
                template_lens: "expert_panel",
              },
            ],
          }),
          helpers: [
            {
              actor_id: "actor-cafe-1",
              description: "\u5bb6\u5ead\u65e5\u5386",
              display_name: "Caf\u00e9",
              eligible_for_crew: true,
              group_ids: [],
              scenario_ids: [],
              status: "active",
            },
            {
              actor_id: "actor-cafe-2",
              description: "\u5bb6\u5ead\u65e5\u5386",
              display_name: "Cafe\u0301",
              eligible_for_crew: true,
              group_ids: [],
              scenario_ids: [],
              status: "active",
            },
            {
              actor_id: "actor-home-kitchen",
              description: "\u53a8\u623f",
              display_name: "\u5bb6\u5ead\u52a9\u624b",
              eligible_for_crew: true,
              group_ids: [],
              scenario_ids: [],
              status: "active",
            },
            {
              actor_id: "actor-home-living",
              description: "\u5ba2\u5385",
              display_name: "\u5bb6\u5ead\u52a9\u624b",
              eligible_for_crew: true,
              group_ids: [],
              scenario_ids: ["sc-outing"],
              status: "active",
            },
          ],
          scenarios: [
            {
              entry_agent_actor_id: "actor-home-living",
              id: "sc-outing",
              name: "\u5468\u672b\u6d3b\u52a8",
              revision: 1,
              roles: [],
              scenario_key: "outing",
              single_helper_direct_preserved: true,
              template_kind: "expert_panel",
              updated_at: "2026-12-13T08:00:00Z",
            },
          ],
        }),
      ),
    });

    renderDialog(adapter);
    const diffList = await screen.findByTestId("crew-diff-list");

    // Both ambiguous_helper_name and missing_direct_report_recipient block confirmation; no raw actor IDs leak.
    expect(
      diffList.querySelector('[data-crew-row-issue="ambiguous_helper_name"]'),
    ).toBeInTheDocument();
    expect(
      diffList.querySelector(
        '[data-crew-row-issue="missing_direct_report_recipient"]',
      ),
    ).toBeInTheDocument();
    expect(diffList.textContent).not.toContain("actor-cafe-1");
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();

    // Opening editor disables identical Cafe helpers while allowing distinguishable kitchen/living helpers.
    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-stale-disclosure"]',
      )!,
    );
    const editor = screen.getByTestId("crew-row-editor-op-stale-disclosure");
    fireEvent.click(within(editor).getByRole("combobox", { name: "Helper" }));
    const kitchenOption = await screen.findByRole("option", {
      name: "\u5bb6\u5ead\u52a9\u624b \u00b7 \u53a8\u623f",
    });
    expect(kitchenOption).toBeEnabled();
    const cafeOptions = screen.getAllByRole("option", {
      name: "Caf\u00e9 \u00b7 \u5bb6\u5ead\u65e5\u5386",
    });
    expect(cafeOptions.every((el) => (el as HTMLButtonElement).disabled)).toBe(
      true,
    );
    fireEvent.click(kitchenOption);

    fireEvent.click(
      within(editor).getByRole("combobox", { name: "Handoff target" }),
    );
    const livingOption = await screen.findByRole("option", {
      name: "\u5bb6\u5ead\u52a9\u624b \u00b7 \u5ba2\u5385",
    });
    fireEvent.click(livingOption);

    expect(screen.queryByTestId("crew-plan-blocking-guard")).toBeNull();
    expect(screen.getByTestId("crew-review-selected-button")).toBeEnabled();
  });

  it("blocks unchecked parent creations without auto-reselecting and blocks B3 untagged/other-area targets under life_wheel", async () => {
    const adapter = createAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            focus_areas: ["family"],
            operations: [
              {
                after_summary: "Create group Family Desk",
                before_summary: "None",
                evidence_ids: ["ev-1"],
                impact_scope: "Family",
                kind: "upsert_group",
                operation_id: "op-new-group",
                payload: {
                  focus_area: "family",
                  group_key: "family_desk",
                  group_name: "Family Desk",
                  purpose_slot: "scenario_entry",
                  template_kind: "life_wheel",
                },
                selectable: true,
                target_kind: "group",
                target_label: "Family Desk",
                template_lens: "life_wheel",
              },
              {
                after_summary: "Add Kai to Family Desk",
                before_summary: "None",
                evidence_ids: ["ev-1"],
                impact_scope: "Family",
                kind: "assign_group_member",
                operation_id: "op-add-member",
                payload: {
                  focus_area: "family",
                  group_key: "family_desk",
                  group_name: "Family Desk",
                },
                selectable: true,
                target_actor_id: "actor-kai",
                target_kind: "helper",
                target_label: "Kai",
                template_lens: "life_wheel",
              },
              {
                after_summary: "Add Mina to untagged General Experts",
                before_summary: "None",
                evidence_ids: ["ev-1"],
                impact_scope: "General Experts",
                kind: "assign_group_member",
                operation_id: "op-untagged-b3",
                payload: {
                  focus_area: "family",
                  group_key: "general_experts",
                  group_name: "General Experts",
                },
                selectable: true,
                target_actor_id: "actor-mina",
                target_kind: "helper",
                target_label: "Mina",
                template_lens: "life_wheel",
              },
            ],
            recommended_template: "life_wheel",
            template_lens: "life_wheel",
          }),
          groups: [
            {
              group_key: "general_experts",
              id: "grp-untagged",
              member_actor_ids: [],
              name: "General Experts",
              purpose_slot: "scenario_entry",
              revision: 1,
              template_kind: "expert_panel",
              updated_at: "2026-12-13T08:00:00Z",
            },
          ],
          scenarios: [],
        }),
      ),
    });

    renderDialog(adapter);
    const diffList = await screen.findByTestId("crew-diff-list");

    // B3 untagged existing group under family filter blocks immediately.
    expect(
      diffList.querySelector(
        '[data-crew-row-issue="focus_area_scope_mismatch"]',
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();

    // Uncheck the B3 out-of-scope row -> remaining valid family group + member unblock.
    fireEvent.click(
      diffList.querySelector<HTMLInputElement>(
        '[data-crew-checkbox="op-untagged-b3"]',
      )!,
    );
    expect(screen.getByTestId("crew-review-selected-button")).toBeEnabled();

    // Uncheck parent upsert_group while child assign_group_member stays checked -> blocks WITHOUT rechecking parent!
    const parentCheckbox = diffList.querySelector<HTMLInputElement>(
      '[data-crew-checkbox="op-new-group"]',
    )!;
    fireEvent.click(parentCheckbox);
    expect(parentCheckbox).not.toBeChecked();
    expect(
      diffList.querySelector('[data-crew-row-issue="missing_parent_group"]'),
    ).toBeInTheDocument();
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();
  });

  it("handles B1 stale snoozed suggestions, N6 CREW_REVISION_ALREADY_UNDONE, and N1 archived helper cleanup & scenario warning", async () => {
    // 1. B1: Snoozed suggestion with stale base_crew_version blocks Reopen and offers Recalculate.
    const staleSnoozedAdapter = createAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            base_crew_version: 1,
            expires_at: PAST_ISO,
            status: "snoozed",
          }),
          crew_state_version: 2,
        }),
      ),
    });
    const first = renderDialog(staleSnoozedAdapter);
    expect(
      await screen.findByTestId("crew-reopen-refresh-button"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("crew-reopen-button")).toBeNull();
    first.unmount();

    // 2. N6: CREW_REVISION_ALREADY_UNDONE shows truthful message and removes undo button.
    const undoAlreadyAdapter = createAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: undefined,
          recent_revisions: [makeRevision()],
        }),
      ),
      undoRevision: vi.fn().mockRejectedValue(
        new TeamHubError({
          code: "CREW_REVISION_ALREADY_UNDONE",
          message: "Already undone",
          status: 409,
        }),
      ),
    });
    const second = renderDialog(undoAlreadyAdapter, {
      intent: {
        entry: "manual",
        initialStep: "review",
        revisionId: "crev-reg-1",
      },
    });
    fireEvent.click(await screen.findByTestId("crew-undo-button"));
    expect(await screen.findByTestId("crew-applied-error")).toHaveTextContent(
      "This adjustment was already undone.",
    );
    expect(screen.queryByTestId("crew-undo-button")).toBeNull();
    second.unmount();

    // 3. N1: Archived helper removal is selectable with cleanup badge, and persisted scenario flags archived helper.
    const archivedAdapter = createAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            operations: [
              {
                after_summary: "Remove archived Old Helper",
                before_summary: "Old Helper assigned",
                evidence_ids: ["ev-1"],
                impact_scope: "Outing",
                kind: "remove_scenario_role",
                operation_id: "op-cleanup-old",
                payload: {
                  scenario_key: "outing",
                  scenario_name: "\u5468\u672b\u6d3b\u52a8",
                },
                selectable: true,
                target_actor_id: "actor-old",
                target_kind: "helper",
                target_label: "Old Helper",
                template_lens: "expert_panel",
              },
            ],
          }),
          helpers: [
            ...makeOverview().helpers,
            {
              actor_id: "actor-old",
              description: "Archived",
              display_name: "Old Helper",
              eligible_for_crew: false,
              group_ids: [],
              scenario_ids: ["sc-outing"],
              status: "archived",
            },
          ],
          scenarios: [
            {
              entry_agent_actor_id: "actor-mina",
              id: "sc-outing",
              name: "\u5468\u672b\u6d3b\u52a8",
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
              scenario_key: "outing",
              single_helper_direct_preserved: true,
              template_kind: "expert_panel",
              updated_at: "2026-12-13T08:00:00Z",
            },
          ],
        }),
      ),
    });
    renderDialog(archivedAdapter);
    const diffList = await screen.findByTestId("crew-diff-list");
    expect(
      diffList.querySelector('[data-crew-archived-cleanup="op-cleanup-old"]'),
    ).toBeInTheDocument();
    expect(
      diffList.querySelector<HTMLInputElement>(
        '[data-crew-checkbox="op-cleanup-old"]',
      ),
    ).toBeChecked();
    expect(screen.getByTestId("crew-review-selected-button")).toBeEnabled();
    expect(
      document.querySelector(
        '[data-crew-scenario-archived-warning="sc-outing"]',
      ),
    ).toBeInTheDocument();
  });

  it("isolates late-settling dryRun and diagnose responses across same-scope supersession, A->B->A bounce, and unmount", async () => {
    let resolveDryRun: ((value: CrewDryRunResponse) => void) | undefined;
    let rejectDiagnose: ((reason: unknown) => void) | undefined;
    const adapter = createAdapter({
      diagnose: vi.fn(
        () =>
          new Promise((_, reject) => {
            rejectDiagnose = reject;
          }),
      ) as unknown as CrewApiAdapter["diagnose"],
      dryRun: vi.fn(
        () =>
          new Promise<CrewDryRunResponse>((resolve) => {
            resolveDryRun = resolve;
          }),
      ),
    });

    const { unmount } = renderDialog(adapter);
    await screen.findByTestId("crew-diff-list");

    // Same-scope supersession: dryRun starts, then user clicks Not now (snooze); late dryRun resolve must be dropped.
    fireEvent.click(screen.getByTestId("crew-dry-run-toggle"));
    fireEvent.change(screen.getByTestId("crew-dry-run-input"), {
      target: { value: "Plan outing" },
    });
    fireEvent.click(screen.getByTestId("crew-dry-run-submit"));
    fireEvent.click(screen.getByTestId("crew-dialog-snooze"));
    expect(await screen.findByTestId("crew-paused-footer")).toBeInTheDocument();

    await act(async () => {
      resolveDryRun?.({
        after_route: { mode: "manual_handoff", steps: [], summary: "Stale" },
        before_route: { mode: "manual_handoff", steps: [], summary: "Stale" },
        dispatched: false,
        sample_request: "Plan outing",
        single_helper_direct_preserved: true,
        unchanged_guarantees: [],
      });
    });
    expect(screen.getByTestId("crew-paused-footer")).toBeInTheDocument();
    expect(screen.queryByTestId("crew-dry-run-result")).toBeNull();
    unmount();

    // Cross-scope A -> B -> A bounce + unmount: start diagnose on acct-1, bounce to acct-2 and back, reject late -> no error leak.
    const bounceAdapter = createAdapter({
      diagnose: adapter.diagnose,
      getOverview: vi
        .fn()
        .mockResolvedValue(makeOverview({ active_suggestion: undefined })),
    });
    const bounce = renderDialog(bounceAdapter);
    const startBtn = await screen.findByTestId("crew-start-diagnose-button");
    fireEvent.click(startBtn);

    bounce.rerender(
      <QueryClientProvider client={bounce.queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
        >
          <CrewOrganizerDialog
            accountId="acct-2"
            adapter={bounceAdapter}
            intent={{ entry: "manual" }}
            onClose={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );
    bounce.rerender(
      <QueryClientProvider client={bounce.queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
        >
          <CrewOrganizerDialog
            accountId="acct-1"
            adapter={bounceAdapter}
            intent={{ entry: "manual" }}
            onClose={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      rejectDiagnose?.(new TeamHubTransportError("Stale diagnose error"));
    });
    expect(screen.queryByTestId("crew-diagnose-error")).toBeNull();
    bounce.unmount();
  });

  it("keeps existing scenario entry on role-only selection, never injects entry override on helper swap, sends explicit entry override matching model default, and blocks non-participant direct_report recipients", async () => {
    const adapter = createAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            operations: [
              {
                after_summary: "Change Weekend Outing entry to Sora",
                before_summary: "Mina is entry",
                evidence_ids: ["ev-1"],
                impact_scope: "Weekend Outing",
                kind: "upsert_scenario",
                operation_id: "op-sc-entry",
                payload: {
                  entry_agent_actor_id: "actor-sora",
                  scenario_key: "outing",
                  scenario_name: "\u5468\u672b\u6d3b\u52a8",
                },
                selectable: true,
                target_actor_id: "actor-sora",
                target_kind: "scenario",
                target_label: "\u5468\u672b\u6d3b\u52a8",
                template_lens: "expert_panel",
              },
              {
                after_summary: "Kai reports to Liam",
                before_summary: "Manual",
                direct_report_disclosure: {
                  content_scope: DEFAULT_DIRECT_REPORT_CONTENT_SCOPE,
                  recipient_actor_id: "actor-liam",
                  recipient_display_name: "Liam",
                  sender_actor_id: "actor-kai",
                  sender_display_name: "Kai",
                },
                evidence_ids: ["ev-1"],
                impact_scope: "Weekend Outing",
                kind: "set_scenario_role",
                operation_id: "op-role-embedded",
                payload: {
                  entry_agent_actor_id: "actor-sora",
                  handoff_mode: "direct_report",
                  handoff_to_actor_id: "actor-liam",
                  responsibility: "Prepare notes",
                  role_kind: "specialist",
                  scenario_key: "outing",
                  scenario_name: "\u5468\u672b\u6d3b\u52a8",
                },
                selectable: true,
                target_actor_id: "actor-kai",
                target_kind: "helper",
                target_label: "Kai",
                template_lens: "expert_panel",
              },
            ],
          }),
          scenarios: [
            {
              entry_agent_actor_id: "actor-mina",
              id: "sc-outing",
              name: "\u5468\u672b\u6d3b\u52a8",
              revision: 1,
              roles: [],
              scenario_key: "outing",
              single_helper_direct_preserved: true,
              template_kind: "expert_panel",
              updated_at: "2026-12-13T08:00:00Z",
            },
          ],
        }),
      ),
    });

    renderDialog(adapter);
    const diffList = await screen.findByTestId("crew-diff-list");

    // 1. Uncheck scenario upsert so only role stays selected. Non-participant recipient Liam blocks!
    fireEvent.click(
      diffList.querySelector<HTMLInputElement>(
        '[data-crew-checkbox="op-sc-entry"]',
      )!,
    );
    expect(
      diffList.querySelector(
        '[data-crew-row-issue="direct_report_recipient_not_in_scenario"]',
      ),
    ).toBeInTheDocument();
    expect(
      diffList.querySelector('[data-crew-explicit-entry="op-role-embedded"]'),
    ).toBeNull();
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();

    // 2. Open editor: Liam (non-participant) is disabled; pick current entry Mina -> unblocks!
    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-role-embedded"]',
      )!,
    );
    const editor = screen.getByTestId("crew-row-editor-op-role-embedded");
    fireEvent.click(
      within(editor).getByRole("combobox", { name: "Handoff target" }),
    );
    expect(await screen.findByRole("option", { name: "Liam" })).toBeDisabled();
    fireEvent.click(await screen.findByRole("option", { name: "Mina" }));
    expect(screen.getByTestId("crew-review-selected-button")).toBeEnabled();

    // 3. Explicitly change Entry helper to Sora (matching raw model default!).
    // Because Mina has no separate role, Kai -> Mina is immediately blocked until recipient switches to new entry Sora.
    fireEvent.click(
      within(editor).getByRole("combobox", { name: "Entry helper" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Sora" }));
    expect(
      diffList.querySelector('[data-crew-explicit-entry="op-role-embedded"]'),
    ).toHaveTextContent("Also changes scenario entry helper to Sora");
    expect(
      diffList.querySelector(
        '[data-crew-row-issue="direct_report_recipient_not_in_scenario"]',
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();

    fireEvent.click(
      within(editor).getByRole("combobox", { name: "Handoff target" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Sora" }));
    expect(screen.getByTestId("crew-review-selected-button")).toBeEnabled();

    // 4. Dry-run & Confirm -> Apply MUST both carry entry_agent_actor_id: "actor-sora" even though it equaled raw model default.
    fireEvent.click(screen.getByTestId("crew-dry-run-toggle"));
    fireEvent.change(screen.getByTestId("crew-dry-run-input"), {
      target: { value: "Plan outing" },
    });
    fireEvent.click(screen.getByTestId("crew-dry-run-submit"));
    await waitFor(() => {
      expect(adapter.dryRun).toHaveBeenCalledWith("tenant-1", {
        operation_overrides: [
          {
            entry_agent_actor_id: "actor-sora",
            handoff_to_actor_id: "actor-sora",
            operation_id: "op-role-embedded",
          },
        ],
        sample_request: "Plan outing",
        selected_operation_ids: ["op-role-embedded"],
        suggestion_id: "csug-reg-1",
      });
    });

    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    expect(
      screen
        .getByTestId("crew-confirm-step")
        .querySelector('[data-crew-confirm-explicit-entry="op-role-embedded"]'),
    ).toHaveTextContent("Also changes scenario entry helper to Sora");
    fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));
    await waitFor(() => {
      expect(adapter.applySuggestion).toHaveBeenCalledWith(
        "tenant-1",
        "csug-reg-1",
        {
          expected_crew_version: 2,
          operation_overrides: [
            {
              entry_agent_actor_id: "actor-sora",
              handoff_to_actor_id: "actor-sora",
              operation_id: "op-role-embedded",
            },
          ],
          selected_operation_ids: ["op-role-embedded"],
        },
        expect.stringMatching(/^crew_apply_/),
      );
    });
  });

  it("never auto-injects entry_agent_actor_id when swapping only the role Helper", async () => {
    const adapter = createAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            operations: [
              {
                after_summary: "Assign Kai to Weekend Outing",
                before_summary: "Manual",
                evidence_ids: ["ev-1"],
                impact_scope: "Weekend Outing",
                kind: "set_scenario_role",
                operation_id: "op-role-swap",
                payload: {
                  entry_agent_actor_id: "actor-kai",
                  handoff_mode: "ask_user_first",
                  responsibility: "Prepare notes",
                  role_kind: "specialist",
                  scenario_key: "outing",
                  scenario_name: "\u5468\u672b\u6d3b\u52a8",
                },
                selectable: true,
                target_actor_id: "actor-kai",
                target_kind: "helper",
                target_label: "Kai",
                template_lens: "expert_panel",
              },
            ],
          }),
        }),
      ),
    });

    renderDialog(adapter);
    const diffList = await screen.findByTestId("crew-diff-list");
    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-role-swap"]',
      )!,
    );
    const editor = screen.getByTestId("crew-row-editor-op-role-swap");
    fireEvent.click(within(editor).getByRole("combobox", { name: "Helper" }));
    fireEvent.click(await screen.findByRole("option", { name: "Sora" }));

    expect(
      diffList.querySelector('[data-crew-explicit-entry="op-role-swap"]'),
    ).toBeNull();

    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));
    await waitFor(() => {
      expect(adapter.applySuggestion).toHaveBeenCalledWith(
        "tenant-1",
        "csug-reg-1",
        {
          expected_crew_version: 2,
          operation_overrides: [
            {
              operation_id: "op-role-swap",
              target_actor_id: "actor-sora",
            },
          ],
          selected_operation_ids: ["op-role-swap"],
        },
        expect.stringMatching(/^crew_apply_/),
      );
    });
  });

  it("blocks self-handoff in ask_user_first mode, disables sender in handoff picker, and recovers when a distinct recipient is chosen", async () => {
    const adapter = createAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            operations: [
              {
                after_summary: "Kai gathers notes and asks before handoff",
                before_summary: "Manual",
                evidence_ids: ["ev-1"],
                impact_scope: "Weekend Outing",
                kind: "set_scenario_role",
                operation_id: "op-ask-self",
                payload: {
                  handoff_mode: "ask_user_first",
                  handoff_to_actor_id: "actor-kai",
                  responsibility: "Gather outing notes",
                  role_kind: "specialist",
                  scenario_key: "outing",
                  scenario_name: "\u5468\u672b\u6d3b\u52a8",
                },
                selectable: true,
                target_actor_id: "actor-kai",
                target_kind: "helper",
                target_label: "Kai",
                template_lens: "expert_panel",
              },
            ],
          }),
        }),
      ),
    });

    renderDialog(adapter);
    const diffList = await screen.findByTestId("crew-diff-list");

    expect(
      diffList.querySelector('[data-crew-row-issue="self_handoff_recipient"]'),
    ).toBeInTheDocument();
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();

    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-ask-self"]',
      )!,
    );
    const editor = screen.getByTestId("crew-row-editor-op-ask-self");
    fireEvent.click(
      within(editor).getByRole("combobox", { name: "Handoff target" }),
    );
    expect(await screen.findByRole("option", { name: "Kai" })).toBeDisabled();
    fireEvent.click(await screen.findByRole("option", { name: "Mina" }));

    expect(
      diffList.querySelector('[data-crew-row-issue="self_handoff_recipient"]'),
    ).toBeNull();
    expect(screen.getByTestId("crew-review-selected-button")).toBeEnabled();
  });
});
