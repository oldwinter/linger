import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CrewOrganizerOpenIntent } from "@/features/rooms/interface-mode/workspace-context";
import {
  TeamHubError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import { CrewBackgroundPill } from "./crew-background-pill";
import { CrewConfirmStep } from "./crew-confirm-step";
import {
  cancelCrewDiagnosis,
  getCrewDiagnosisSnapshot,
  hydrateCrewDiagnosisFromOverview,
  resetCrewDiagnosisStoreForTests,
  setCrewDiagnosisPollIntervalForTests,
  startCrewDiagnosis,
} from "./crew-diagnosis-store";
import { CrewDiffList } from "./crew-diff-list";
import { buildCrewDiffSections } from "./crew-diff-sections";
import { evaluateEffectiveCrewPlan } from "./crew-effective-plan";
import {
  crewScopeKey,
  type CrewDiagnosisJob,
  type CrewHelperSummary,
  type CrewOverview,
  type CrewProposedOperation,
  type CrewRevisionSummary,
  type CrewScenario,
  type CrewSuggestion,
} from "./crew-model";
import { CrewOrganizerDialog } from "./crew-organizer-dialog";
import CrewShellHost from "./crew-shell-host";
import { CREW_ACTION_BADGE_ROLE_STYLE } from "./crew-styles";
import type {
  CrewApiAdapter,
  CrewStartDiagnosisResult,
} from "./crew-transport";

const FUTURE_ISO = "2099-01-01T00:00:00Z";

function makeRuntimeStub(accountId = "acct-1"): TeamHubRuntime {
  return {
    account: { display_name: "Owner", id: accountId, username: "owner" },
    activeTenantId: "tenant-1",
    client: {} as TeamHubClient,
    sessionState: "ready",
  } as unknown as TeamHubRuntime;
}

function makeHelpers(): CrewHelperSummary[] {
  return [
    {
      actor_id: "actor-a",
      description: "Primary entry assistant",
      display_name: "Alpha Hub",
      eligible_for_crew: true,
      group_ids: [],
      scenario_ids: [],
      status: "active",
    },
    {
      actor_id: "actor-b",
      description: "Review specialist",
      display_name: "Beta Guard",
      eligible_for_crew: true,
      group_ids: [],
      scenario_ids: [],
      status: "active",
    },
    {
      actor_id: "actor-c",
      description: "Release specialist",
      display_name: "Gamma Ops",
      eligible_for_crew: true,
      group_ids: [],
      scenario_ids: [],
      status: "active",
    },
    {
      actor_id: "actor-d",
      description: "Independent note taker",
      display_name: "Delta Notes",
      eligible_for_crew: true,
      group_ids: [],
      scenario_ids: [],
      status: "active",
    },
  ];
}

function makeSuggestion(
  id: string,
  overrides: Partial<CrewSuggestion> = {},
): CrewSuggestion {
  return {
    base_crew_version: 3,
    bottlenecks: [],
    created_at: "2026-12-15T01:00:00Z",
    evidence_items: [],
    expires_at: FUTURE_ISO,
    facts: [],
    headline: `Suggestion ${id}`,
    id,
    matter_key: `matter:${id}`,
    operations: [
      {
        after_summary: "Set Alpha Hub as scenario entry",
        before_summary: "No fixed entry",
        evidence_ids: ["ev-1"],
        impact_scope: "Applies only to new tasks",
        kind: "upsert_scenario",
        operation_id: "op-entry",
        payload: {
          entry_agent_actor_id: "actor-a",
          scenario_key: "release_flow",
          scenario_name: "Release Flow",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-a",
        target_kind: "scenario",
        target_label: "Release Flow",
        template_lens: "expert_panel",
      },
      {
        after_summary: "Assign Beta Guard role",
        before_summary: "Manual relay",
        evidence_ids: ["ev-1"],
        impact_scope: "Applies only to new tasks",
        kind: "set_scenario_role",
        operation_id: "op-role-b",
        payload: {
          handoff_mode: "ask_user_first",
          handoff_to_actor_id: "actor-c",
          responsibility: "Check release readiness",
          role_kind: "coordinator",
          scenario_key: "release_flow",
          scenario_name: "Release Flow",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-b",
        target_kind: "helper",
        target_label: "Beta Guard",
        template_lens: "expert_panel",
      },
    ],
    origin: "manual",
    out_of_scope_followups: [],
    recommended_template: "expert_panel",
    stale: false,
    status: "proposed",
    summary: `Summary for ${id}`,
    template_lens: "expert_panel",
    unchanged_guarantees: [{ code: "history_preserved" }],
    verdict: "propose",
    ...overrides,
  };
}

function makeOverview(overrides: Partial<CrewOverview> = {}): CrewOverview {
  return {
    availability: { model_label: "local-pi", status: "ready" },
    crew_state_version: 3,
    groups: [],
    helpers: makeHelpers(),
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
        id: "expert_panel",
        label_key: "crew.template.expert_panel.label",
        summary_key: "crew.template.expert_panel.summary",
      },
    ],
    ...overrides,
  };
}

function makeAdapter(
  overrides: Partial<CrewApiAdapter> = {},
): CrewApiAdapter & {
  readonly actOnSuggestion: ReturnType<typeof vi.fn>;
  readonly applySuggestion: ReturnType<typeof vi.fn>;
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
    readonly actOnSuggestion: ReturnType<typeof vi.fn>;
    readonly applySuggestion: ReturnType<typeof vi.fn>;
    readonly cancelDiagnosis: ReturnType<typeof vi.fn>;
    readonly getOverview: ReturnType<typeof vi.fn>;
    readonly startDiagnosis: ReturnType<typeof vi.fn>;
  };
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

describe("PR #1392 R1 regressions (P1-3..P1-6, P2-7..P2-10, visuals)", () => {
  beforeEach(() => {
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    sessionStorage.clear();
  });

  afterEach(() => {
    resetCrewDiagnosisStoreForTests();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("P1-3: never promotes stale S1 when completed job points to S2 or diagnosis_job is missing, and fails honestly after bounded retries", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const queryClient = new QueryClient();
    const s1 = makeSuggestion("csug_old_s1");
    const runningJob: CrewDiagnosisJob = {
      job_id: "cjob_sync_1",
      stage: "analyzing_model",
      started_at: "2026-12-15T01:00:00Z",
      status: "running",
      template_lens: "expert_panel",
      updated_at: "2026-12-15T01:00:01Z",
    };
    const completedJob: CrewDiagnosisJob = {
      ...runningJob,
      stage: "saving_suggestion",
      status: "completed",
      suggestion_id: "csug_new_s2",
      updated_at: "2026-12-15T01:00:05Z",
    };

    const adapter = makeAdapter({
      getOverview: vi.fn(async () =>
        makeOverview({
          active_suggestion: s1,
          diagnosis_job: completedJob,
        }),
      ),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: { crew_state_version: 3, diagnosis_job: runningJob },
      })),
    });

    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });

    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("failed");
      expect(snap.error?.code).toBe("CREW_OVERVIEW_SYNC_MISMATCH");
      expect(snap.completedSeq).toBe(0);
      expect(snap.completedSuggestionId).toBeNull();
    });

    // Missing diagnosis_job while running must NEVER promote pre-existing S1 as newly completed.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const missingAdapter = makeAdapter({
      getOverview: vi.fn(async () =>
        makeOverview({
          active_suggestion: s1,
          diagnosis_job: undefined,
        }),
      ),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: { crew_state_version: 3, diagnosis_job: runningJob },
      })),
    });
    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter: missingAdapter,
      queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("idle");
      expect(snap.completedSeq).toBe(0);
      expect(snap.completedSuggestionId).toBeNull();
    });
  });

  it("P1-4: consumes terminal job_id once so repeated overview hydrations never reset unchecked draft, snooze, or applied state", async () => {
    const sug = makeSuggestion("csug_once_1");
    const runningJob: CrewDiagnosisJob = {
      job_id: "cjob_once_1",
      stage: "analyzing_model",
      started_at: "2026-12-15T01:00:00Z",
      status: "running",
      template_lens: "expert_panel",
      updated_at: "2026-12-15T01:00:01Z",
    };
    const completedJob: CrewDiagnosisJob = {
      ...runningJob,
      stage: "saving_suggestion",
      status: "completed",
      suggestion_id: sug.id,
      updated_at: "2026-12-15T01:00:03Z",
    };

    const appliedRevision: CrewRevisionSummary = {
      applied_at: "2026-12-15T01:05:00Z",
      applied_crew_version: 4,
      applied_operation_ids: ["op-entry"],
      base_crew_version: 3,
      id: "crev_1",
      review: {
        after: {
          comparable_task_count: 0,
          manual_handoff_count: 0,
          reassignment_count: 0,
          repeat_reminder_count: 0,
          window_days: 14,
        },
        before: {
          comparable_task_count: 2,
          manual_handoff_count: 2,
          reassignment_count: 0,
          repeat_reminder_count: 0,
          window_days: 28,
        },
        feedback: [],
        minimum_comparable_tasks: 2,
        readiness: "insufficient_data",
        revision_id: "crev_1",
      },
      summary: "Updated Release Flow entry helper",
      template_kind: "expert_panel",
      undoable: true,
    };

    let stage: "idle" | "running" | "completed" | "snoozed" | "applied" =
      "idle";
    const adapter = makeAdapter({
      actOnSuggestion: vi.fn(async () => {
        stage = "snoozed";
        return {
          preferences: makeOverview().preferences,
          suggestion: { ...sug, status: "snoozed" as const },
        };
      }),
      applySuggestion: vi.fn(async () => {
        stage = "applied";
        return {
          applied_operation_ids: ["op-entry"],
          crew_state_version: 4,
          groups: [],
          revision: appliedRevision,
          scenarios: [],
          suggestion: { ...sug, status: "applied" as const },
          unchanged_guarantees: [{ code: "history_preserved" as const }],
        };
      }),
      getOverview: vi.fn(async () => {
        if (stage === "running") {
          return makeOverview({ diagnosis_job: runningJob });
        }
        if (stage === "completed") {
          return makeOverview({
            active_suggestion: sug,
            diagnosis_job: completedJob,
          });
        }
        if (stage === "snoozed") {
          return makeOverview({
            active_suggestion: undefined,
            diagnosis_job: completedJob,
            recent_suggestions: [{ ...sug, status: "snoozed" }],
          });
        }
        if (stage === "applied") {
          return makeOverview({
            active_suggestion: undefined,
            crew_state_version: 4,
            diagnosis_job: completedJob,
            recent_revisions: [appliedRevision],
          });
        }
        return makeOverview();
      }),
      getRevisionReview: vi.fn(async () => appliedRevision.review),
      startDiagnosis: vi.fn(async () => {
        stage = "running";
        return {
          kind: "accepted" as const,
          response: { crew_state_version: 3, diagnosis_job: runningJob },
        };
      }),
    });

    const { queryClient } = renderWithQueryClient(
      <CrewOrganizerDialog
        accountId="acct-1"
        adapter={adapter}
        intent={{ entry: "manual" }}
        onClose={() => undefined}
        tenantId="tenant-1"
      />,
    );

    fireEvent.click(await screen.findByTestId("crew-start-diagnose-button"));
    await screen.findByTestId("crew-analysis-progress");

    stage = "completed";
    await screen.findByTestId("crew-diff-list");

    // Uncheck op-role-b; rehydrating overview with the SAME completed job_id MUST keep it unchecked.
    const roleCheckbox = document.querySelector(
      '[data-crew-checkbox="op-role-b"]',
    ) as HTMLInputElement;
    expect(roleCheckbox.checked).toBe(true);
    fireEvent.click(roleCheckbox);
    expect(roleCheckbox.checked).toBe(false);

    act(() => {
      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter,
        overview: makeOverview({
          active_suggestion: sug,
          diagnosis_job: completedJob,
        }),
        queryClient,
        tenantId: "tenant-1",
      });
    });
    expect(
      (
        document.querySelector(
          '[data-crew-checkbox="op-role-b"]',
        ) as HTMLInputElement
      ).checked,
    ).toBe(false);

    // Snooze ("Not now") stays paused even if overview rehydrates with same completed diagnosis_job.
    fireEvent.click(screen.getByTestId("crew-dialog-snooze"));
    await screen.findByTestId("crew-paused-footer");
    act(() => {
      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter,
        overview: makeOverview({
          active_suggestion: undefined,
          diagnosis_job: completedJob,
          recent_suggestions: [{ ...sug, status: "snoozed" }],
        }),
        queryClient,
        tenantId: "tenant-1",
      });
    });
    expect(screen.getByTestId("crew-paused-footer")).toBeInTheDocument();

    // Reopen and apply -> stays on applied view even after delayed overview refetch with same completed job_id.
    adapter.actOnSuggestion.mockResolvedValueOnce({
      preferences: makeOverview().preferences,
      suggestion: { ...sug, status: "proposed" as const },
    });
    fireEvent.click(screen.getByTestId("crew-reopen-button"));
    await screen.findByTestId("crew-diff-list");
    fireEvent.click(screen.getByTestId("crew-review-selected-button"));
    fireEvent.click(await screen.findByTestId("crew-confirm-apply-button"));
    await screen.findByTestId("crew-applied-review-view");
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    expect(screen.getByTestId("crew-applied-review-view")).toBeInTheDocument();
  });

  it("P1-5: defers cancel during local_ phase until real job_id arrives and preserves running state on cancel failure/404", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const queryClient = new QueryClient();
    const realJob: CrewDiagnosisJob = {
      job_id: "cjob_delayed_202",
      stage: "collecting_evidence",
      started_at: "2026-12-15T01:00:00Z",
      status: "running",
      template_lens: "auto",
      updated_at: "2026-12-15T01:00:01Z",
    };

    let resolveStart!: (value: {
      readonly kind: "accepted";
      readonly response: {
        readonly crew_state_version: number;
        readonly diagnosis_job: CrewDiagnosisJob;
      };
    }) => void;
    const startPromise = new Promise<{
      readonly kind: "accepted";
      readonly response: {
        readonly crew_state_version: number;
        readonly diagnosis_job: CrewDiagnosisJob;
      };
    }>((resolve) => {
      resolveStart = resolve;
    });

    const adapter = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({
        cancelled: true,
        diagnosis_job: { ...realJob, status: "cancelled" as const },
      })),
      startDiagnosis: vi.fn(() => startPromise),
    });

    const run = startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient,
      tenantId: "tenant-1",
    });

    // Click cancel BEFORE 202 resolves -> MUST NOT send empty {}.
    const cancelRun = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient,
      tenantId: "tenant-1",
    });
    expect(adapter.cancelDiagnosis).not.toHaveBeenCalled();
    expect(getCrewDiagnosisSnapshot(scopeKey).cancelling).toBe(true);

    // Resolve 202 -> targeted { job_id: "cjob_delayed_202" } cancel is dispatched immediately.
    resolveStart({
      kind: "accepted",
      response: { crew_state_version: 3, diagnosis_job: realJob },
    });
    await Promise.all([run, cancelRun]);
    expect(adapter.cancelDiagnosis).toHaveBeenCalledTimes(1);
    expect(adapter.cancelDiagnosis).toHaveBeenCalledWith("tenant-1", {
      job_id: "cjob_delayed_202",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");

    // Legacy 404 cancel MUST NOT fake idle: surfaces honest unsupported error and keeps running.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(50);
    const legacyAdapter = makeAdapter({
      cancelDiagnosis: vi.fn(async () => {
        throw new TeamHubError({
          code: "NOT_FOUND",
          message: "route not found",
          status: 404,
        });
      }),
      getOverview: vi.fn(async () => makeOverview({ diagnosis_job: realJob })),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: { crew_state_version: 3, diagnosis_job: realJob },
      })),
    });

    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter: legacyAdapter,
      queryClient,
      tenantId: "tenant-1",
    });
    await cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: legacyAdapter,
      queryClient,
      tenantId: "tenant-1",
    });
    const after404 = getCrewDiagnosisSnapshot(scopeKey);
    expect(after404.phase).toBe("running");
    expect(after404.cancelling).toBe(false);
    expect(after404.error?.code).toBe("CREW_CANCEL_UNSUPPORTED");
  });

  it("P1-6: serializes single-flight polling and blocks stale running/older-job responses from rolling back state", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const queryClient = new QueryClient();
    const job1Running: CrewDiagnosisJob = {
      job_id: "cjob_j1",
      stage: "analyzing_model",
      started_at: "2026-12-15T01:00:00Z",
      status: "running",
      template_lens: "auto",
      updated_at: "2026-12-15T01:00:02Z",
    };
    const sug1 = makeSuggestion("csug_j1");
    const job1Completed: CrewDiagnosisJob = {
      ...job1Running,
      stage: "saving_suggestion",
      status: "completed",
      suggestion_id: sug1.id,
      updated_at: "2026-12-15T01:00:05Z",
    };

    let inFlight = 0;
    let maxConcurrent = 0;
    let resolveFirstPoll!: (ov: CrewOverview) => void;
    const adapter = makeAdapter({
      getOverview: vi.fn(async () => {
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          return await new Promise<CrewOverview>((resolve) => {
            resolveFirstPoll = resolve;
          });
        } finally {
          inFlight -= 1;
        }
      }),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: { crew_state_version: 3, diagnosis_job: job1Running },
      })),
    });

    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient,
      tenantId: "tenant-1",
    });

    // Wait for first poll to start and be in flight.
    await waitFor(() => {
      expect(adapter.getOverview).toHaveBeenCalledTimes(1);
    });

    // Hydrating while poll is in flight MUST NOT spawn a second overlapping poll.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter,
      overview: makeOverview({ diagnosis_job: job1Running }),
      queryClient,
      tenantId: "tenant-1",
    });
    await new Promise((r) => setTimeout(r, 35));
    expect(maxConcurrent).toBe(1);
    expect(adapter.getOverview).toHaveBeenCalledTimes(1);

    // Complete job1 cleanly.
    resolveFirstPoll(
      makeOverview({ active_suggestion: sug1, diagnosis_job: job1Completed }),
    );
    await waitFor(() => {
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");
    });

    // Late out-of-order `running` response for job1 MUST NOT roll back `ready` -> `running`.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter,
      overview: makeOverview({ diagnosis_job: job1Running }),
      queryClient,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");

    // Start newer job2; late terminal response for older job1 MUST NOT terminate job2.
    const job2Running: CrewDiagnosisJob = {
      job_id: "cjob_j2",
      stage: "collecting_evidence",
      started_at: "2026-12-15T01:01:00Z",
      status: "running",
      template_lens: "expert_panel",
      updated_at: "2026-12-15T01:01:01Z",
    };
    adapter.startDiagnosis.mockResolvedValueOnce({
      kind: "accepted" as const,
      response: { crew_state_version: 3, diagnosis_job: job2Running },
    });
    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter,
      overview: makeOverview({
        diagnosis_job: { ...job1Running, status: "cancelled" },
      }),
      queryClient,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe("cjob_j2");
  });

  it("P2-7: mounts background pill for workspace scope without anotherMeRoomId, cleans up local_ on unmount, and caps poll retries", async () => {
    const runningJob: CrewDiagnosisJob = {
      job_id: "cjob_no_room",
      stage: "analyzing_model",
      started_at: new Date().toISOString(),
      status: "running",
      template_lens: "auto",
      updated_at: new Date().toISOString(),
    };
    const adapter = makeAdapter({
      getOverview: vi.fn(async () =>
        makeOverview({ diagnosis_job: runningJob }),
      ),
    });

    function NoAnotherMeWorkspace() {
      const [intent, setIntent] = useState<CrewOrganizerOpenIntent | null>(
        null,
      );
      return (
        <CrewShellHost
          accountId="acct-1"
          adapter={adapter}
          intent={intent}
          mode="workspace"
          onClose={() => setIntent(null)}
          onOpenOrganizer={setIntent}
          rooms={[]}
          tenantId="tenant-1"
        />
      );
    }

    const { unmount } = renderWithQueryClient(<NoAnotherMeWorkspace />);
    const pill = await screen.findByTestId("crew-background-pill-dock");
    expect(pill).toHaveAttribute("data-crew-pill-phase", "running");
    unmount();

    // Unmounting before 202 returns clears orphaned local_ placeholder instead of stranding running.
    resetCrewDiagnosisStoreForTests();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const pendingAdapter = makeAdapter({
      getOverview: vi.fn(async () => makeOverview()),
      startDiagnosis: vi.fn(
        () => new Promise<CrewStartDiagnosisResult>(() => undefined),
      ),
    });
    const hostRender = renderWithQueryClient(
      <CrewShellHost
        accountId="acct-1"
        adapter={pendingAdapter}
        intent={null}
        mode="workspace"
        onClose={() => undefined}
        onOpenOrganizer={() => undefined}
        rooms={[]}
        tenantId="tenant-1"
      />,
    );
    void startCrewDiagnosis({
      accountId: "acct-1",
      adapter: pendingAdapter,
      queryClient: hostRender.queryClient,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toMatch(/^local_/);
    hostRender.unmount();
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");
    expect(getCrewDiagnosisSnapshot(scopeKey).job).toBeNull();

    // Sustained poll failures hit finite cap and transition cleanly to failed.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(10);
    const failingAdapter = makeAdapter({
      getOverview: vi.fn(async () => {
        throw new Error("offline");
      }),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: { crew_state_version: 3, diagnosis_job: runningJob },
      })),
    });
    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter: failingAdapter,
      queryClient: new QueryClient(),
      tenantId: "tenant-1",
    });
    await waitFor(() => {
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    });
  });

  it("P2-8: draws flow strictly from checked items + existing state, keeps B->Entry cycles, role-less targets, and separates independent roles", () => {
    const helpers = makeHelpers();
    const ops: CrewProposedOperation[] = [
      {
        after_summary: "Set Alpha Hub entry",
        before_summary: "None",
        evidence_ids: ["ev-1"],
        impact_scope: "New tasks",
        kind: "upsert_scenario",
        operation_id: "op-entry",
        payload: {
          entry_agent_actor_id: "actor-a",
          scenario_key: "sc_direct",
          scenario_name: "Direct Report Flow",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-a",
        target_kind: "scenario",
        target_label: "Direct Report Flow",
        template_lens: "expert_panel",
      },
      {
        after_summary: "Beta reports directly to Alpha",
        before_summary: "Manual",
        evidence_ids: ["ev-1"],
        impact_scope: "New tasks",
        kind: "set_scenario_role",
        operation_id: "op-role-b",
        payload: {
          handoff_mode: "direct_report",
          handoff_to_actor_id: "actor-a",
          responsibility: "Audit PRs",
          role_kind: "specialist",
          scenario_key: "sc_direct",
          scenario_name: "Direct Report Flow",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-b",
        target_kind: "helper",
        target_label: "Beta Guard",
        template_lens: "expert_panel",
      },
      {
        after_summary: "Delta joins independently",
        before_summary: "Manual",
        evidence_ids: ["ev-1"],
        impact_scope: "New tasks",
        kind: "set_scenario_role",
        operation_id: "op-role-d",
        payload: {
          handoff_mode: "on_demand",
          responsibility: "Take notes",
          role_kind: "specialist",
          scenario_key: "sc_direct",
          scenario_name: "Direct Report Flow",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-d",
        target_kind: "helper",
        target_label: "Delta Notes",
        template_lens: "expert_panel",
      },
    ];

    // 1. All unchecked on new scenario -> NO flow strip rendered.
    const emptyPlan = evaluateEffectiveCrewPlan({
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: {},
      selectedIds: new Set(),
    });
    const emptySections = buildCrewDiffSections(emptyPlan, []);
    expect(emptySections[0]?.kind).toBe("scenario");
    if (emptySections[0]?.kind === "scenario") {
      expect(emptySections[0].flow).toBeNull();
    }

    // 2. All checked -> preserves B -> [direct_report] -> Entry A AND separates standalone Delta.
    const fullPlan = evaluateEffectiveCrewPlan({
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: {},
      selectedIds: new Set(["op-entry", "op-role-b", "op-role-d"]),
    });
    const fullSections = buildCrewDiffSections(fullPlan, []);
    expect(fullSections[0]?.kind).toBe("scenario");
    if (fullSections[0]?.kind === "scenario") {
      const flow = fullSections[0].flow;
      expect(flow).not.toBeNull();
      expect(flow!.segments).toHaveLength(2);
      expect(flow!.segments[0]).toMatchObject({
        kind: "chain",
        nodes: [
          { actorId: "actor-b", isEntry: false },
          {
            actorId: "actor-a",
            incomingGate: "direct_report",
            isEntry: true,
          },
        ],
      });
      expect(flow!.segments[1]).toMatchObject({
        kind: "standalone",
        nodes: [{ actorId: "actor-d", isEntry: false }],
        standaloneGate: "on_demand",
      });
    }

    // 3. Entry A handing off to role-less helper C preserves C.
    const existingSc: CrewScenario = {
      entry_agent_actor_id: "actor-a",
      id: "sc-existing",
      name: "Existing Flow",
      revision: 1,
      roles: [
        {
          actor_id: "actor-a",
          display_name: "Alpha Hub",
          handoff_mode: "ask_user_first",
          handoff_to_actor_id: "actor-c",
          ordinal: 0,
          responsibility: "Route to Gamma Ops",
          role_kind: "coordinator",
        },
      ],
      scenario_key: "sc_roleless",
      single_helper_direct_preserved: true,
      template_kind: "expert_panel",
      updated_at: "2026-12-15T01:00:00Z",
    };
    const rolelessOp: CrewProposedOperation = {
      after_summary: "Keep Alpha entry",
      before_summary: "Alpha entry",
      evidence_ids: ["ev-1"],
      impact_scope: "New tasks",
      kind: "upsert_scenario",
      operation_id: "op-roleless",
      payload: {
        entry_agent_actor_id: "actor-a",
        scenario_key: "sc_roleless",
        scenario_name: "Existing Flow",
        template_kind: "expert_panel",
      },
      selectable: true,
      target_actor_id: "actor-a",
      target_kind: "scenario",
      target_label: "Existing Flow",
      template_lens: "expert_panel",
    };
    const rolelessPlan = evaluateEffectiveCrewPlan({
      existingScenarios: [existingSc],
      helpers,
      helpersLoaded: true,
      operations: [rolelessOp],
      overridesByOperationId: {},
      selectedIds: new Set(),
    });
    const rolelessSections = buildCrewDiffSections(rolelessPlan, [existingSc]);
    expect(rolelessSections[0]?.kind).toBe("scenario");
    if (rolelessSections[0]?.kind === "scenario") {
      expect(rolelessSections[0].flow?.segments[0]?.nodes).toMatchObject([
        { actorId: "actor-a", isEntry: true },
        { actorId: "actor-c", incomingGate: "ask_user_first", isEntry: false },
      ]);
    }
  });

  it("P2-9 & P2-10: unifies effectiveScenarioEntryHelper on parent/confirm cards and never leaks actor-* IDs in section headings", () => {
    const helpers = makeHelpers();
    const ops: CrewProposedOperation[] = [
      // Role intentionally placed BEFORE parent upsert_scenario with internal ID target_label.
      {
        after_summary: "Assign Beta Guard",
        before_summary: "Manual",
        evidence_ids: ["ev-1"],
        impact_scope: "New tasks",
        kind: "set_scenario_role",
        operation_id: "op-role-first",
        payload: {
          handoff_mode: "ask_user_first",
          responsibility: "Check PRs",
          role_kind: "specialist",
          scenario_key: "sc_override",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-b",
        target_kind: "helper",
        target_label: "actor-b",
        template_lens: "expert_panel",
      },
      {
        after_summary: "Set Gamma Ops as entry",
        before_summary: "None",
        evidence_ids: ["ev-1"],
        impact_scope: "New tasks",
        kind: "upsert_scenario",
        operation_id: "op-parent-second",
        payload: {
          entry_agent_actor_id: "actor-c",
          scenario_key: "sc_override",
          scenario_name: "Release Pipeline",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-c",
        target_kind: "scenario",
        target_label: "Release Pipeline",
        template_lens: "expert_panel",
      },
    ];

    // P2-10a: Unchecking parent when role comes first still uses parent's human-readable name (not actor-b).
    const uncheckedParentPlan = evaluateEffectiveCrewPlan({
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: {},
      selectedIds: new Set(["op-role-first"]),
    });
    const sectionsWithParent = buildCrewDiffSections(uncheckedParentPlan, []);
    expect(sectionsWithParent[0]).toMatchObject({
      kind: "scenario",
      scenarioName: "Release Pipeline",
    });

    // P2-10b: Orphan role without parent or existing scenario falls back cleanly to undefined -> localized fallback title (never actor-b).
    const orphanPlan = evaluateEffectiveCrewPlan({
      helpers,
      helpersLoaded: true,
      operations: [ops[0]!],
      overridesByOperationId: {},
      selectedIds: new Set(["op-role-first"]),
    });
    const orphanSections = buildCrewDiffSections(orphanPlan, []);
    expect(orphanSections[0]).toMatchObject({
      kind: "scenario",
      scenarioName: undefined,
    });
    const orphanRender = renderWithQueryClient(
      <CrewDiffList
        editingOperationId={null}
        helpers={helpers}
        onSetEditingOperation={() => undefined}
        onSetOverride={() => undefined}
        onToggleOperation={() => undefined}
        operations={[ops[0]!]}
        overridesByOperationId={{}}
        plan={orphanPlan}
        selectedIds={new Set(["op-role-first"])}
      />,
    );
    expect(orphanRender.container.textContent).not.toContain("actor-b");
    expect(orphanRender.container.textContent).toContain("Scenario workflow");
    orphanRender.unmount();

    // P2-9: Role explicitly overrides scenario entry to actor-a ("Alpha Hub") while parent proposes actor-c ("Gamma Ops").
    const overrides = { "op-role-first": { entryAgentActorId: "actor-a" } };
    const overridePlan = evaluateEffectiveCrewPlan({
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: overrides,
      selectedIds: new Set(["op-role-first", "op-parent-second"]),
    });

    const diffRender = renderWithQueryClient(
      <CrewDiffList
        editingOperationId={null}
        helpers={helpers}
        onSetEditingOperation={() => undefined}
        onSetOverride={() => undefined}
        onToggleOperation={() => undefined}
        operations={ops}
        overridesByOperationId={overrides}
        plan={overridePlan}
        selectedIds={new Set(["op-role-first", "op-parent-second"])}
      />,
    );
    const parentRow = diffRender.container.querySelector(
      '[data-crew-row-id="op-parent-second"]',
    ) as HTMLElement;
    expect(
      parentRow.querySelector('[data-crew-entity-name="op-parent-second"]')
        ?.textContent,
    ).toBe("Alpha Hub");
    expect(parentRow.textContent).toContain("Alpha Hub");
    expect(parentRow.textContent).not.toContain("Gamma Ops");

    // Visual 1 sanity check: role badge uses valid hsl(var(--town-foreground)) tint + inset border + rounded-full.
    const roleBadge = diffRender.container.querySelector(
      '[data-crew-action-badge="set_scenario_role"]',
    ) as HTMLElement;
    expect(roleBadge.className).toContain("rounded-full");
    expect(String(CREW_ACTION_BADGE_ROLE_STYLE.backgroundColor)).toContain(
      "hsl(var(--town-foreground))",
    );
    expect(String(CREW_ACTION_BADGE_ROLE_STYLE.boxShadow)).toContain(
      "inset 0 0 0 1px",
    );
    diffRender.unmount();

    // Confirm step also reflects Alpha Hub for the parent row.
    const confirmRender = renderWithQueryClient(
      <CrewConfirmStep
        actionError={null}
        applying={false}
        guarantees={[{ code: "history_preserved" }]}
        helpers={helpers}
        onApply={() => undefined}
        onBack={() => undefined}
        onRefresh={() => undefined}
        overridesByOperationId={overrides}
        plan={overridePlan}
        selectedOperations={ops}
      />,
    );
    const confirmParent = confirmRender.container.querySelector(
      '[data-crew-confirm-row="op-parent-second"]',
    ) as HTMLElement;
    expect(confirmParent.textContent).toContain("Alpha Hub");
    expect(confirmParent.textContent).not.toContain("Gamma Ops");
    confirmRender.unmount();
  });

  it("Visual 2: positions mobile floating pill clear of the centered date separator while preserving desktop anchor", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const runningJob: CrewDiagnosisJob = {
      job_id: "cjob_pill_pos",
      stage: "analyzing_model",
      started_at: new Date().toISOString(),
      status: "running",
      template_lens: "auto",
      updated_at: new Date().toISOString(),
    };
    const adapter = makeAdapter({
      getOverview: vi.fn(async () =>
        makeOverview({ diagnosis_job: runningJob }),
      ),
    });
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter,
      overview: makeOverview({ diagnosis_job: runningJob }),
      queryClient: new QueryClient(),
      tenantId: "tenant-1",
    });

    renderWithQueryClient(
      <CrewBackgroundPill
        onOpenOrganizer={() => undefined}
        scopeKey={scopeKey}
      />,
    );
    const dock = await screen.findByTestId("crew-background-pill-dock");
    expect(dock.className).toContain(
      "top-[calc(env(safe-area-inset-top)+92px)]",
    );
    expect(dock.className).toContain("sm:top-[106px]");
  });
});
