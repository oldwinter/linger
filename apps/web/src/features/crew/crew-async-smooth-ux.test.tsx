import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CrewOrganizerOpenIntent } from "@/features/rooms/interface-mode/workspace-context";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";

import {
  resetCrewDiagnosisStoreForTests,
  setCrewDiagnosisPollIntervalForTests,
} from "./crew-diagnosis-store";
import type {
  CrewDiagnosisJob,
  CrewHelperSummary,
  CrewOverview,
  CrewSuggestion,
} from "./crew-model";
import { CrewOrganizerDialog } from "./crew-organizer-dialog";
import CrewShellHost from "./crew-shell-host";
import type { CrewApiAdapter } from "./crew-transport";

const FUTURE_ISO = "2099-01-01T00:00:00Z";

// Escaped CJK names so the test exercises long CJK helper labels while obeying
// the repository's English-only source file rule.
const CJK_HUB = "\u603b\u63a7\u4e2d\u5fc3";
const CJK_MERGE_GUARD = "LingerX \u5408\u5165\u5b88\u95e8\u5458";
const CJK_RELEASE_OPS = "LingerX \u53d1\u5e03\u4e0e CI \u8fd0\u7ef4\u5b98";
const CJK_SCENARIO = "\u4ece\u5408\u5165\u5230\u53d1\u5e03";
const CJK_GROUP_NAME = "LingerX \u7814\u53d1\u534f\u4f5c\u7ec4";

function makeRuntimeStub(accountId = "acct-1"): TeamHubRuntime {
  return {
    account: { display_name: "Owner", id: accountId, username: "owner" },
    activeTenantId: "tenant-1",
    client: {} as TeamHubClient,
    sessionState: "ready",
  } as unknown as TeamHubRuntime;
}

function makeRichHelpers(extraCount = 0): CrewHelperSummary[] {
  const base: CrewHelperSummary[] = [
    {
      actor_id: "actor-hub",
      description: "Primary personal assistant and entry hub",
      display_name: CJK_HUB,
      eligible_for_crew: true,
      group_ids: [],
      scenario_ids: [],
      status: "active",
    },
    {
      actor_id: "actor-guard",
      description: "Reviews PR checks and merge readiness",
      display_name: CJK_MERGE_GUARD,
      eligible_for_crew: true,
      group_ids: [],
      scenario_ids: [],
      status: "active",
    },
    {
      actor_id: "actor-ops",
      description: "Handles CI workflows and release operations",
      display_name: CJK_RELEASE_OPS,
      eligible_for_crew: true,
      group_ids: [],
      scenario_ids: [],
      status: "active",
    },
  ];
  for (let idx = 1; idx <= extraCount; idx += 1) {
    base.push({
      actor_id: `actor-extra-${idx}`,
      description: `Handles specialist domain ${idx}`,
      display_name: `Specialist Helper ${idx}`,
      eligible_for_crew: true,
      group_ids: [],
      scenario_ids: [],
      status: "active",
    });
  }
  return base;
}

function makeRichSuggestion(
  overrides: Partial<CrewSuggestion> = {},
  memberActorIds?: readonly string[],
): CrewSuggestion {
  const groupMembers = memberActorIds ?? [
    "actor-guard",
    "actor-ops",
    "actor-hub",
  ];
  return {
    base_crew_version: 3,
    bottlenecks: [],
    created_at: "2026-12-15T01:00:00Z",
    evidence_items: [],
    expires_at: FUTURE_ISO,
    facts: [
      {
        basis: "observed_fact",
        evidence_ids: ["ev-1"],
        statement:
          "4 recent merge-to-release tasks required manual relay between helpers.",
      },
    ],
    headline: "Streamline merge-to-release handoffs",
    id: "csug-rich-1",
    matter_key: "scenario:merge_to_release",
    operations: [
      {
        after_summary: `Start ${CJK_SCENARIO} via ${CJK_HUB}`,
        before_summary: "No fixed scenario entry helper",
        evidence_ids: ["ev-1"],
        impact_scope: `Applies only to new ${CJK_SCENARIO} tasks`,
        kind: "upsert_scenario",
        operation_id: "op-scenario-entry",
        payload: {
          entry_agent_actor_id: "actor-hub",
          scenario_key: "merge_to_release",
          scenario_name: CJK_SCENARIO,
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-hub",
        target_kind: "scenario",
        target_label: CJK_SCENARIO,
        template_lens: "expert_panel",
      },
      {
        after_summary: "Review PRs, verify checks, and prepare release notes",
        before_summary: "Triggered manually in separate chats",
        evidence_ids: ["ev-1"],
        impact_scope: `Applies only to new ${CJK_SCENARIO} tasks`,
        kind: "set_scenario_role",
        operation_id: "op-role-guard",
        payload: {
          handoff_mode: "ask_user_first",
          handoff_to_actor_id: "actor-ops",
          responsibility: "Review PR checks and confirm merge readiness",
          role_kind: "coordinator",
          scenario_key: "merge_to_release",
          scenario_name: CJK_SCENARIO,
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-guard",
        target_kind: "helper",
        target_label: CJK_MERGE_GUARD,
        template_lens: "expert_panel",
      },
      {
        after_summary: "Handle tagging, CI verification, and rollout checks",
        before_summary: "Waits for manual copy-paste after merge",
        evidence_ids: ["ev-1"],
        impact_scope: `Applies only to new ${CJK_SCENARIO} tasks`,
        kind: "set_scenario_role",
        operation_id: "op-role-ops",
        payload: {
          handoff_mode: "on_demand",
          responsibility: "Cut release and monitor CI workflows",
          role_kind: "specialist",
          scenario_key: "merge_to_release",
          scenario_name: CJK_SCENARIO,
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-ops",
        target_kind: "helper",
        target_label: CJK_RELEASE_OPS,
        template_lens: "expert_panel",
      },
      {
        after_summary: `Create ${CJK_GROUP_NAME}`,
        before_summary: "Helpers scattered across general list",
        evidence_ids: ["ev-1"],
        impact_scope: "Groups helpers without altering active threads",
        kind: "upsert_group",
        operation_id: "op-group-dev",
        payload: {
          group_key: "dev_crew",
          group_name: CJK_GROUP_NAME,
          member_actor_ids: [...groupMembers],
          purpose_slot: "ongoing_help",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_kind: "group",
        target_label: CJK_GROUP_NAME,
        template_lens: "expert_panel",
      },
    ],
    origin: "manual",
    out_of_scope_followups: [],
    recommended_template: "expert_panel",
    stale: false,
    status: "proposed",
    summary:
      "One entry point, clear gate checks, and a single engineering group.",
    template_lens: "expert_panel",
    unchanged_guarantees: [
      { code: "history_preserved" },
      { code: "single_helper_direct_preserved" },
      { code: "active_tasks_unchanged" },
    ],
    verdict: "propose",
    ...overrides,
  };
}

function makeOverview(overrides: Partial<CrewOverview> = {}): CrewOverview {
  return {
    availability: { model_label: "local-pi", status: "ready" },
    crew_state_version: 3,
    groups: [],
    helpers: makeRichHelpers(),
    preferences: {
      declined_matter_keys: [],
      preferred_templates: [],
      proactive_enabled: true,
      updated_at: "2026-12-15T01:00:00Z",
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
        id: "life_wheel",
        label_key: "crew.template.life_wheel.label",
        summary_key: "crew.template.life_wheel.summary",
      },
    ],
    ...overrides,
  };
}

function makeAdapter(
  overrides: Partial<CrewApiAdapter> = {},
): CrewApiAdapter & {
  readonly cancelDiagnosis: ReturnType<typeof vi.fn>;
  readonly getOverview: ReturnType<typeof vi.fn>;
  readonly startDiagnosis: ReturnType<typeof vi.fn>;
} {
  return {
    actOnSuggestion: vi.fn(),
    applySuggestion: vi.fn(),
    cancelDiagnosis: vi.fn(async () => ({ cancelled: true })),
    diagnose: vi.fn(),
    dryRun: vi.fn(),
    getOverview: vi.fn(async () => makeOverview()),
    getRevisionReview: vi.fn(),
    startDiagnosis: vi.fn(),
    submitRevisionFeedback: vi.fn(),
    undoRevision: vi.fn(),
    updatePreferences: vi.fn(),
    ...overrides,
  } as CrewApiAdapter & {
    readonly cancelDiagnosis: ReturnType<typeof vi.fn>;
    readonly getOverview: ReturnType<typeof vi.fn>;
    readonly startDiagnosis: ReturnType<typeof vi.fn>;
  };
}

function WorkspaceHarness({
  accountId = "acct-1",
  adapter,
  initialOpen = true,
  tenantId = "tenant-1",
}: {
  readonly accountId?: string;
  readonly adapter: CrewApiAdapter;
  readonly initialOpen?: boolean;
  readonly tenantId?: string;
}) {
  const [openIntent, setOpenIntent] = useState<CrewOrganizerOpenIntent | null>(
    initialOpen ? { entry: "manual" } : null,
  );
  return (
    <>
      <CrewShellHost
        accountId={accountId}
        adapter={adapter}
        anotherMeRoomId="room-another-me"
        mode="background"
        onOpenOrganizer={(nextIntent) => setOpenIntent(nextIntent)}
        tenantId={tenantId}
      />
      {openIntent ? (
        <CrewOrganizerDialog
          accountId={accountId}
          adapter={adapter}
          anotherMeName="Another Me"
          intent={openIntent}
          onClose={() => setOpenIntent(null)}
          tenantId={tenantId}
        />
      ) : null}
    </>
  );
}

function renderWithQueryClient(ui: React.ReactNode, accountId = "acct-1") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const utils = render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={makeRuntimeStub(accountId)}>
        {ui}
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { ...utils, queryClient };
}

describe("crew async background diagnosis and redesigned layout", () => {
  beforeEach(() => {
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(25);
    sessionStorage.clear();
  });

  afterEach(() => {
    resetCrewDiagnosisStoreForTests();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("minimizes to floating pill without cancelling, reopens without duplicating requests, and transitions to ready pill on completion", async () => {
    const startedAt = new Date(Date.now() - 15_000).toISOString();
    const runningJob: CrewDiagnosisJob = {
      evidence_count: 19,
      helper_count: 5,
      job_id: "cjob_bg_01",
      stage: "analyzing_model",
      started_at: startedAt,
      status: "running",
      template_lens: "auto",
      updated_at: startedAt,
    };
    const completedSuggestion = makeRichSuggestion();
    const completedJob: CrewDiagnosisJob = {
      ...runningJob,
      stage: "saving_suggestion",
      status: "completed",
      suggestion_id: completedSuggestion.id,
      updated_at: new Date().toISOString(),
    };

    let completeNow = false;
    let started = false;
    const adapter = makeAdapter({
      getOverview: vi.fn(async () => {
        if (completeNow) {
          return makeOverview({
            active_suggestion: completedSuggestion,
            diagnosis_job: completedJob,
          });
        }
        return makeOverview({
          diagnosis_job: started ? runningJob : undefined,
        });
      }),
      startDiagnosis: vi.fn(async () => {
        started = true;
        return {
          kind: "accepted" as const,
          response: {
            crew_state_version: 3,
            diagnosis_job: runningJob,
          },
        };
      }),
    });

    renderWithQueryClient(<WorkspaceHarness adapter={adapter} initialOpen />);

    const startBtn = await screen.findByTestId("crew-start-diagnose-button");
    fireEvent.click(startBtn);

    // 3-stage progress card renders real counts and 12s+ deep-thinking reassurance.
    await screen.findByTestId("crew-analysis-progress");
    expect(
      screen.getByTestId("crew-analysis-step1-desc").textContent,
    ).toContain("5");
    expect(
      screen.getByTestId("crew-analysis-step1-desc").textContent,
    ).toContain("19");
    expect(
      screen.getByTestId("crew-analysis-deep-thinking-hint"),
    ).toBeInTheDocument();

    // Click "Continue in background" -> closes dialog safely and reveals running floating pill.
    fireEvent.click(screen.getByTestId("crew-continue-background-button"));

    await waitFor(() => {
      expect(
        screen.queryByTestId("crew-organizer-dialog"),
      ).not.toBeInTheDocument();
    });
    const pillDock = await screen.findByTestId("crew-background-pill-dock");
    expect(pillDock).toHaveAttribute("data-crew-pill-phase", "running");
    expect(
      screen.getByTestId("crew-background-minimized-notice"),
    ).toBeInTheDocument();
    expect(
      screen.getByTestId("crew-background-pill-button").getAttribute("title"),
    ).toContain("5");
    expect(adapter.cancelDiagnosis).not.toHaveBeenCalled();

    // Reopen from pill -> returns to progress card WITHOUT calling startDiagnosis again.
    fireEvent.click(screen.getByTestId("crew-background-pill-button"));
    await screen.findByTestId("crew-analysis-progress");
    expect(adapter.startDiagnosis).toHaveBeenCalledTimes(1);

    // Native dialog cancel (Escape) while analyzing safely minimizes to background instead of cancelling.
    const dialogEl = document.querySelector("dialog[open]") as HTMLElement;
    expect(dialogEl).not.toBeNull();
    fireEvent(dialogEl, new Event("cancel", { cancelable: true }));
    await waitFor(() => {
      expect(
        screen.queryByTestId("crew-organizer-dialog"),
      ).not.toBeInTheDocument();
    });
    expect(adapter.cancelDiagnosis).not.toHaveBeenCalled();
    expect(screen.getByTestId("crew-background-pill-dock")).toHaveAttribute(
      "data-crew-pill-phase",
      "running",
    );

    // Backend finishes while user is away -> pill switches to ready.
    completeNow = true;
    await waitFor(() => {
      expect(screen.getByTestId("crew-background-pill-dock")).toHaveAttribute(
        "data-crew-pill-phase",
        "ready",
      );
    });

    // Click ready pill -> jumps directly into the redesigned preview with 0 waiting.
    fireEvent.click(screen.getByTestId("crew-background-pill-button"));
    await screen.findByTestId("crew-diff-list");
    expect(
      screen.queryByTestId("crew-analysis-progress"),
    ).not.toBeInTheDocument();
    expect(adapter.startDiagnosis).toHaveBeenCalledTimes(1);
  });

  it("supports closing via the top-right close button while analyzing without cancelling", async () => {
    const runningJob: CrewDiagnosisJob = {
      evidence_count: 8,
      helper_count: 3,
      job_id: "cjob_close_x",
      stage: "analyzing_model",
      started_at: new Date().toISOString(),
      status: "running",
      template_lens: "auto",
      updated_at: new Date().toISOString(),
    };
    let started = false;
    const adapter = makeAdapter({
      getOverview: vi.fn(async () =>
        makeOverview({ diagnosis_job: started ? runningJob : undefined }),
      ),
      startDiagnosis: vi.fn(async () => {
        started = true;
        return {
          kind: "accepted" as const,
          response: { crew_state_version: 3, diagnosis_job: runningJob },
        };
      }),
    });

    renderWithQueryClient(<WorkspaceHarness adapter={adapter} initialOpen />);
    fireEvent.click(await screen.findByTestId("crew-start-diagnose-button"));
    await screen.findByTestId("crew-analysis-progress");

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(
        screen.queryByTestId("crew-organizer-dialog"),
      ).not.toBeInTheDocument();
    });
    expect(adapter.cancelDiagnosis).not.toHaveBeenCalled();
    expect(screen.getByTestId("crew-background-pill-dock")).toHaveAttribute(
      "data-crew-pill-phase",
      "running",
    );
  });

  it("cancels an active diagnosis cleanly when the user clicks Cancel analysis", async () => {
    const runningJob: CrewDiagnosisJob = {
      evidence_count: 10,
      helper_count: 4,
      job_id: "cjob_cancel_01",
      stage: "analyzing_model",
      started_at: new Date().toISOString(),
      status: "running",
      template_lens: "auto",
      updated_at: new Date().toISOString(),
    };
    let state: "idle" | "running" | "cancelled" = "idle";
    const adapter = makeAdapter({
      cancelDiagnosis: vi.fn(async () => {
        state = "cancelled";
        return {
          cancelled: true,
          diagnosis_job: { ...runningJob, status: "cancelled" as const },
        };
      }),
      getOverview: vi.fn(async () =>
        makeOverview({
          diagnosis_job:
            state === "running"
              ? runningJob
              : state === "cancelled"
                ? { ...runningJob, status: "cancelled" as const }
                : undefined,
        }),
      ),
      startDiagnosis: vi.fn(async () => {
        state = "running";
        return {
          kind: "accepted" as const,
          response: { crew_state_version: 3, diagnosis_job: runningJob },
        };
      }),
    });

    renderWithQueryClient(<WorkspaceHarness adapter={adapter} initialOpen />);
    fireEvent.click(await screen.findByTestId("crew-start-diagnose-button"));
    await screen.findByTestId("crew-analysis-progress");

    fireEvent.click(screen.getByTestId("crew-cancel-diagnose-button"));

    await waitFor(() => {
      expect(adapter.cancelDiagnosis).toHaveBeenCalledWith("tenant-1", {
        job_id: "cjob_cancel_01",
      });
    });
    await waitFor(() => {
      expect(
        screen.queryByTestId("crew-analysis-progress"),
      ).not.toBeInTheDocument();
    });
    expect(
      screen.getByTestId("crew-start-diagnose-button"),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("crew-background-pill-dock"),
    ).not.toBeInTheDocument();
  });

  it("recovers a running server job on page reload and surfaces failed pill with dismiss & retry", async () => {
    const runningJob: CrewDiagnosisJob = {
      evidence_count: 12,
      helper_count: 4,
      job_id: "cjob_reload_01",
      stage: "collecting_evidence",
      started_at: new Date().toISOString(),
      status: "running",
      template_lens: "auto",
      updated_at: new Date().toISOString(),
    };
    const failedJob: CrewDiagnosisJob = {
      ...runningJob,
      error_code: "CREW_DIAGNOSIS_TIMEOUT",
      error_message: "Crew diagnosis timed out before finishing.",
      status: "failed",
    };

    let pollCount = 0;
    const adapter = makeAdapter({
      getOverview: vi.fn(async () => {
        pollCount += 1;
        return makeOverview({
          diagnosis_job: pollCount >= 2 ? failedJob : runningJob,
        });
      }),
    });

    renderWithQueryClient(
      <WorkspaceHarness adapter={adapter} initialOpen={false} />,
    );

    // Mount immediately adopts the server running job and transitions to failed on next poll.
    await waitFor(() => {
      expect(screen.getByTestId("crew-background-pill-dock")).toHaveAttribute(
        "data-crew-pill-phase",
        "failed",
      );
    });

    // Clicking the failed pill opens the dialog with human-readable timeout explanation.
    fireEvent.click(screen.getByTestId("crew-background-pill-button"));
    await screen.findByTestId("crew-organizer-dialog");
    expect(screen.getByRole("alert")).toBeInTheDocument();

    // Closing dialog returns to failed pill; dismissing hides it permanently.
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    const dismissBtn = await screen.findByTestId(
      "crew-background-pill-dismiss",
    );
    fireEvent.click(dismissBtn);
    await waitFor(() => {
      expect(
        screen.queryByTestId("crew-background-pill-dock"),
      ).not.toBeInTheDocument();
    });
  });

  it("isolates floating pill state strictly across tenant/account switches and respects prefers-reduced-motion", async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(
      window,
      "matchMedia",
    );
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        addEventListener: vi.fn(),
        addListener: vi.fn(),
        dispatchEvent: vi.fn(),
        matches: query === "(prefers-reduced-motion: reduce)",
        media: query,
        onchange: null,
        removeEventListener: vi.fn(),
        removeListener: vi.fn(),
      })),
    });

    try {
      const runningJob: CrewDiagnosisJob = {
        evidence_count: 6,
        helper_count: 3,
        job_id: "cjob_tenant_a",
        stage: "analyzing_model",
        started_at: new Date().toISOString(),
        status: "running",
        template_lens: "auto",
        updated_at: new Date().toISOString(),
      };
      const adapter = makeAdapter({
        getOverview: vi.fn(async (tenantId: string) =>
          tenantId === "tenant-a"
            ? makeOverview({ diagnosis_job: runningJob })
            : makeOverview({ diagnosis_job: undefined }),
        ),
      });

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      const { rerender } = render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={makeRuntimeStub("acct-1")}>
            <WorkspaceHarness
              accountId="acct-1"
              adapter={adapter}
              initialOpen={false}
              tenantId="tenant-a"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const pillDock = await screen.findByTestId("crew-background-pill-dock");
      expect(pillDock).toHaveAttribute("data-crew-pill-phase", "running");
      const pulseDot = pillDock.querySelector("[data-crew-pill-pulse]");
      expect(pulseDot).toHaveAttribute("data-crew-pill-pulse", "reduced");
      expect(pulseDot?.className).not.toContain("animate-pulse");

      // Switch to tenant-b -> tenant-a's pill disappears immediately with zero cross-tenant bleed.
      rerender(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={makeRuntimeStub("acct-1")}>
            <WorkspaceHarness
              accountId="acct-1"
              adapter={adapter}
              initialOpen={false}
              tenantId="tenant-b"
            />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(
          screen.queryByTestId("crew-background-pill-dock"),
        ).not.toBeInTheDocument();
      });

      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
      });
      expect(
        screen.queryByTestId("crew-background-pill-dock"),
      ).not.toBeInTheDocument();
    } finally {
      if (originalDescriptor) {
        Object.defineProperty(window, "matchMedia", originalDescriptor);
      }
    }
  });

  it("renders redesigned scenario sections, live flow strip, full long CJK helper names, collapsible member chips, and single footer commitment", async () => {
    const helpers = makeRichHelpers(7); // 3 base + 7 extra = 10 helpers
    const allMemberIds = helpers.map((h) => h.actor_id);
    const suggestion = makeRichSuggestion({}, allMemberIds);

    const adapter = makeAdapter({
      getOverview: vi.fn(async () =>
        makeOverview({
          active_suggestion: suggestion,
          helpers,
        }),
      ),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: {
          crew_state_version: 3,
          diagnosis_job: {
            job_id: "cjob_reanalyze",
            stage: "collecting_evidence" as const,
            started_at: new Date().toISOString(),
            status: "running" as const,
            template_lens: "expert_panel" as const,
            updated_at: new Date().toISOString(),
          },
        },
      })),
    });

    renderWithQueryClient(<WorkspaceHarness adapter={adapter} initialOpen />);

    const diffList = await screen.findByTestId("crew-diff-list");

    // 1. Visual sections: Scenario section + Helper groups section.
    const scenarioSection = diffList.querySelector(
      '[data-crew-diff-section="scenario"]',
    );
    const groupsSection = diffList.querySelector(
      '[data-crew-diff-section="group"]',
    );
    expect(scenarioSection).not.toBeNull();
    expect(groupsSection).not.toBeNull();

    // 2. Scenario flow strip shows entry -> guard -> [Ask first] -> ops.
    const flowStrip = scenarioSection!.querySelector(
      '[data-crew-scenario-flow="merge_to_release"]',
    );
    expect(flowStrip).not.toBeNull();
    expect(flowStrip!.textContent).toContain(CJK_HUB);
    expect(flowStrip!.textContent).toContain(CJK_MERGE_GUARD);
    expect(flowStrip!.textContent).toContain(CJK_RELEASE_OPS);

    // 3. Long CJK helper names render completely intact (no 4-char truncation).
    const guardRow = diffList.querySelector(
      '[data-crew-row-id="op-role-guard"]',
    ) as HTMLElement;
    const opsRow = diffList.querySelector(
      '[data-crew-row-id="op-role-ops"]',
    ) as HTMLElement;
    expect(guardRow.textContent).toContain(CJK_MERGE_GUARD);
    expect(opsRow.textContent).toContain(CJK_RELEASE_OPS);

    // 4. Member chips collapse >8 members and expand cleanly to all 10.
    const groupRow = diffList.querySelector(
      '[data-crew-row-id="op-group-dev"]',
    ) as HTMLElement;
    expect(
      groupRow.querySelectorAll('[data-crew-member-chip="op-group-dev"]'),
    ).toHaveLength(8);
    const toggleMembersBtn = groupRow.querySelector(
      '[data-crew-members-toggle="op-group-dev"]',
    ) as HTMLButtonElement;
    expect(toggleMembersBtn).not.toBeNull();
    fireEvent.click(toggleMembersBtn);
    expect(
      groupRow.querySelectorAll('[data-crew-member-chip="op-group-dev"]'),
    ).toHaveLength(10);
    fireEvent.click(toggleMembersBtn);
    expect(
      groupRow.querySelectorAll('[data-crew-member-chip="op-group-dev"]'),
    ).toHaveLength(8);

    // 5. Unchecking a role updates the live scenario flow strip immediately.
    const guardCheckbox = within(guardRow).getByRole("checkbox");
    fireEvent.click(guardCheckbox);
    expect(
      scenarioSection!.querySelector(
        '[data-crew-scenario-flow="merge_to_release"]',
      )!.textContent,
    ).not.toContain(CJK_MERGE_GUARD);

    // 6. Single global safety commitment in sticky footer (not repeated per row).
    expect(
      screen.getByTestId("crew-footer-safety-commitment"),
    ).toBeInTheDocument();
    expect(guardRow.textContent).not.toContain(
      "in-progress tasks stay unchanged",
    );

    // 7. Sticky header Re-analyze button triggers a fresh background diagnosis.
    fireEvent.click(screen.getByTestId("crew-header-reanalyze"));
    await screen.findByTestId("crew-analysis-progress");
    expect(adapter.startDiagnosis).toHaveBeenCalledTimes(1);
  });
});
