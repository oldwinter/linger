import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";

import type {
  CrewDryRunResponse,
  CrewOverview,
  CrewRevisionSummary,
  CrewSuggestion,
} from "./crew-model";
import { CrewOrganizerDialog } from "./crew-organizer-dialog";
import type { CrewApiAdapter } from "./crew-transport";

const FUTURE_ISO = "2099-01-01T00:00:00Z";

function makeSuggestion(
  overrides: Partial<CrewSuggestion> = {},
): CrewSuggestion {
  return {
    base_crew_version: 2,
    bottlenecks: [],
    created_at: "2026-12-13T08:00:00Z",
    dry_run_example: {
      after_steps: [
        {
          operation_id: "op-group",
          step_label: "Enter via Newsletter Desk",
        },
        {
          actor_id: "actor-mina",
          operation_id: "op-role-mina",
          role_kind: "coordinator",
          step_label: "Mina coordinates and wraps up the issue",
        },
      ],
      before_summary: "Ask Kai first, then forward notes to Mina",
      sample_request: "Draft a newsletter issue about sleep",
    },
    evidence_items: [],
    expires_at: FUTURE_ISO,
    facts: [
      {
        basis: "observed_fact",
        evidence_ids: ["ev-1"],
        statement:
          "3 of 4 weekly issues in the last 28 days had manual handoffs.",
      },
      {
        basis: "inferred_pattern",
        evidence_ids: ["ev-1"],
        statement: "Mina already finishes every issue and can coordinate.",
      },
    ],
    headline: "Let Mina wrap up the next newsletter issue.",
    id: "csug-1",
    matter_key: "scenario:weekly_newsletter:manual_handoff",
    operations: [
      {
        after_summary: "Place in Newsletter Desk group",
        before_summary: "Find two helpers separately",
        evidence_ids: ["ev-1"],
        impact_scope: "Reuses Mina and Kai; keeps other groups untouched",
        kind: "upsert_group",
        operation_id: "op-group",
        payload: {
          group_key: "newsletter_desk",
          group_name: "Newsletter Desk",
          member_actor_ids: ["actor-mina", "actor-kai"],
          purpose_slot: "scenario_entry",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_kind: "group",
        target_label: "Newsletter Desk",
        template_lens: "expert_panel",
      },
      {
        after_summary: "Coordinate weekly issue and wrap-up",
        before_summary: "Waits for manually forwarded notes",
        evidence_ids: ["ev-1"],
        impact_scope: "Applies only to Weekly Newsletter tasks",
        kind: "set_scenario_role",
        operation_id: "op-role-mina",
        payload: {
          group_key: "newsletter_desk",
          handoff_mode: "ask_user_first",
          responsibility: "Coordinate and wrap up weekly issues",
          role_kind: "coordinator",
          scenario_key: "weekly_newsletter",
          scenario_name: "Weekly Newsletter",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-mina",
        target_kind: "helper",
        target_label: "Mina",
        template_lens: "expert_panel",
      },
    ],
    origin: "proactive",
    out_of_scope_followups: [
      {
        kind: "archive_helper",
        requires_separate_confirmation: true,
        summary: "Finished Kyoto helper can be archived separately later.",
        target_actor_id: "actor-kyoto",
      },
    ],
    recommended_template: "expert_panel",
    stale: false,
    status: "proposed",
    summary:
      "In 3 of your last 4 newsletter tasks, you manually forwarded research from Kai to Mina.",
    template_lens: "expert_panel",
    uncertainty_note:
      "Based on 4 structured task records over 28 days; no chat content was read.",
    unchanged_guarantees: [
      { code: "history_preserved" },
      { code: "memory_isolated" },
      { code: "permissions_unchanged" },
      { code: "routines_unchanged" },
      { code: "active_tasks_unchanged" },
      { code: "single_helper_direct_preserved" },
      { code: "no_group_chat_created" },
    ],
    verdict: "propose",
    warm_note:
      "Writing an issue is already enough work; handoffs can stay tidy.",
    ...overrides,
  };
}

function makeRevision(
  overrides: Partial<CrewRevisionSummary> = {},
): CrewRevisionSummary {
  return {
    applied_at: "2026-12-13T08:10:00Z",
    applied_crew_version: 3,
    applied_operation_ids: ["op-role-mina"],
    base_crew_version: 2,
    id: "crev-1",
    review: {
      after: {
        comparable_task_count: 3,
        manual_handoff_count: 1,
        reassignment_count: 0,
        repeat_reminder_count: 0,
        window_days: 14,
      },
      before: {
        comparable_task_count: 4,
        manual_handoff_count: 3,
        reassignment_count: 1,
        repeat_reminder_count: 0,
        window_days: 28,
      },
      feedback: [],
      minimum_comparable_tasks: 2,
      readiness: "ready",
      revision_id: "crev-1",
    },
    summary: "Updated Mina role for Weekly Newsletter",
    template_kind: "expert_panel",
    undoable: true,
    warm_note: "Your helpers now follow this updated arrangement.",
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
        actor_id: "actor-mina",
        description: "Writing helper",
        display_name: "Mina",
        eligible_for_crew: true,
        group_ids: [],
        scenario_ids: [],
        status: "active",
      },
      {
        actor_id: "actor-kai",
        description: "Research helper",
        display_name: "Kai",
        eligible_for_crew: true,
        group_ids: [],
        scenario_ids: [],
        status: "active",
      },
      {
        actor_id: "actor-sora",
        description: "General helper",
        display_name: "Sora",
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
        entry_agent_actor_id: "actor-kai",
        id: "sc-weekly-newsletter",
        name: "Weekly Newsletter",
        revision: 1,
        roles: [],
        scenario_key: "weekly_newsletter",
        single_helper_direct_preserved: true,
        template_kind: "expert_panel",
        updated_at: "2026-12-13T08:00:00Z",
      },
    ],
    templates: [],
    ...overrides,
  };
}

function createMockAdapter(
  overrides: Partial<CrewApiAdapter> = {},
): CrewApiAdapter {
  const dryRunResponse: CrewDryRunResponse = {
    after_route: {
      mode: "crew_scenario",
      scenario_key: "weekly_newsletter",
      scenario_name: "Weekly Newsletter",
      steps: [
        {
          actor_id: "actor-sora",
          display_name: "Sora",
          handoff_mode: "direct_report",
          label: "Sora coordinates and wraps up the issue",
          role_kind: "coordinator",
        },
      ],
      summary: "Routes Weekly Newsletter to Sora.",
    },
    before_route: {
      mode: "manual_handoff",
      steps: [{ label: "Ask each helper separately" }],
      summary: "Handled via separate direct chats.",
    },
    dispatched: false,
    sample_request: "Draft a newsletter issue about sleep",
    single_helper_direct_preserved: true,
    unchanged_guarantees: [{ code: "history_preserved" }],
  };

  let currentOverview = makeOverview();
  const appliedRevision = makeRevision({
    review: {
      ...makeRevision().review,
      after: {
        comparable_task_count: 0,
        manual_handoff_count: 0,
        reassignment_count: 0,
        repeat_reminder_count: 0,
        window_days: 14,
      },
      readiness: "insufficient_data",
    },
  });

  return {
    actOnSuggestion: vi.fn().mockResolvedValue({
      preferences: makeOverview().preferences,
      suggestion: makeSuggestion({ status: "snoozed" }),
    }),
    applySuggestion: vi.fn().mockImplementation(async () => {
      currentOverview = makeOverview({
        active_suggestion: makeSuggestion({
          applied_revision_id: appliedRevision.id,
          status: "applied",
        }),
        crew_state_version: 3,
        recent_revisions: [appliedRevision],
      });
      return {
        applied_operation_ids: ["op-role-mina"],
        crew_state_version: 3,
        groups: [],
        revision: appliedRevision,
        scenarios: [],
        unchanged_guarantees: [{ code: "history_preserved" }],
      };
    }),
    diagnose: vi.fn().mockResolvedValue({
      crew_state_version: 2,
      suggestion: makeSuggestion({
        recommended_template: "by_purpose",
        template_lens: "by_purpose",
      }),
    }),
    dryRun: vi.fn().mockResolvedValue(dryRunResponse),
    getOverview: vi.fn().mockImplementation(async () => currentOverview),
    getRevisionReview: vi.fn().mockImplementation(async (tenantId, revId) => {
      const ov = overrides.getOverview
        ? await overrides.getOverview(tenantId)
        : currentOverview;
      const found = ov.recent_revisions.find((rev) => rev.id === revId);
      return found?.review ?? appliedRevision.review;
    }),
    submitRevisionFeedback: vi.fn().mockResolvedValue({
      feedback: {
        created_at: "2026-12-13T09:00:00Z",
        id: "cfb-1",
        outcome: "keep_helpful",
        revision_id: "crev-1",
      },
      preferences: makeOverview().preferences,
      review: {
        ...makeRevision().review,
        feedback: [
          {
            created_at: "2026-12-13T09:00:00Z",
            id: "cfb-1",
            outcome: "keep_helpful",
            revision_id: "crev-1",
          },
        ],
      },
    }),
    undoRevision: vi.fn().mockImplementation(async () => {
      const undoneRevision = makeRevision({
        undoable: false,
        undone_at: "2026-12-13T08:12:00Z",
      });
      currentOverview = {
        ...currentOverview,
        crew_state_version: 4,
        groups: [],
        recent_revisions: [undoneRevision],
        scenarios: [],
      };
      return {
        crew_state_version: 4,
        groups: [],
        revision: undoneRevision,
        scenarios: [],
      };
    }),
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
  return render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider
        runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
      >
        <CrewOrganizerDialog
          accountId="acct-1"
          adapter={adapter}
          anotherMeActorId="actor-am"
          intent={{ entry: "proactive", suggestionId: "csug-1" }}
          onClose={vi.fn()}
          tenantId="tenant-1"
          {...props}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

describe("CrewOrganizerDialog", () => {
  it("shows evidence-backed recommendation, expandable facts, inline edits, partial re-dry-run, partial apply, and undo", async () => {
    const adapter = createMockAdapter();
    renderDialog(adapter);

    // First fold shows grounded headline + evidence toggle.
    expect(
      await screen.findByRole("heading", {
        name: "Save group “Newsletter Desk”",
      }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("crew-evidence-toggle"));
    expect(screen.getByTestId("crew-evidence-panel")).toHaveTextContent(
      "3 of 4 weekly issues in the last 28 days had manual handoffs.",
    );

    // Partial selection: uncheck op-group so only op-role-mina remains.
    const groupCheckbox = screen
      .getByTestId("crew-diff-list")
      .querySelector<HTMLInputElement>('[data-crew-checkbox="op-group"]')!;
    fireEvent.click(groupCheckbox);
    expect(screen.getByTestId("crew-selection-summary")).toHaveTextContent(
      "Selected 1 of 2 · 0 new helpers added",
    );

    // Inline override: swap helper on op-role-mina from Mina to Sora.
    const editBtn = screen
      .getByTestId("crew-diff-list")
      .querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-role-mina"]',
      )!;
    fireEvent.click(editBtn);
    const editor = screen.getByTestId("crew-row-editor-op-role-mina");
    const helperSelectTrigger = within(editor).getByRole("combobox", {
      name: "Helper",
    });
    fireEvent.click(helperSelectTrigger);
    const soraOption = await screen.findByRole("option", { name: "Sora" });
    fireEvent.click(soraOption);

    // Rehearse with dry-run: must send only selected op + override, dispatched: false.
    fireEvent.click(screen.getByTestId("crew-dry-run-toggle"));
    fireEvent.click(screen.getByTestId("crew-dry-run-submit"));
    await waitFor(() => {
      expect(adapter.dryRun).toHaveBeenCalledWith("tenant-1", {
        operation_overrides: [
          { operation_id: "op-role-mina", target_actor_id: "actor-sora" },
        ],
        sample_request: "Draft a newsletter issue about sleep",
        selected_operation_ids: ["op-role-mina"],
        suggestion_id: "csug-1",
      });
    });
    expect(await screen.findByTestId("crew-dry-run-result")).toHaveTextContent(
      "Sora · Direct report",
    );

    // Confirm screen displays all unchanged guarantees and advisory follow-ups.
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    expect(screen.getByTestId("crew-confirm-step")).toBeInTheDocument();
    expect(screen.getByTestId("crew-unchanged-guarantees")).toHaveTextContent(
      "Organizing groups does not create a group chat",
    );
    expect(screen.getByTestId("crew-out-of-scope-followups")).toHaveTextContent(
      "Archive helper",
    );

    // Apply sends expected_crew_version, partial selection, override, and Idempotency-Key.
    fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));
    await waitFor(() => {
      expect(adapter.applySuggestion).toHaveBeenCalledWith(
        "tenant-1",
        "csug-1",
        {
          expected_crew_version: 2,
          operation_overrides: [
            { operation_id: "op-role-mina", target_actor_id: "actor-sora" },
          ],
          selected_operation_ids: ["op-role-mina"],
        },
        expect.stringMatching(/^crew_apply_/),
      );
    });
    expect(
      await screen.findByTestId("crew-applied-review-view"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Only the adjustments you checked were applied. Everything else stayed as it was.",
      ),
    ).toBeInTheDocument();

    // Undo restores previous arrangement with expected_crew_version 3.
    fireEvent.click(screen.getByTestId("crew-undo-button"));
    await waitFor(() => {
      expect(adapter.undoRevision).toHaveBeenCalledWith(
        "tenant-1",
        "crev-1",
        { expected_crew_version: 3 },
        expect.stringMatching(/^crew_undo_/),
      );
    });
    expect(await screen.findByTestId("crew-status-notice")).toHaveTextContent(
      "Undone. Your previous groups and scenario roles are restored.",
    );
  });

  it("blocks apply on stale suggestions and surfaces CREW_VERSION_CONFLICT & CREW_UNDO_CONFLICT honestly", async () => {
    const adapter = createMockAdapter({
      applySuggestion: vi.fn().mockRejectedValue(
        new TeamHubError({
          code: "CREW_VERSION_CONFLICT",
          message: "Crew state changed elsewhere.",
          status: 409,
        }),
      ),
    });
    renderDialog(adapter);

    await screen.findByTestId("crew-diff-list");
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));

    const errorBanner = await screen.findByTestId("crew-apply-error");
    expect(errorBanner).toHaveAttribute("role", "alert");
    expect(errorBanner).toHaveTextContent("Crew state changed elsewhere.");
    expect(screen.getByTestId("crew-confirm-apply-button")).toBeDisabled();

    // Clicking Recalculate refreshes overview + runs diagnose.
    fireEvent.click(
      within(errorBanner).getByRole("button", { name: "Recalculate" }),
    );
    await waitFor(() => {
      expect(adapter.diagnose).toHaveBeenCalled();
    });
  });

  it("refuses overwriting later edits when undo returns CREW_UNDO_CONFLICT", async () => {
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: undefined,
          recent_revisions: [makeRevision()],
        }),
      ),
      undoRevision: vi.fn().mockRejectedValue(
        new TeamHubError({
          code: "CREW_UNDO_CONFLICT",
          message: "Later edits touched Newsletter Desk.",
          status: 409,
        }),
      ),
    });

    renderDialog(adapter, {
      intent: {
        entry: "proactive",
        initialStep: "review",
        revisionId: "crev-1",
      },
    });

    expect(
      await screen.findByTestId("crew-review-metrics-card"),
    ).toHaveTextContent("3 / 4");
    expect(screen.getByTestId("crew-review-metrics-card")).toHaveTextContent(
      "1 / 3",
    );

    fireEvent.click(screen.getByTestId("crew-undo-button"));
    expect(await screen.findByTestId("crew-applied-error")).toHaveTextContent(
      "Could not undo because a later edit or active scenario still depends on this group or scenario. Undo dependent scenarios first; later edits were kept safe.",
    );
  });

  it("disables archived helpers in diff rows and respects #115 read-only archive boundary", async () => {
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          helpers: [
            {
              actor_id: "actor-mina",
              description: "Archived writing helper",
              display_name: "Mina",
              eligible_for_crew: false,
              group_ids: [],
              scenario_ids: [],
              status: "archived",
            },
            {
              actor_id: "actor-kai",
              description: "Research helper",
              display_name: "Kai",
              eligible_for_crew: true,
              group_ids: [],
              scenario_ids: [],
              status: "active",
            },
          ],
        }),
      ),
    });
    renderDialog(adapter);

    await screen.findByTestId("crew-diff-list");
    const minaCheckbox = screen
      .getByTestId("crew-diff-list")
      .querySelector<HTMLInputElement>('[data-crew-checkbox="op-role-mina"]')!;
    expect(minaCheckbox).toBeDisabled();
    expect(minaCheckbox).not.toBeChecked();
    expect(screen.getAllByText("Archived helper").length).toBeGreaterThan(0);
  });

  it("shows one clarifying question for cold-start users and quiet wrap-up when no change is needed", async () => {
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            clarifying_question:
              "Which recurring task would you like to simplify first?",
            operations: [],
            suggested_focus_prompts: ["Weekly newsletter", "Weekend plans"],
            template_lens: "auto",
            verdict: "needs_input",
          }),
        }),
      ),
    });
    renderDialog(adapter);

    expect(
      await screen.findByText(
        "Which recurring task would you like to simplify first?",
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Weekly newsletter" }));
    await waitFor(() => {
      expect(adapter.diagnose).toHaveBeenCalledWith("tenant-1", {
        focus_prompt: "Weekly newsletter",
        template_lens: "auto",
      });
    });
  });

  it("shows honest offline state without inventing suggestions when availability is offline", async () => {
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: undefined,
          availability: { status: "offline" },
        }),
      ),
    });
    renderDialog(adapter);

    expect(
      await screen.findByText("Your local computer is offline"),
    ).toBeInTheDocument();
    expect(adapter.diagnose).not.toHaveBeenCalled();
  });

  it("never claims improvements when review readiness is insufficient_data", async () => {
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: undefined,
          recent_revisions: [
            makeRevision({
              review: {
                after: {
                  comparable_task_count: 1,
                  manual_handoff_count: 0,
                  reassignment_count: 0,
                  repeat_reminder_count: 0,
                  window_days: 7,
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
                readiness: "insufficient_data",
                revision_id: "crev-1",
              },
            }),
          ],
        }),
      ),
    });

    renderDialog(adapter, {
      intent: {
        entry: "proactive",
        initialStep: "review",
        revisionId: "crev-1",
      },
    });

    expect(
      await screen.findByTestId("crew-review-insufficient"),
    ).toHaveTextContent("1 / 2");
  });

  it("switches templates via diagnose and never exposes PARA, Git, or worktree terms", async () => {
    const adapter = createMockAdapter();
    renderDialog(adapter);

    const templateBar = await screen.findByTestId("crew-template-bar");
    expect(templateBar.textContent).not.toMatch(/\bPARA\b|git|worktree/i);

    const byPurposeBtn = templateBar.querySelector<HTMLButtonElement>(
      '[data-crew-template="by_purpose"]',
    )!;
    fireEvent.click(byPurposeBtn);
    await waitFor(() => {
      expect(adapter.diagnose).toHaveBeenCalledWith("tenant-1", {
        template_lens: "by_purpose",
      });
    });
  });

  it("resets scope and ignores stale responses when accountId changes", async () => {
    let resolveApply: ((value: unknown) => void) | undefined;
    const applySuggestion = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveApply = resolve;
        }),
    ) as unknown as CrewApiAdapter["applySuggestion"];
    const adapter = createMockAdapter({ applySuggestion });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
        >
          <CrewOrganizerDialog
            accountId="acct-1"
            adapter={adapter}
            intent={{ entry: "proactive", suggestionId: "csug-1" }}
            onClose={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await screen.findByTestId("crew-diff-list");
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));

    // User switches accounts while apply is still in flight.
    rerender(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={{ client: {} as TeamHubClient } as TeamHubRuntime}
        >
          <CrewOrganizerDialog
            accountId="acct-2"
            adapter={adapter}
            intent={{ entry: "manual" }}
            onClose={vi.fn()}
            tenantId="tenant-1"
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    resolveApply?.({
      applied_operation_ids: ["op-role-mina"],
      crew_state_version: 3,
      groups: [],
      revision: makeRevision(),
      scenarios: [],
      unchanged_guarantees: [],
    });

    await waitFor(() => {
      expect(screen.getByTestId("crew-organizer-dialog")).toHaveAttribute(
        "data-crew-scope",
        "acct-2:tenant-1",
      );
    });
    expect(screen.queryByTestId("crew-applied-review-view")).toBeNull();
  });

  it("supports group rename, handoff mode override, and flags stale dry-run when selection changes", async () => {
    const adapter = createMockAdapter();
    renderDialog(adapter);

    await screen.findByTestId("crew-diff-list");

    // Rename group on op-group
    const groupEditBtn = screen
      .getByTestId("crew-diff-list")
      .querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-group"]',
      )!;
    fireEvent.click(groupEditBtn);
    const groupInput = screen
      .getByTestId("crew-row-editor-op-group")
      .querySelector<HTMLInputElement>('[data-crew-group-input="op-group"]')!;
    fireEvent.change(groupInput, { target: { value: "Weekly Desk" } });

    // Change handoff mode on op-role-mina
    const roleEditBtn = screen
      .getByTestId("crew-diff-list")
      .querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-role-mina"]',
      )!;
    fireEvent.click(roleEditBtn);
    const roleEditor = screen.getByTestId("crew-row-editor-op-role-mina");
    fireEvent.click(
      within(roleEditor).getByRole("combobox", { name: "Handoff style" }),
    );
    fireEvent.click(
      await screen.findByRole("option", { name: "Report back to coordinator" }),
    );
    // Switching to direct_report without a recipient must block blind dry-run/review until chosen.
    expect(screen.getByTestId("crew-plan-blocking-guard")).toBeInTheDocument();
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();
    fireEvent.click(
      within(roleEditor).getByRole("combobox", { name: "Handoff target" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Kai" }));
    expect(screen.queryByTestId("crew-plan-blocking-guard")).toBeNull();
    expect(
      screen
        .getByTestId("crew-diff-list")
        .querySelector('[data-crew-direct-report="op-role-mina"]'),
    ).toHaveTextContent("Recipient: Kai");

    // Run dry-run first with both items selected
    fireEvent.click(screen.getByTestId("crew-dry-run-toggle"));
    fireEvent.click(screen.getByTestId("crew-dry-run-submit"));
    expect(
      await screen.findByTestId("crew-dry-run-result"),
    ).toBeInTheDocument();

    // Uncheck op-group -> dry-run result is flagged stale until re-run
    const groupCheckbox = screen
      .getByTestId("crew-diff-list")
      .querySelector<HTMLInputElement>('[data-crew-checkbox="op-group"]')!;
    fireEvent.click(groupCheckbox);
    expect(screen.getByTestId("crew-dry-run-stale-hint")).toBeInTheDocument();

    // Re-run dry-run -> clears stale hint and sends updated overrides
    fireEvent.click(screen.getByTestId("crew-dry-run-submit"));
    await waitFor(() => {
      expect(screen.queryByTestId("crew-dry-run-stale-hint")).toBeNull();
    });
    expect(adapter.dryRun).toHaveBeenLastCalledWith("tenant-1", {
      operation_overrides: [
        {
          handoff_mode: "direct_report",
          handoff_to_actor_id: "actor-kai",
          operation_id: "op-role-mina",
        },
      ],
      sample_request: "Draft a newsletter issue about sleep",
      selected_operation_ids: ["op-role-mina"],
      suggestion_id: "csug-1",
    });

    // Re-check op-group and verify confirm -> apply carries both overrides and displays included member chips
    fireEvent.click(groupCheckbox);
    const previewMembers = screen
      .getByTestId("crew-diff-list")
      .querySelector('[data-crew-group-members="op-group"]')!;
    expect(
      Array.from(
        previewMembers.querySelectorAll('[data-crew-member-chip="op-group"]'),
      ).map((chip) => chip.textContent),
    ).toEqual(["Mina", "Kai"]);
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    const confirmMembers = screen
      .getByTestId("crew-confirm-step")
      .querySelector('[data-crew-confirm-group-members="op-group"]')!;
    expect(
      Array.from(
        confirmMembers.querySelectorAll('[data-crew-member-chip="op-group"]'),
      ).map((chip) => chip.textContent),
    ).toEqual(["Mina", "Kai"]);
    expect(
      screen
        .getByTestId("crew-confirm-step")
        .querySelector('[data-crew-confirm-direct-report="op-role-mina"]'),
    ).toHaveTextContent("Recipient: Kai");
    fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));
    await waitFor(() => {
      expect(adapter.applySuggestion).toHaveBeenCalledWith(
        "tenant-1",
        "csug-1",
        {
          expected_crew_version: 2,
          operation_overrides: [
            { group_name: "Weekly Desk", operation_id: "op-group" },
            {
              handoff_mode: "direct_report",
              handoff_to_actor_id: "actor-kai",
              operation_id: "op-role-mina",
            },
          ],
          selected_operation_ids: ["op-group", "op-role-mina"],
        },
        expect.stringMatching(/^crew_apply_/),
      );
    });
  });

  it("allows rescuing an archived helper row by swapping to an active helper", async () => {
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          helpers: [
            {
              actor_id: "actor-mina",
              description: "Archived helper",
              display_name: "Mina",
              eligible_for_crew: false,
              group_ids: [],
              scenario_ids: [],
              status: "archived",
            },
            {
              actor_id: "actor-sora",
              description: "Active helper",
              display_name: "Sora",
              eligible_for_crew: true,
              group_ids: [],
              scenario_ids: [],
              status: "active",
            },
          ],
        }),
      ),
    });
    renderDialog(adapter);

    await screen.findByTestId("crew-diff-list");
    const minaCheckbox = screen
      .getByTestId("crew-diff-list")
      .querySelector<HTMLInputElement>('[data-crew-checkbox="op-role-mina"]')!;
    expect(minaCheckbox).toBeDisabled();

    const editBtn = screen
      .getByTestId("crew-diff-list")
      .querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-role-mina"]',
      )!;
    fireEvent.click(editBtn);
    const editor = screen.getByTestId("crew-row-editor-op-role-mina");
    fireEvent.click(within(editor).getByRole("combobox", { name: "Helper" }));
    fireEvent.click(await screen.findByRole("option", { name: "Sora" }));

    expect(minaCheckbox).toBeEnabled();
    expect(minaCheckbox).toBeChecked();
  });

  it("persists snooze, reopen, opt-out, re-enable, and never fakes success on failure", async () => {
    const actOnSuggestion = vi
      .fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValueOnce({
        preferences: {
          ...makeOverview().preferences,
          snoozed_until: FUTURE_ISO,
        },
        suggestion: makeSuggestion({ status: "snoozed" }),
      })
      .mockResolvedValueOnce({
        preferences: makeOverview().preferences,
        suggestion: makeSuggestion({ status: "proposed" }),
      })
      .mockResolvedValueOnce({
        preferences: {
          ...makeOverview().preferences,
          proactive_enabled: false,
        },
        suggestion: makeSuggestion({ status: "dismissed" }),
      });
    const updatePreferences = vi.fn().mockResolvedValue({
      ...makeOverview().preferences,
      proactive_enabled: true,
    });
    const adapter = createMockAdapter({ actOnSuggestion, updatePreferences });
    renderDialog(adapter);

    await screen.findByTestId("crew-diff-list");

    // Failed snooze must keep preview open and show error alert
    fireEvent.click(screen.getByTestId("crew-dialog-snooze"));
    expect(await screen.findByTestId("crew-preview-error")).toHaveAttribute(
      "role",
      "alert",
    );
    expect(screen.getByTestId("crew-diff-list")).toBeInTheDocument();

    // Retry snooze -> paused -> reopen -> preview
    fireEvent.click(screen.getByTestId("crew-dialog-snooze"));
    expect(await screen.findByTestId("crew-paused-footer")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("crew-reopen-button"));
    expect(await screen.findByTestId("crew-diff-list")).toBeInTheDocument();

    // Opt out -> opted_out -> turn suggestions back on
    fireEvent.click(screen.getByTestId("crew-dialog-optout"));
    expect(
      await screen.findByTestId("crew-reenable-button"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("crew-reenable-button"));
    await waitFor(() => {
      expect(updatePreferences).toHaveBeenCalledWith("tenant-1", {
        proactive_enabled: true,
      });
      expect(adapter.diagnose).toHaveBeenCalledWith("tenant-1", {
        template_lens: "auto",
      });
    });
  });

  it("renders quiet wrap-up when verdict is no_change_needed", async () => {
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            headline: "This setup is working smoothly.",
            operations: [],
            verdict: "no_change_needed",
          }),
        }),
      ),
    });
    renderDialog(adapter);

    expect(
      await screen.findByTestId("crew-no-change-footer"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("crew-diff-list")).toBeNull();
  });

  it("shows persisted groups, scenarios, and latest adjustment after reload even before review is ready", async () => {
    const insufficientRev = makeRevision({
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
          reassignment_count: 0,
          repeat_reminder_count: 0,
          window_days: 28,
        },
        feedback: [],
        minimum_comparable_tasks: 2,
        readiness: "insufficient_data",
        revision_id: "crev-1",
      },
    });
    const liveReadyReview = makeRevision().review;
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          groups: [
            {
              group_key: "newsletter_desk",
              id: "cgrp-1",
              member_actor_ids: ["actor-mina", "actor-kai"],
              name: "Newsletter Desk",
              purpose_slot: "scenario_entry",
              revision: 1,
              template_kind: "expert_panel",
              updated_at: "2026-12-13T08:10:00Z",
            },
          ],
          recent_revisions: [insufficientRev],
          scenarios: [
            {
              entry_agent_actor_id: "actor-mina",
              id: "cscn-1",
              name: "Weekly Newsletter",
              revision: 1,
              roles: [
                {
                  actor_id: "actor-mina",
                  display_name: "Mina",
                  handoff_mode: "direct_report",
                  ordinal: 0,
                  responsibility: "Coordinate issue",
                  role_kind: "coordinator",
                },
              ],
              scenario_key: "weekly_newsletter",
              single_helper_direct_preserved: true,
              template_kind: "expert_panel",
              updated_at: "2026-12-13T08:10:00Z",
            },
          ],
        }),
      ),
      getRevisionReview: vi.fn().mockResolvedValue(liveReadyReview),
    });
    renderDialog(adapter);

    const arrangement = await screen.findByTestId("crew-current-arrangement");
    expect(arrangement).toHaveTextContent("Newsletter Desk");
    expect(arrangement).toHaveTextContent("Weekly Newsletter");

    // Open latest adjustment -> fetches live GET .../revisions/crev-1/review and allows Undo
    fireEvent.click(screen.getByTestId("crew-open-latest-revision"));
    await waitFor(() => {
      expect(adapter.getRevisionReview).toHaveBeenCalledWith(
        "tenant-1",
        "crev-1",
        expect.any(AbortSignal),
      );
    });
    expect(
      await screen.findByTestId("crew-review-metrics-card"),
    ).toHaveTextContent("1 / 3");
    expect(screen.getByTestId("crew-undo-button")).toBeEnabled();
  });

  it("handles review feedback keep_helpful, tweak_needed, and revert_preferred with undo conflict safety", async () => {
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: undefined,
          recent_revisions: [makeRevision()],
        }),
      ),
      submitRevisionFeedback: vi.fn().mockResolvedValue({
        feedback: {
          created_at: "2026-12-13T09:00:00Z",
          id: "cfb-2",
          outcome: "revert_preferred",
          revision_id: "crev-1",
        },
        preferences: makeOverview().preferences,
        review: {
          ...makeRevision().review,
          feedback: [
            {
              created_at: "2026-12-13T09:00:00Z",
              id: "cfb-2",
              outcome: "revert_preferred",
              revision_id: "crev-1",
            },
          ],
        },
      }),
      undoRevision: vi.fn().mockRejectedValue(
        new TeamHubError({
          code: "CREW_UNDO_CONFLICT",
          message: "Modified later",
          status: 409,
        }),
      ),
    });

    renderDialog(adapter, {
      intent: {
        entry: "proactive",
        initialStep: "review",
        revisionId: "crev-1",
      },
    });

    await screen.findByTestId("crew-review-feedback-actions");
    fireEvent.click(screen.getByTestId("crew-review-restore"));

    expect(
      await screen.findByTestId("crew-review-feedback-status"),
    ).toHaveTextContent("Later edits on the same group were kept safe");
  });

  it("honors prefers-reduced-motion by suppressing cheer animation after apply", async () => {
    const matchMediaSpy = vi
      .spyOn(window, "matchMedia")
      .mockImplementation((query: string) => ({
        addEventListener: vi.fn(),
        addListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matches: query.includes("prefers-reduced-motion"),
        media: query,
        onchange: null,
        removeEventListener: vi.fn(),
        removeListener: vi.fn(),
      }));
    try {
      const adapter = createMockAdapter();
      renderDialog(adapter);

      await screen.findByTestId("crew-diff-list");
      fireEvent.click(screen.getByTestId("crew-review-selected-button"));
      fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));

      await screen.findByTestId("crew-applied-review-view");
      expect(screen.getByTestId("crew-hero-header")).toHaveAttribute(
        "data-cheer-active",
        "false",
      );
    } finally {
      matchMediaSpy.mockRestore();
    }
  });

  it("returns from confirm step to preview instead of closing on Escape", async () => {
    const onClose = vi.fn();
    const adapter = createMockAdapter();
    renderDialog(adapter, { onClose });

    await screen.findByTestId("crew-diff-list");
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    expect(screen.getByTestId("crew-confirm-step")).toBeInTheDocument();

    const dialogEl = screen.getByRole("dialog");
    fireEvent(dialogEl, new Event("cancel", { cancelable: true }));
    expect(await screen.findByTestId("crew-diff-list")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("blocks upsert_group with an absent member without leaking internal IDs, and allows swapping absent entry/handoff targets to retry apply", async () => {
    const adapter = createMockAdapter({
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            operations: [
              {
                after_summary: "Place in Family Group",
                before_summary: "Scattered chats",
                evidence_ids: ["ev-1"],
                impact_scope: "Groups helpers",
                kind: "upsert_group",
                operation_id: "op-group-absent",
                payload: {
                  group_key: "family_group",
                  group_name: "Family Group",
                  member_actor_ids: ["actor-mina", "actor_absent"],
                  purpose_slot: "scenario_entry",
                  template_kind: "life_assistant",
                },
                selectable: true,
                target_kind: "group",
                target_label: "Family Group",
                template_lens: "life_assistant",
              },
              {
                after_summary: "Research and hand off to coordinator",
                before_summary: "Manual forwarding",
                evidence_ids: ["ev-1"],
                impact_scope: "Weekly Newsletter only",
                kind: "set_scenario_role",
                operation_id: "op-role-handoff",
                payload: {
                  entry_agent_actor_id: "actor_entry_removed",
                  group_key: "newsletter_desk",
                  handoff_mode: "ask_user_first",
                  handoff_to_actor_id: "actor_handoff_removed",
                  responsibility: "Gather notes",
                  role_kind: "specialist",
                  scenario_key: "weekly_newsletter",
                  scenario_name: "Weekly Newsletter",
                  template_kind: "expert_panel",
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

    // 1. Absent group member is blocked, never leaks raw actor_absent, and shows localized fallback.
    const groupCheckbox = diffList.querySelector<HTMLInputElement>(
      '[data-crew-checkbox="op-group-absent"]',
    )!;
    expect(groupCheckbox).toBeDisabled();
    expect(groupCheckbox).not.toBeChecked();
    expect(diffList.textContent).not.toContain("actor_absent");
    const absentMembers = diffList.querySelector(
      '[data-crew-group-members="op-group-absent"]',
    )!;
    expect(
      Array.from(
        absentMembers.querySelectorAll(
          '[data-crew-member-chip="op-group-absent"]',
        ),
      ).map((chip) => chip.textContent),
    ).toEqual(["Mina", "Helper unavailable"]);

    // 2. Role with absent entry_agent_actor_id & handoff_to_actor_id starts blocked until both are swapped.
    const roleCheckbox = diffList.querySelector<HTMLInputElement>(
      '[data-crew-checkbox="op-role-handoff"]',
    )!;
    expect(roleCheckbox).toBeDisabled();
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();

    fireEvent.click(
      diffList.querySelector<HTMLButtonElement>(
        '[data-crew-edit-row-desktop="op-role-handoff"]',
      )!,
    );
    const editor = screen.getByTestId("crew-row-editor-op-role-handoff");
    fireEvent.click(
      within(editor).getByRole("combobox", { name: "Entry helper" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Mina" }));
    expect(roleCheckbox).toBeDisabled();

    fireEvent.click(
      within(editor).getByRole("combobox", { name: "Handoff target" }),
    );
    fireEvent.click(await screen.findByRole("option", { name: "Sora" }));
    expect(roleCheckbox).toBeEnabled();
    expect(roleCheckbox).toBeChecked();

    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));
    await waitFor(() => {
      expect(adapter.applySuggestion).toHaveBeenCalledWith(
        "tenant-1",
        "csug-1",
        {
          expected_crew_version: 2,
          operation_overrides: [
            {
              entry_agent_actor_id: "actor-mina",
              handoff_to_actor_id: "actor-sora",
              operation_id: "op-role-handoff",
            },
          ],
          selected_operation_ids: ["op-role-handoff"],
        },
        expect.stringMatching(/^crew_apply_/),
      );
    });
  });

  it("stays on the applied view without firing auto-diagnose when post-apply overview clears active_suggestion", async () => {
    const rev = makeRevision();
    const getOverview = vi
      .fn()
      .mockResolvedValueOnce(makeOverview())
      .mockResolvedValue(
        makeOverview({
          active_suggestion: undefined,
          crew_state_version: 3,
          recent_revisions: [rev],
        }),
      );
    const diagnose = vi.fn();
    const adapter = createMockAdapter({
      applySuggestion: vi.fn().mockResolvedValue({
        crew_state_version: 3,
        groups: [],
        revision: rev,
        scenarios: [],
      }),
      diagnose,
      getOverview,
    });

    renderDialog(adapter, { intent: { entry: "manual" } });
    await screen.findByTestId("crew-diff-list");
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    fireEvent.click(screen.getByTestId("crew-confirm-apply-button"));

    expect(
      await screen.findByTestId("crew-applied-review-view"),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(getOverview.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.getByTestId("crew-applied-review-view")).toBeInTheDocument();
    expect(diagnose).not.toHaveBeenCalled();
  });

  it("preserves the undone notice when post-undo overview refresh updates active_suggestion", async () => {
    const rev = makeRevision();
    const getOverview = vi
      .fn()
      .mockResolvedValueOnce(
        makeOverview({
          active_suggestion: undefined,
          crew_state_version: 2,
          recent_revisions: [rev],
        }),
      )
      .mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({ id: "csug-after-undo" }),
          crew_state_version: 3,
          recent_revisions: [
            {
              ...rev,
              undoable: false,
              undone_at: "2026-12-13T10:00:00Z",
            },
          ],
        }),
      );
    const adapter = createMockAdapter({
      getOverview,
      undoRevision: vi.fn().mockResolvedValue({
        crew_state_version: 3,
        groups: [],
        revision: {
          ...rev,
          undoable: false,
          undone_at: "2026-12-13T10:00:00Z",
        },
        scenarios: [],
      }),
    });

    renderDialog(adapter, {
      intent: { entry: "manual", initialStep: "review", revisionId: rev.id },
    });
    const undoBtn = await screen.findByTestId("crew-undo-button");
    fireEvent.click(undoBtn);

    expect(await screen.findByTestId("crew-status-notice")).toBeInTheDocument();
    await waitFor(() => {
      expect(getOverview.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    expect(screen.getByTestId("crew-status-notice")).toBeInTheDocument();
  });
});
