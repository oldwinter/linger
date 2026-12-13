import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import { CrewLifeWheel } from "./crew-life-wheel";
import {
  CREW_LIFE_AREA_IDS,
  filterOperationsByFocusAreas,
  findSmallLifeWheelAdjustment,
  resolveLifeAreaEvidenceMap,
  resolveOrderedLifeAreas,
} from "./crew-life-wheel-model";
import type {
  CrewOverview,
  CrewProposedOperation,
  CrewSuggestion,
} from "./crew-model";
import { CrewOrganizerDialog } from "./crew-organizer-dialog";
import type { CrewApiAdapter } from "./crew-transport";

const FUTURE_ISO = "2099-01-01T00:00:00Z";

function makeOperation(
  overrides: Partial<CrewProposedOperation> = {},
): CrewProposedOperation {
  return {
    after_summary: "Group health check-ins under Calm Health",
    before_summary: "Scattered across separate chats",
    evidence_ids: ["ev-health-1"],
    impact_scope: "Keeps existing history and permissions untouched",
    kind: "upsert_group",
    operation_id: "op-health",
    payload: {
      focus_area: "health",
      group_key: "calm_health",
      group_name: "Calm Health",
      member_actor_ids: ["actor-mina"],
      purpose_slot: "scenario_entry",
      template_kind: "life_wheel",
    },
    selectable: true,
    target_kind: "group",
    target_label: "Calm Health",
    template_lens: "life_wheel",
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
    evidence_items: [
      {
        denominator: 4,
        evidence_id: "ev-health-1",
        helper_actor_ids: ["actor-mina"],
        kind: "agent_usage_summary",
        numerator: 3,
        summary: "3 of 4 health tasks went through Mina in the last 28 days.",
        window_days: 28,
      },
    ],
    expires_at: FUTURE_ISO,
    facts: [
      {
        basis: "observed_fact",
        evidence_ids: ["ev-health-1"],
        statement: "Mina handled 3 of 4 health check-ins in the last 28 days.",
      },
    ],
    focus_areas: ["health"],
    headline: "Keep your health notes in one quiet corner.",
    id: "csug-wheel-1",
    matter_key: "life_wheel:health",
    operations: [makeOperation()],
    origin: "manual",
    out_of_scope_followups: [],
    recommended_template: "life_wheel",
    stale: false,
    status: "proposed",
    summary:
      "Only your selected areas are reviewed; unselected areas stay untouched.",
    template_lens: "life_wheel",
    unchanged_guarantees: [
      { code: "history_preserved" },
      { code: "memory_isolated" },
      { code: "no_group_chat_created" },
    ],
    verdict: "propose",
    ...overrides,
  };
}

function makeOverview(overrides: Partial<CrewOverview> = {}): CrewOverview {
  return {
    active_suggestion: makeSuggestion({
      focus_areas: undefined,
      headline: "Let Mina wrap up the weekly newsletter.",
      id: "csug-expert-1",
      matter_key: "scenario:weekly_newsletter",
      operations: [
        makeOperation({
          after_summary: "Coordinate weekly newsletter",
          operation_id: "op-expert-1",
          payload: {
            group_key: "newsletter_desk",
            group_name: "Newsletter Desk",
            member_actor_ids: ["actor-mina"],
            purpose_slot: "scenario_entry",
            template_kind: "expert_panel",
          },
          target_label: "Newsletter Desk",
          template_lens: "expert_panel",
        }),
      ],
      recommended_template: "expert_panel",
      template_lens: "expert_panel",
    }),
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
    ],
    preferences: {
      declined_matter_keys: [],
      preferred_templates: ["expert_panel"],
      proactive_enabled: true,
      updated_at: "2026-12-13T08:00:00Z",
    },
    recent_revisions: [],
    recent_suggestions: [],
    scenarios: [],
    templates: [
      {
        combinable: true,
        id: "by_purpose",
        label_key: "crew.template.by_purpose.label",
        summary_key: "crew.template.by_purpose.summary",
      },
      {
        combinable: true,
        id: "expert_panel",
        label_key: "crew.template.expert_panel.label",
        summary_key: "crew.template.expert_panel.summary",
      },
      {
        combinable: true,
        id: "life_assistant",
        label_key: "crew.template.life_assistant.label",
        summary_key: "crew.template.life_assistant.summary",
      },
      {
        combinable: true,
        default_focus_areas: [...CREW_LIFE_AREA_IDS],
        id: "life_wheel",
        label_key: "crew.template.life_wheel.label",
        summary_key: "crew.template.life_wheel.summary",
      },
    ],
    ...overrides,
  };
}

function createAdapter(
  overrides: Partial<CrewApiAdapter> = {},
): CrewApiAdapter {
  const overview = makeOverview();
  return {
    actOnSuggestion: vi.fn(),
    applySuggestion: vi.fn(),
    diagnose: vi.fn().mockResolvedValue({
      crew_state_version: 2,
      suggestion: makeSuggestion(),
    }),
    dryRun: vi.fn().mockResolvedValue({
      after_route: {
        focus_area: "health",
        mode: "crew_scenario",
        steps: [{ label: "Mina handles health check-ins" }],
        summary: "Routes health check-ins to Mina.",
      },
      before_route: {
        mode: "single_helper",
        steps: [{ label: "Current direct chat" }],
        summary: "Direct chat.",
      },
      dispatched: false,
      focus_areas: ["health"],
      sample_request: "Track my weekly workout notes",
      single_helper_direct_preserved: true,
      unchanged_guarantees: [{ code: "history_preserved" }],
    }),
    getOverview: vi.fn().mockResolvedValue(overview),
    getRevisionReview: vi.fn(),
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

describe("Life wheel model strictness", () => {
  it("uses canonical 8-area order and only marks areas observed when formal focus_area cites verifiable evidence_items", () => {
    expect(resolveOrderedLifeAreas(makeOverview())).toEqual([
      "health",
      "career",
      "finances",
      "growth",
      "family",
      "intimacy",
      "friends",
      "leisure",
    ]);

    // Operation with `_family` substring in group_key but NO formal focus_area,
    // plus operation with focus_area="career" citing a non-existent evidence ID:
    // NEITHER may be treated as observed evidence.
    const suggestion = makeSuggestion({
      operations: [
        makeOperation({
          evidence_ids: ["ev-health-1"],
          operation_id: "op-health-verified",
          payload: { focus_area: "health", group_key: "calm_health" },
        }),
        makeOperation({
          evidence_ids: ["ev-health-1"],
          operation_id: "op-substring-trap",
          payload: { group_key: "my_family_notes" },
        }),
        makeOperation({
          evidence_ids: ["ev-unverified-missing"],
          operation_id: "op-unverified-career",
          payload: { focus_area: "career", group_key: "career_desk" },
        }),
      ],
    });

    const evidenceMap = resolveLifeAreaEvidenceMap(suggestion);
    expect(evidenceMap.health).toBe("observed");
    expect(evidenceMap.family).toBe("insufficient");
    expect(evidenceMap.career).toBe("insufficient");
    expect(evidenceMap.finances).toBe("insufficient");

    // Selected area with no matching operation returns undefined (NEVER falls back to operations[0]).
    expect(
      findSmallLifeWheelAdjustment(suggestion, ["leisure"]),
    ).toBeUndefined();
    expect(
      findSmallLifeWheelAdjustment(suggestion, ["career"]),
    ).toBeUndefined();
    expect(
      findSmallLifeWheelAdjustment(suggestion, ["health"])?.operation_id,
    ).toBe("op-health-verified");

    // Display filtering strictly excludes unselected areas and untagged ops.
    expect(
      filterOperationsByFocusAreas(suggestion.operations, ["health"]).map(
        (op) => op.operation_id,
      ),
    ).toEqual(["op-health-verified"]);
    expect(
      filterOperationsByFocusAreas(suggestion.operations, ["leisure"]),
    ).toEqual([]);
  });
});

describe("CrewLifeWheel component accessibility & states", () => {
  it("supports clicking petals, labelled chips, and keyboard Arrow/Home/End navigation across all 8 areas", () => {
    const onToggleArea = vi.fn();
    const onGenerate = vi.fn();
    render(
      <CrewLifeWheel
        evidenceByArea={{
          career: "insufficient",
          family: "insufficient",
          finances: "insufficient",
          friends: "insufficient",
          growth: "insufficient",
          health: "observed",
          intimacy: "insufficient",
          leisure: "insufficient",
        }}
        onClearAreas={vi.fn()}
        onGenerate={onGenerate}
        onToggleArea={onToggleArea}
        selectedAreas={["health"]}
        smallAdjustment={makeOperation()}
      />,
    );

    const areasGroup = screen.getByTestId("crew-life-wheel-areas");
    const buttons = Array.from(areasGroup.querySelectorAll("button"));
    expect(buttons.map((b) => b.getAttribute("data-life-area"))).toEqual(
      CREW_LIFE_AREA_IDS,
    );
    expect(buttons[0]).toHaveAttribute("aria-pressed", "true");
    expect(buttons[0]).toHaveAttribute("data-life-area-state", "selected");
    expect(buttons[0]).toHaveAttribute("data-life-area-evidence", "observed");
    expect(buttons[1]).toHaveAttribute("aria-pressed", "false");
    expect(buttons[1]).toHaveAttribute("data-life-area-state", "unselected");
    expect(buttons[1]).toHaveAttribute(
      "data-life-area-evidence",
      "insufficient",
    );

    // Clicking an SVG petal toggles the matching area, and hovering maps petal -> label + active caption.
    const careerPetal = screen
      .getByTestId("crew-life-wheel-svg")
      .querySelector('[data-life-petal="career"]')!;
    expect(careerPetal.querySelector("title")).toHaveTextContent("Career");
    fireEvent.mouseEnter(careerPetal);
    expect(
      screen.getByTestId("crew-life-wheel-active-label"),
    ).toHaveTextContent("Career · No records yet");
    expect(buttons[1]).toHaveAttribute("data-life-area-highlighted", "true");
    fireEvent.mouseLeave(careerPetal);

    fireEvent.click(careerPetal);
    expect(onToggleArea).toHaveBeenCalledWith("career");

    // Keyboard focus on a labelled button highlights the matching SVG petal and live caption.
    fireEvent.focus(buttons[2]!);
    expect(
      screen
        .getByTestId("crew-life-wheel-svg")
        .querySelector('[data-life-petal="finances"]'),
    ).toHaveAttribute("data-life-petal-highlighted", "true");
    expect(
      screen.getByTestId("crew-life-wheel-active-label"),
    ).toHaveTextContent("Finances · No records yet");

    // Keyboard navigation wraps around cleanly.
    buttons[0]!.focus();
    fireEvent.keyDown(buttons[0]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(buttons[1]);
    fireEvent.keyDown(buttons[1]!, { key: "End" });
    expect(document.activeElement).toBe(buttons[7]);
    fireEvent.keyDown(buttons[7]!, { key: "ArrowRight" });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(buttons[0]!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(buttons[7]);
    fireEvent.keyDown(buttons[7]!, { key: "Home" });
    expect(document.activeElement).toBe(buttons[0]);
  });
});

describe("CrewOrganizerDialog life_wheel end-to-end interactions", () => {
  it("lets a blank cold-start user choose life_wheel areas and submit a clarifying goal with explicit template_lens and focus_areas", async () => {
    const diagnose = vi.fn().mockResolvedValue({
      crew_state_version: 2,
      suggestion: makeSuggestion({
        focus_areas: ["health", "career"],
      }),
    });
    const adapter = createAdapter({
      diagnose,
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            clarifying_question: "Which area would you like to simplify first?",
            focus_areas: undefined,
            operations: [],
            suggested_focus_prompts: ["Keep workout and work rhythm tidy"],
            template_lens: "auto",
            verdict: "needs_input",
          }),
        }),
      ),
    });

    renderDialog(adapter);

    const templateBar = await screen.findByTestId("crew-template-bar");
    fireEvent.click(
      templateBar.querySelector('[data-crew-template="life_wheel"]')!,
    );
    expect(diagnose).not.toHaveBeenCalled();

    const areas = screen.getByTestId("crew-life-wheel-areas");
    fireEvent.click(areas.querySelector('[data-life-area="health"]')!);
    fireEvent.click(areas.querySelector('[data-life-area="career"]')!);
    expect(diagnose).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", { name: "Keep workout and work rhythm tidy" }),
    );
    await waitFor(() => {
      expect(diagnose).toHaveBeenCalledWith("tenant-1", {
        focus_areas: ["health", "career"],
        focus_prompt: "Keep workout and work rhythm tidy",
        template_lens: "life_wheel",
      });
    });
  });

  it("shows template bar on no_change_needed and supports select-first generate-once under life_wheel", async () => {
    const diagnose = vi.fn().mockResolvedValue({
      crew_state_version: 2,
      suggestion: makeSuggestion({
        focus_areas: ["leisure"],
        operations: [],
        verdict: "no_change_needed",
      }),
    });
    const adapter = createAdapter({
      diagnose,
      getOverview: vi.fn().mockResolvedValue(
        makeOverview({
          active_suggestion: makeSuggestion({
            focus_areas: undefined,
            operations: [],
            template_lens: "auto",
            verdict: "no_change_needed",
          }),
        }),
      ),
    });

    renderDialog(adapter);
    expect(
      await screen.findByTestId("crew-no-change-footer"),
    ).toBeInTheDocument();
    const templateBar = screen.getByTestId("crew-template-bar");
    fireEvent.click(
      templateBar.querySelector('[data-crew-template="life_wheel"]')!,
    );
    fireEvent.click(
      screen
        .getByTestId("crew-life-wheel-areas")
        .querySelector('[data-life-area="leisure"]')!,
    );
    expect(diagnose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("crew-life-wheel-generate"));
    await waitFor(() => {
      expect(diagnose).toHaveBeenCalledWith("tenant-1", {
        focus_areas: ["leisure"],
        template_lens: "life_wheel",
      });
    });
  });

  it("blocks applying an outdated preview when changing life_wheel areas, filters unselected operations, preserves selection on retry, and clears focus_areas when switching away", async () => {
    const diagnose = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "CREW_RUNTIME_UNAVAILABLE",
          message: "Temporary timeout",
          status: 503,
        }),
      )
      .mockResolvedValueOnce({
        crew_state_version: 2,
        suggestion: makeSuggestion({
          focus_areas: ["health"],
          id: "csug-wheel-health",
          operations: [
            makeOperation({
              operation_id: "op-health",
              payload: { focus_area: "health", group_key: "calm_health" },
              target_label: "Calm Health",
            }),
            makeOperation({
              operation_id: "op-unselected-finances",
              payload: { focus_area: "finances", group_key: "finances_desk" },
              target_label: "Finances Desk",
            }),
          ],
        }),
      })
      .mockResolvedValueOnce({
        crew_state_version: 2,
        suggestion: makeSuggestion({
          focus_areas: undefined,
          id: "csug-expert-fresh",
          operations: [
            makeOperation({
              operation_id: "op-expert-fresh",
              payload: { group_key: "newsletter_desk" },
              target_label: "Newsletter Desk",
              template_lens: "expert_panel",
            }),
          ],
          template_lens: "expert_panel",
        }),
      });
    const adapter = createAdapter({ diagnose });

    renderDialog(adapter);
    await screen.findByTestId("crew-diff-list");

    // Switching to life_wheel flags existing expert_panel preview stale and blocks Confirm/Apply.
    fireEvent.click(
      screen
        .getByTestId("crew-template-bar")
        .querySelector('[data-crew-template="life_wheel"]')!,
    );
    expect(
      screen.getByTestId("crew-selection-stale-banner"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();

    // Select health and generate once -> first attempt fails -> Retry preserves life_wheel + ["health"].
    fireEvent.click(
      screen
        .getByTestId("crew-life-wheel-areas")
        .querySelector('[data-life-area="health"]')!,
    );
    fireEvent.click(screen.getByTestId("crew-life-wheel-generate"));
    expect(await screen.findByTestId("crew-preview-error")).toBeInTheDocument();

    fireEvent.click(
      screen.getByTestId("crew-preview-error").querySelector("button")!,
    );
    await waitFor(() => {
      expect(diagnose).toHaveBeenCalledTimes(2);
    });
    expect(diagnose).toHaveBeenNthCalledWith(2, "tenant-1", {
      focus_areas: ["health"],
      template_lens: "life_wheel",
    });

    // Only selected focus_area ("health") operation is displayed; unselected "finances" is excluded.
    await waitFor(() => {
      expect(screen.queryByTestId("crew-selection-stale-banner")).toBeNull();
    });
    const diffList = screen.getByTestId("crew-diff-list");
    expect(
      diffList.querySelector('[data-crew-row-id="op-health"]'),
    ).not.toBeNull();
    expect(
      diffList.querySelector('[data-crew-row-id="op-unselected-finances"]'),
    ).toBeNull();
    expect(screen.getByTestId("crew-review-selected-button")).toBeEnabled();

    // Dry-run carries focus_areas: ["health"].
    fireEvent.click(screen.getByTestId("crew-dry-run-toggle"));
    fireEvent.change(screen.getByTestId("crew-dry-run-input"), {
      target: { value: "Track my weekly workout notes" },
    });
    fireEvent.click(screen.getByTestId("crew-dry-run-submit"));
    await waitFor(() => {
      expect(adapter.dryRun).toHaveBeenCalledWith("tenant-1", {
        focus_areas: ["health"],
        operation_overrides: undefined,
        sample_request: "Track my weekly workout notes",
        selected_operation_ids: ["op-health"],
        suggestion_id: "csug-wheel-health",
      });
    });

    // Toggling an extra area without regenerating re-triggers stale guard and blocks apply.
    fireEvent.click(
      screen
        .getByTestId("crew-life-wheel-areas")
        .querySelector('[data-life-area="growth"]')!,
    );
    expect(
      screen.getByTestId("crew-selection-stale-banner"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("crew-review-selected-button")).toBeDisabled();

    // Switching away to expert_panel MUST NOT carry focus_areas.
    fireEvent.click(
      screen
        .getByTestId("crew-template-bar")
        .querySelector('[data-crew-template="expert_panel"]')!,
    );
    await waitFor(() => {
      expect(diagnose).toHaveBeenNthCalledWith(3, "tenant-1", {
        template_lens: "expert_panel",
      });
    });
  });
});
