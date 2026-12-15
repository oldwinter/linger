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

import {
  TeamHubTransportError,
  type TeamHubClient,
} from "@/features/teamhub/teamhub-client";
import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";

import {
  cancelCrewDiagnosis,
  dismissCrewBackgroundPill,
  getCrewDiagnosisSnapshot,
  hydrateCrewDiagnosisFromOverview,
  resetCrewDiagnosisStoreForTests,
  setCrewDiagnosisPollIntervalForTests,
  startCrewDiagnosis,
} from "./crew-diagnosis-store";
import { CrewDiffList } from "./crew-diff-list";
import { evaluateEffectiveCrewPlan } from "./crew-effective-plan";
import {
  crewScopeKey,
  type CrewDiagnosisJob,
  type CrewHelperSummary,
  type CrewOverview,
  type CrewProposedOperation,
  type CrewSuggestion,
} from "./crew-model";
import { CrewOrganizerDialog } from "./crew-organizer-dialog";
import { crewOverviewQueryKey } from "./crew-queries";
import CrewShellHost from "./crew-shell-host";
import type {
  CrewApiAdapter,
  CrewStartDiagnosisResult,
} from "./crew-transport";

const FUTURE_ISO = "2099-01-01T00:00:00Z";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

function makeRuntimeStub(accountId = "acct-1"): TeamHubRuntime {
  return {
    account: { display_name: "Owner", id: accountId, username: "owner" },
    activeTenantId: "tenant-1",
    client: {} as TeamHubClient,
    sessionState: "ready",
  } as unknown as TeamHubRuntime;
}

function makeJob(
  jobId: string,
  overrides: Partial<CrewDiagnosisJob> = {},
): CrewDiagnosisJob {
  return {
    job_id: jobId,
    stage: "analyzing_model",
    started_at: "2026-12-16T01:00:00Z",
    status: "running",
    template_lens: "auto",
    updated_at: "2026-12-16T01:00:01Z",
    ...overrides,
  };
}

function makeRevision(
  id: string,
  suggestionId: string,
): CrewOverview["recent_revisions"][number] {
  return {
    applied_at: "2026-12-16T04:10:02Z",
    applied_crew_version: 4,
    applied_operation_ids: ["op-entry"],
    base_crew_version: 3,
    id,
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
      revision_id: id,
    },
    suggestion_id: suggestionId,
    summary: "Applied old suggestion",
    template_kind: "expert_panel",
    undoable: true,
  };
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
  ];
}

function makeSuggestion(
  id: string,
  overrides: Partial<CrewSuggestion> = {},
): CrewSuggestion {
  return {
    base_crew_version: 3,
    bottlenecks: [],
    created_at: "2026-12-16T01:00:00Z",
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
      updated_at: "2026-12-16T01:00:00Z",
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

function renderWithRealQueryClient(
  ui: React.ReactNode,
  existingQueryClient?: QueryClient,
  accountId = "acct-1",
) {
  const queryClient =
    existingQueryClient ??
    new QueryClient({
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

describe("PR #1392 R2 invariants (F1..F7)", () => {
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

  it("F1: blocks late running(J)/S1 poll from overwriting QueryClient cache completed(J)/S2, never promotes old needs_input when suggestion_id is omitted, and counts missing diagnosis_job once per poll response", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_old_s1", { headline: "Old S1 Headline" });
    const s2 = makeSuggestion("csug_fresh_s2", {
      headline: "Fresh S2 Headline",
    });
    const runningJob = makeJob("cjob_f1_1", {
      template_lens: "expert_panel",
      updated_at: "2026-12-16T01:00:02Z",
    });
    const completedJob = makeJob("cjob_f1_1", {
      stage: "saving_suggestion",
      status: "completed",
      suggestion_id: s2.id,
      template_lens: "expert_panel",
      updated_at: "2026-12-16T01:00:08Z",
    });

    // Part A: Focus refresh coalesces onto the in-flight poll GET (single-flight
    // maxConcurrent === 1), and once QueryClient cache holds completed(J)/S2, a
    // late running(J)/S1 poll MUST NOT overwrite QueryClient cache, Dialog, or store.
    const latePoll = createDeferred<CrewOverview>();
    let diagnosisStarted = false;
    let pollCaptured = false;
    let inFlightA = 0;
    let maxConcurrentA = 0;
    const adapterA = makeAdapter({
      getOverview: vi.fn(async () => {
        inFlightA += 1;
        maxConcurrentA = Math.max(maxConcurrentA, inFlightA);
        try {
          if (!diagnosisStarted) {
            return makeOverview({ active_suggestion: s1 });
          }
          if (!pollCaptured) {
            pollCaptured = true;
            // Store pollDiagnosisOnce #1 (resolves late with stale running/S1).
            return await latePoll.promise;
          }
          return makeOverview({
            active_suggestion: s2,
            diagnosis_job: completedJob,
          });
        } finally {
          inFlightA -= 1;
        }
      }),
      startDiagnosis: vi.fn(async () => {
        diagnosisStarted = true;
        return {
          kind: "accepted" as const,
          response: { crew_state_version: 3, diagnosis_job: runningJob },
        };
      }),
    });

    const viewA = renderWithRealQueryClient(
      <CrewShellHost
        accountId="acct-1"
        adapter={adapterA}
        intent={{ entry: "manual" }}
        mode="workspace"
        onClose={() => undefined}
        onOpenOrganizer={() => undefined}
        rooms={[]}
        tenantId="tenant-1"
      />,
    );

    await screen.findByText("Old S1 Headline");
    fireEvent.click(screen.getByTestId("crew-header-reanalyze"));
    await screen.findByTestId("crew-analysis-progress");

    // Wait for the store's pollDiagnosisOnce GET to actually be in flight.
    await waitFor(() => {
      expect(pollCaptured).toBe(true);
    });

    // Fire a concurrent React Query focus refresh while poll #1 is in flight:
    // single-flight coalescing keeps concurrent GETs strictly <= 1.
    const focusRefreshPromise = viewA.queryClient.refetchQueries({
      queryKey: overviewKey,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(maxConcurrentA).toBe(1);

    // Deliver completed(J)/S2 into QueryClient cache before the late poll resolves.
    await act(async () => {
      viewA.queryClient.setQueryData(
        overviewKey,
        makeOverview({
          active_suggestion: s2,
          diagnosis_job: completedJob,
        }),
      );
    });

    await screen.findByText("Fresh S2 Headline");
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s2.id);

    // Now resolve the late out-of-order poll + coalesced focus refresh with stale running(J)/S1.
    await act(async () => {
      latePoll.resolve(
        makeOverview({
          active_suggestion: s1,
          diagnosis_job: runningJob,
        }),
      );
      await focusRefreshPromise;
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    // Neither QueryClient cache nor Dialog nor store may regress to S1 / running.
    expect(maxConcurrentA).toBe(1);
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s2.id);
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)?.diagnosis_job
        ?.status,
    ).toBe("completed");
    expect(screen.getByText("Fresh S2 Headline")).toBeInTheDocument();
    expect(screen.queryByText("Old S1 Headline")).not.toBeInTheDocument();
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");
    viewA.unmount();

    // Part A2 (microtask race): QueryClient cache already received completed(J)/S2
    // BEFORE hydrateCrewDiagnosisFromOverview runs; late poll running(J)/S1 still
    // MUST NOT overwrite QueryClient cache.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(15);
    const racePoll = createDeferred<CrewOverview>();
    const qcRace = new QueryClient();
    const adapterRace = makeAdapter({
      getOverview: vi.fn(() => racePoll.promise),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: { crew_state_version: 3, diagnosis_job: runningJob },
      })),
    });
    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterRace,
      queryClient: qcRace,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    await waitFor(() => {
      expect(adapterRace.getOverview).toHaveBeenCalledTimes(1);
    });
    // Focus refresh writes completed(J)/S2 into QueryClient before React flushes useEffect.
    qcRace.setQueryData(
      overviewKey,
      makeOverview({ active_suggestion: s2, diagnosis_job: completedJob }),
    );
    racePoll.resolve(
      makeOverview({ active_suggestion: s1, diagnosis_job: runningJob }),
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(
      qcRace.getQueryData<CrewOverview>(overviewKey)?.active_suggestion?.id,
    ).toBe(s2.id);
    expect(
      qcRace.getQueryData<CrewOverview>(overviewKey)?.diagnosis_job?.status,
    ).toBe("completed");

    // Part B: completed job omitting suggestion_id MUST NOT promote stale needs_input suggestion.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(15);
    const oldNeedsInput = makeSuggestion("csug_old_needs_input", {
      clarifying_question: "Old clarifying question",
      operations: [],
      verdict: "needs_input",
    });
    const completedNoSugId = makeJob("cjob_no_sug_id", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T01:05:00Z",
      status: "completed",
      updated_at: "2026-12-16T01:05:04Z",
    });
    const qcB = new QueryClient();
    const adapterB = makeAdapter({
      getOverview: vi.fn(async () =>
        makeOverview({
          active_suggestion: oldNeedsInput,
          diagnosis_job: completedNoSugId,
        }),
      ),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: {
          crew_state_version: 3,
          diagnosis_job: makeJob("cjob_no_sug_id", {
            started_at: "2026-12-16T01:05:00Z",
            updated_at: "2026-12-16T01:05:01Z",
          }),
        },
      })),
    });

    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: qcB,
      tenantId: "tenant-1",
    });
    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("idle");
      expect(snap.completedSeq).toBe(0);
      expect(snap.completedSuggestionId).toBeNull();
    });

    // Part C: Single GET missing diagnosis_job + CrewShellHost cache re-hydration counts ONLY 1 miss.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(25);
    const missingJob = makeJob("cjob_missing_once", {
      started_at: "2026-12-16T01:10:00Z",
      template_lens: "expert_panel",
      updated_at: "2026-12-16T01:10:01Z",
    });
    const secondPollGate = createDeferred<CrewOverview>();
    let hostGetCalls = 0;
    const adapterC = makeAdapter({
      getOverview: vi.fn(async () => {
        hostGetCalls += 1;
        if (hostGetCalls === 1) {
          // Initial mount overview.
          return makeOverview();
        }
        if (hostGetCalls === 2) {
          // Store poll #1 returns transient missing diagnosis_job.
          return makeOverview({ diagnosis_job: undefined });
        }
        // Store poll #2 waits so we can assert poll #1 + host hydration did NOT turn idle.
        return secondPollGate.promise;
      }),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: { crew_state_version: 3, diagnosis_job: missingJob },
      })),
    });

    const viewC = renderWithRealQueryClient(
      <CrewShellHost
        accountId="acct-1"
        adapter={adapterC}
        mode="background"
        onOpenOrganizer={() => undefined}
        tenantId="tenant-1"
      />,
    );

    await waitFor(() => {
      expect(hostGetCalls).toBe(1);
    });
    await act(async () => {
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterC,
        queryClient: viewC.queryClient,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
    });

    // Wait for poll #1 (missing diagnosis_job) and poll #2 dispatch;
    // CrewShellHost re-hydration of poll #1 must NOT double-count to 2 misses.
    await waitFor(() => {
      expect(hostGetCalls).toBeGreaterThanOrEqual(3);
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");

    // Poll #2 returns completed job -> recovers cleanly to ready.
    await act(async () => {
      secondPollGate.resolve(
        makeOverview({
          active_suggestion: s2,
          diagnosis_job: {
            ...missingJob,
            stage: "saving_suggestion",
            status: "completed",
            suggestion_id: s2.id,
            updated_at: "2026-12-16T01:10:05Z",
          },
        }),
      );
    });
    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s2.id);
    });
    viewC.unmount();
  });

  it("F2: monotonically adopts a cross-tab replacement job J2 that already completed between polls, updates QueryClient cache on first GET, and stops polling J1 immediately", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const queryClient = new QueryClient();
    const s1 = makeSuggestion("csug_tab1_s1", {
      headline: "Initial J1 suggestion",
    });
    const s2 = makeSuggestion("csug_tab2_s2", {
      headline: "Cross-tab J2 result",
      template_lens: "life_wheel",
    });
    const job1Running = makeJob("cjob_tab1_j1", {
      started_at: "2026-12-16T02:00:00Z",
      updated_at: "2026-12-16T02:00:01Z",
    });
    const job2Completed = makeJob("cjob_tab2_j2", {
      focus_areas: ["family"],
      stage: "saving_suggestion",
      started_at: "2026-12-16T02:00:04Z",
      status: "completed",
      suggestion_id: s2.id,
      template_lens: "life_wheel",
      updated_at: "2026-12-16T02:00:09Z",
    });

    // Pre-seed real QueryClient cache with running(J1)/S1 (repro for P2-1).
    queryClient.setQueryData(
      overviewKey,
      makeOverview({
        active_suggestion: s1,
        diagnosis_job: job1Running,
      }),
    );

    const adapter = makeAdapter({
      getOverview: vi.fn(async () =>
        makeOverview({
          active_suggestion: s2,
          diagnosis_job: job2Completed,
        }),
      ),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: { crew_state_version: 3, diagnosis_job: job1Running },
      })),
    });

    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient,
      templateLens: "auto",
      tenantId: "tenant-1",
    });

    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.job?.job_id).toBe("cjob_tab2_j2");
      expect(snap.completedSuggestionId).toBe(s2.id);
      expect(snap.activeLens).toBe("life_wheel");
    });

    // P2-1 explicit cache check: after the single GET returning completed(J2)/S2,
    // QueryClient cache MUST already be updated to completed(J2) and S2 (not stuck on J1/S1).
    const cachedAfterAdopt =
      queryClient.getQueryData<CrewOverview>(overviewKey);
    expect(cachedAfterAdopt?.diagnosis_job?.job_id).toBe("cjob_tab2_j2");
    expect(cachedAfterAdopt?.diagnosis_job?.status).toBe("completed");
    expect(cachedAfterAdopt?.active_suggestion?.id).toBe(s2.id);

    // Polling MUST stop immediately after adopting J2 (no runaway loop polling J1).
    const callsAfterAdopt = adapter.getOverview.mock.calls.length;
    expect(callsAfterAdopt).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(adapter.getOverview).toHaveBeenCalledTimes(1);

    // Late out-of-order response for superseded J1 MUST NOT overwrite J2 in store or cache.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter,
      overview: makeOverview({
        active_suggestion: s1,
        diagnosis_job: job1Running,
      }),
      queryClient,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe("cjob_tab2_j2");
    expect(
      queryClient.getQueryData<CrewOverview>(overviewKey)?.diagnosis_job
        ?.job_id,
    ).toBe("cjob_tab2_j2");
    expect(
      queryClient.getQueryData<CrewOverview>(overviewKey)?.active_suggestion
        ?.id,
    ).toBe(s2.id);
  });

  it("F3: enforces true single-flight GETs across cancel=false, preserves errors on pendingCancel 202 drop or follow-up GET failure, and blocks late cancel from rolling back completed(J)", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s2 = makeSuggestion("csug_f3_s2");
    const runningJob = makeJob("cjob_f3_1", {
      started_at: "2026-12-16T03:00:00Z",
      updated_at: "2026-12-16T03:00:01Z",
    });
    const completedJob = makeJob("cjob_f3_1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T03:00:00Z",
      status: "completed",
      suggestion_id: s2.id,
      updated_at: "2026-12-16T03:00:05Z",
    });

    // Part A: Old GET in-flight -> cancel returns cancelled=false -> concurrent GETs stay <= 1.
    const poll1 = createDeferred<CrewOverview>();
    const observedSignals: AbortSignal[] = [];
    let inFlight = 0;
    let maxConcurrent = 0;
    let getCount = 0;
    const adapterA = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({
        cancelled: false,
        diagnosis_job: runningJob,
      })),
      getOverview: vi.fn(async (_tenantId: string, signal?: AbortSignal) => {
        if (signal) observedSignals.push(signal);
        getCount += 1;
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          if (getCount === 1) {
            // Deliberately ignore AbortSignal to prove true single-flight even
            // when transport settles asynchronously after abort.
            return await poll1.promise;
          }
          return makeOverview({
            active_suggestion: s2,
            diagnosis_job: completedJob,
          });
        } finally {
          inFlight -= 1;
        }
      }),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: { crew_state_version: 3, diagnosis_job: runningJob },
      })),
    });

    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: new QueryClient(),
      tenantId: "tenant-1",
    });
    await waitFor(() => {
      expect(getCount).toBe(1);
    });

    await cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: new QueryClient(),
      tenantId: "tenant-1",
    });

    // First poll's AbortSignal MUST have been aborted, and no 2nd GET overlaps it.
    expect(observedSignals[0]?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 45));
    expect(maxConcurrent).toBe(1);
    expect(getCount).toBe(1);

    // Once stale poll #1 settles, its payload is ignored and poll #2 runs single-flight.
    poll1.resolve(makeOverview({ diagnosis_job: runningJob }));
    await waitFor(() => {
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");
    });
    expect(maxConcurrent).toBe(1);
    expect(getCount).toBe(2);

    // Parts B1..B3: pendingCancel with 202 drop or 202 already-completed + follow-up GET failure MUST NOT silently turn idle.
    const pendingCancelCases = [
      {
        expectedCode: "CREW_CANCEL_FAILED",
        expectedPhase: "failed" as const,
        makeCaseAdapter: (
          deferred: ReturnType<typeof createDeferred<CrewStartDiagnosisResult>>,
        ) =>
          makeAdapter({
            getOverview: vi.fn(async () => {
              throw new TeamHubTransportError("offline");
            }),
            startDiagnosis: vi.fn(() => deferred.promise),
          }),
        settle: (
          deferred: ReturnType<typeof createDeferred<CrewStartDiagnosisResult>>,
        ) => deferred.reject(new TeamHubTransportError("202 dropped")),
      },
      {
        expectedCode: "CREW_CANCEL_FAILED",
        expectedPhase: "running" as const,
        makeCaseAdapter: (
          deferred: ReturnType<typeof createDeferred<CrewStartDiagnosisResult>>,
        ) =>
          makeAdapter({
            cancelDiagnosis: vi.fn(async () => {
              throw new TeamHubTransportError("cancel 503");
            }),
            getOverview: vi.fn(async () =>
              makeOverview({ diagnosis_job: runningJob }),
            ),
            startDiagnosis: vi.fn(() => deferred.promise),
          }),
        settle: (
          deferred: ReturnType<typeof createDeferred<CrewStartDiagnosisResult>>,
        ) => deferred.reject(new TeamHubTransportError("202 dropped")),
      },
      {
        expectedCode: "CREW_OVERVIEW_SYNC_MISMATCH",
        expectedPhase: "failed" as const,
        makeCaseAdapter: (
          deferred: ReturnType<typeof createDeferred<CrewStartDiagnosisResult>>,
        ) =>
          makeAdapter({
            getOverview: vi.fn(async () => {
              throw new TeamHubTransportError("follow-up overview failed");
            }),
            startDiagnosis: vi.fn(() => deferred.promise),
          }),
        settle: (
          deferred: ReturnType<typeof createDeferred<CrewStartDiagnosisResult>>,
        ) =>
          deferred.resolve({
            kind: "accepted",
            response: { crew_state_version: 3, diagnosis_job: completedJob },
          }),
      },
    ];
    for (const tc of pendingCancelCases) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(20);
      const startDeferred = createDeferred<CrewStartDiagnosisResult>();
      const caseAdapter = tc.makeCaseAdapter(startDeferred);
      const caseQc = new QueryClient();
      const runP = startCrewDiagnosis({
        accountId: "acct-1",
        adapter: caseAdapter,
        queryClient: caseQc,
        tenantId: "tenant-1",
      });
      const cancelP = cancelCrewDiagnosis({
        accountId: "acct-1",
        adapter: caseAdapter,
        queryClient: caseQc,
        tenantId: "tenant-1",
      });
      tc.settle(startDeferred);
      await Promise.all([runP, cancelP]);
      expect(caseAdapter.getOverview).toHaveBeenCalledTimes(1);
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe(tc.expectedPhase);
      expect(snap.error?.code).toBe(tc.expectedCode);
      if (tc.expectedPhase === "running") {
        expect(caseAdapter.cancelDiagnosis).toHaveBeenCalledWith("tenant-1", {
          job_id: runningJob.job_id,
        });
        expect(snap.job?.job_id).toBe(runningJob.job_id);
      }
    }

    // Part C: Cancel in flight while focus refresh consumes completed(J)/S2 ->
    // late cancel=false (stale running) AND late cancel error MUST NEVER roll back to running.
    for (const mode of ["stale_running", "reject"] as const) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(25);
      const qcC = new QueryClient();
      const cancelDeferred = createDeferred<{
        readonly cancelled: boolean;
        readonly diagnosis_job?: CrewDiagnosisJob;
      }>();
      const adapterC = makeAdapter({
        cancelDiagnosis: vi.fn(() => cancelDeferred.promise),
        getOverview: vi.fn(async () =>
          makeOverview({ active_suggestion: s2, diagnosis_job: completedJob }),
        ),
        startDiagnosis: vi.fn(async () => ({
          kind: "accepted" as const,
          response: { crew_state_version: 3, diagnosis_job: runningJob },
        })),
      });

      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterC,
        queryClient: qcC,
        tenantId: "tenant-1",
      });

      const cancelPromise = cancelCrewDiagnosis({
        accountId: "acct-1",
        adapter: adapterC,
        queryClient: qcC,
        tenantId: "tenant-1",
      });
      expect(getCrewDiagnosisSnapshot(scopeKey).cancelling).toBe(true);

      // Focus refresh settles completed(J)/S2 into real QueryClient + store while cancel is still pending.
      const completedOverview = makeOverview({
        active_suggestion: s2,
        diagnosis_job: completedJob,
      });
      qcC.setQueryData(overviewKey, completedOverview);
      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter: adapterC,
        overview: completedOverview,
        queryClient: qcC,
        tenantId: "tenant-1",
      });
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");
      expect(getCrewDiagnosisSnapshot(scopeKey).completedSuggestionId).toBe(
        s2.id,
      );

      // Now settle the late cancel response/error.
      if (mode === "stale_running") {
        cancelDeferred.resolve({
          cancelled: false,
          diagnosis_job: runningJob,
        });
      } else {
        cancelDeferred.reject(new TeamHubTransportError("late cancel timeout"));
      }
      await cancelPromise;

      const finalSnap = getCrewDiagnosisSnapshot(scopeKey);
      expect(finalSnap.phase).toBe("ready");
      expect(finalSnap.cancelling).toBe(false);
      expect(finalSnap.error).toBeNull();
      expect(finalSnap.completedSuggestionId).toBe(s2.id);
      expect(
        qcC.getQueryData<CrewOverview>(overviewKey)?.diagnosis_job?.status,
      ).toBe("completed");
    }
  });

  it("F4: dismissing a poll-error pill never marks a running job consumed, and old suggestion snooze/apply never consumes a newer running job", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const s1 = makeSuggestion("csug_f4_s1");
    const runningJob = makeJob("cjob_f4_rejoin", {
      started_at: "2026-12-16T04:00:00Z",
      updated_at: "2026-12-16T04:00:01Z",
    });
    const completedJob = makeJob("cjob_f4_rejoin", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T04:00:00Z",
      status: "completed",
      suggestion_id: s1.id,
      updated_at: "2026-12-16T04:00:05Z",
    });

    // Part A: 5 consecutive poll errors -> dismiss pill -> retry same params rejoining SAME job_id -> completes cleanly to ready.
    setCrewDiagnosisPollIntervalForTests(10);
    let failPolls = true;
    const adapterA = makeAdapter({
      getOverview: vi.fn(async () => {
        if (failPolls) {
          throw new TeamHubTransportError("transient network drop");
        }
        return makeOverview({
          active_suggestion: s1,
          diagnosis_job: completedJob,
        });
      }),
      startDiagnosis: vi.fn(async () => ({
        kind: "accepted" as const,
        response: { crew_state_version: 3, diagnosis_job: runningJob },
      })),
    });

    const qcA = new QueryClient();
    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: qcA,
      tenantId: "tenant-1",
    });
    await waitFor(() => {
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    });

    dismissCrewBackgroundPill(scopeKey);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");

    // Network recovers; user retries with same params and backend rejoins cjob_f4_rejoin.
    failPolls = false;
    await startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: qcA,
      tenantId: "tenant-1",
    });
    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s1.id);
    });

    // Part B: Snoozing OR applying old suggestion S_old MUST NOT consume a newly started running job J_new.
    for (const actionKind of ["snooze", "apply"] as const) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(20);
      const sOld = makeSuggestion(`csug_f4_old_${actionKind}`, {
        headline: `Old Proposal ${actionKind}`,
      });
      const sNew = makeSuggestion(`csug_f4_new_${actionKind}`, {
        headline: `Fresh Proposal ${actionKind}`,
      });
      const newRunningJob = makeJob(`cjob_f4_new_${actionKind}`, {
        started_at: "2026-12-16T04:10:00Z",
        template_lens: "expert_panel",
        updated_at: "2026-12-16T04:10:01Z",
      });
      const newCompletedJob = makeJob(`cjob_f4_new_${actionKind}`, {
        stage: "saving_suggestion",
        started_at: "2026-12-16T04:10:00Z",
        status: "completed",
        suggestion_id: sNew.id,
        template_lens: "expert_panel",
        updated_at: "2026-12-16T04:10:04Z",
      });
      const snoozeDeferred = createDeferred<{
        readonly preferences: CrewOverview["preferences"];
        readonly suggestion: CrewSuggestion;
      }>();
      const applyDeferred = createDeferred<{
        readonly applied_operation_ids: string[];
        readonly crew_state_version: number;
        readonly groups: CrewOverview["groups"];
        readonly revision: CrewOverview["recent_revisions"][number];
        readonly scenarios: CrewOverview["scenarios"];
        readonly suggestion: CrewSuggestion;
        readonly unchanged_guarantees: CrewSuggestion["unchanged_guarantees"];
      }>();
      let completeNew = false;
      const revision = makeRevision("crev_f4_old", sOld.id);
      const adapterB = makeAdapter({
        actOnSuggestion: vi.fn(() => snoozeDeferred.promise),
        applySuggestion: vi.fn(() => applyDeferred.promise),
        getOverview: vi.fn(async () =>
          completeNew
            ? makeOverview({
                active_suggestion: sNew,
                diagnosis_job: newCompletedJob,
              })
            : makeOverview({
                active_suggestion: sOld,
                diagnosis_job:
                  getCrewDiagnosisSnapshot(scopeKey).job?.job_id ===
                  newRunningJob.job_id
                    ? newRunningJob
                    : undefined,
              }),
        ),
        getRevisionReview: vi.fn(async () => revision.review),
        startDiagnosis: vi.fn(async () => ({
          kind: "accepted" as const,
          response: { crew_state_version: 3, diagnosis_job: newRunningJob },
        })),
      });

      const viewB = renderWithRealQueryClient(
        <CrewOrganizerDialog
          accountId="acct-1"
          adapter={adapterB}
          intent={{ entry: "manual" }}
          onClose={() => undefined}
          tenantId="tenant-1"
        />,
      );
      await screen.findByText(`Old Proposal ${actionKind}`);

      if (actionKind === "snooze") {
        fireEvent.click(screen.getByTestId("crew-dialog-snooze"));
      } else {
        fireEvent.click(screen.getByTestId("crew-review-selected-button"));
        fireEvent.click(await screen.findByTestId("crew-confirm-apply-button"));
      }

      // While old suggestion mutation is in flight, a new diagnosis job J_new starts.
      await act(async () => {
        await startCrewDiagnosis({
          accountId: "acct-1",
          adapter: adapterB,
          queryClient: viewB.queryClient,
          templateLens: "expert_panel",
          tenantId: "tenant-1",
        });
      });
      expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
        newRunningJob.job_id,
      );

      // Old suggestion mutation succeeds; it MUST NOT mark J_new consumed.
      await act(async () => {
        if (actionKind === "snooze") {
          snoozeDeferred.resolve({
            preferences: makeOverview().preferences,
            suggestion: { ...sOld, status: "snoozed" },
          });
        } else {
          applyDeferred.resolve({
            applied_operation_ids: ["op-entry"],
            crew_state_version: 4,
            groups: [],
            revision,
            scenarios: [],
            suggestion: { ...sOld, status: "applied" },
            unchanged_guarantees: [{ code: "history_preserved" }],
          });
        }
        await Promise.resolve();
      });

      completeNew = true;
      await screen.findByText(`Fresh Proposal ${actionKind}`);
      expect(getCrewDiagnosisSnapshot(scopeKey).completedSuggestionId).toBe(
        sNew.id,
      );
      viewB.unmount();
    }
  });

  it("F5: preserves unchecked draft and Reopen button after snooze even when real QueryClient overview refresh returns active_suggestion=undefined with snoozed item in recent_suggestions", async () => {
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const sug = makeSuggestion("csug_f5_snooze", {
      headline: "Snooze Draft Preservation",
    });
    let phase: "proposed" | "snoozed" = "proposed";

    const adapter = makeAdapter({
      actOnSuggestion: vi.fn(async (_tenantId, _sugId, body) => {
        if (body.action === "snooze") {
          phase = "snoozed";
          return {
            preferences: makeOverview().preferences,
            suggestion: { ...sug, status: "snoozed" as const },
          };
        }
        phase = "proposed";
        return {
          preferences: makeOverview().preferences,
          suggestion: { ...sug, status: "proposed" as const },
        };
      }),
      getOverview: vi.fn(async () => {
        if (phase === "snoozed") {
          // Matches TeamHub service.go:292-298: only `proposed` goes in active_suggestion.
          return makeOverview({
            active_suggestion: undefined,
            recent_suggestions: [{ ...sug, status: "snoozed" }],
          });
        }
        return makeOverview({
          active_suggestion: sug,
          recent_suggestions: [sug],
        });
      }),
    });

    const view = renderWithRealQueryClient(
      <CrewOrganizerDialog
        accountId="acct-1"
        adapter={adapter}
        intent={{ entry: "manual" }}
        onClose={() => undefined}
        tenantId="tenant-1"
      />,
    );

    await screen.findByTestId("crew-diff-list");

    // Uncheck op-role-b before clicking Not now.
    const roleCheckbox = document.querySelector(
      '[data-crew-checkbox="op-role-b"]',
    ) as HTMLInputElement;
    expect(roleCheckbox.checked).toBe(true);
    fireEvent.click(roleCheckbox);
    expect(roleCheckbox.checked).toBe(false);

    // Click "Not now" -> paused step.
    fireEvent.click(screen.getByTestId("crew-dialog-snooze"));
    await screen.findByTestId("crew-paused-footer");
    expect(screen.getByTestId("crew-reopen-button")).toBeInTheDocument();

    // Simulate real window-focus overview refresh via real QueryClient.
    await act(async () => {
      await view.queryClient.refetchQueries({ queryKey: overviewKey });
    });

    // Verify real QueryClient cache actually holds active_suggestion: undefined.
    const refreshedCache =
      view.queryClient.getQueryData<CrewOverview>(overviewKey);
    expect(refreshedCache?.active_suggestion).toBeUndefined();
    expect(refreshedCache?.recent_suggestions[0]?.status).toBe("snoozed");

    // Reopen button MUST remain visible (not downgraded to Recalculate).
    expect(screen.getByTestId("crew-paused-footer")).toBeInTheDocument();
    expect(screen.getByTestId("crew-reopen-button")).toBeInTheDocument();
    expect(
      screen.queryByTestId("crew-reopen-refresh-button"),
    ).not.toBeInTheDocument();

    // Click Reopen -> returns to preview with op-role-b STILL unchecked!
    fireEvent.click(screen.getByTestId("crew-reopen-button"));
    await screen.findByTestId("crew-diff-list");
    expect(
      (
        document.querySelector(
          '[data-crew-checkbox="op-role-b"]',
        ) as HTMLInputElement
      ).checked,
    ).toBe(false);
    expect(
      (
        document.querySelector(
          '[data-crew-checkbox="op-entry"]',
        ) as HTMLInputElement
      ).checked,
    ).toBe(true);
    view.unmount();
  });

  it("F6: decouples cleanup from sibling unmount order and immediately replaces hanging local_* with real server running job + polling on remount", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const s1 = makeSuggestion("csug_f6_done");
    const serverRunningJob: CrewDiagnosisJob = {
      job_id: "cjob_f6_real",
      stage: "analyzing_model",
      started_at: "2026-12-16T05:00:00Z",
      status: "running",
      template_lens: "auto",
      updated_at: "2026-12-16T05:00:01Z",
    };
    const serverCompletedJob: CrewDiagnosisJob = {
      ...serverRunningJob,
      stage: "saving_suggestion",
      status: "completed",
      suggestion_id: s1.id,
      updated_at: "2026-12-16T05:00:05Z",
    };

    const hangingStart = createDeferred<CrewStartDiagnosisResult>();
    let remounted = false;
    let postRemountPolls = 0;
    const adapter = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!remounted) {
          return makeOverview();
        }
        postRemountPolls += 1;
        if (postRemountPolls === 1) {
          return makeOverview({ diagnosis_job: serverRunningJob });
        }
        return makeOverview({
          active_suggestion: s1,
          diagnosis_job: serverCompletedJob,
        });
      }),
      startDiagnosis: vi.fn(() => hangingStart.promise),
    });

    function OrderedUnmountHarness() {
      const [showHost, setShowHost] = useState(true);
      const [showDialog, setShowDialog] = useState(true);
      return (
        <>
          <button
            data-testid="unmount-host"
            onClick={() => setShowHost(false)}
            type="button"
          >
            Unmount Host
          </button>
          <button
            data-testid="unmount-dialog"
            onClick={() => setShowDialog(false)}
            type="button"
          >
            Unmount Dialog
          </button>
          <button
            data-testid="remount-host"
            onClick={() => {
              remounted = true;
              setShowHost(true);
            }}
            type="button"
          >
            Remount Host
          </button>
          {showHost ? (
            <CrewShellHost
              accountId="acct-1"
              adapter={adapter}
              mode="background"
              onOpenOrganizer={() => setShowDialog(true)}
              tenantId="tenant-1"
            />
          ) : null}
          {showDialog ? (
            <CrewOrganizerDialog
              accountId="acct-1"
              adapter={adapter}
              intent={{ entry: "manual" }}
              onClose={() => setShowDialog(false)}
              tenantId="tenant-1"
            />
          ) : null}
        </>
      );
    }

    const view = renderWithRealQueryClient(<OrderedUnmountHarness />);
    fireEvent.click(await screen.findByTestId("crew-start-diagnose-button"));
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toMatch(/^local_/);

    // Unmount CrewShellHost FIRST while dialog is STILL open, then close dialog SECOND.
    fireEvent.click(screen.getByTestId("unmount-host"));
    fireEvent.click(screen.getByTestId("unmount-dialog"));

    // Both consumers gone -> local_1 cleaned up regardless of sibling unmount order.
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");
    expect(getCrewDiagnosisSnapshot(scopeKey).job).toBeNull();

    // Remount host WITHOUT any manual invalidateQueries (React Query cache is
    // still within its 20s staleTime) -> unreconciledPendingStart forces a live
    // server reconciliation GET, adopts cjob_f6_real, and polls to completion!
    fireEvent.click(screen.getByTestId("remount-host"));

    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.job?.job_id).toBe("cjob_f6_real");
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s1.id);
    });
    expect(postRemountPolls).toBeGreaterThanOrEqual(2);
    expect(
      view.queryClient.getQueryData<CrewOverview>(
        crewOverviewQueryKey("tenant-1", "acct-1"),
      )?.active_suggestion?.id,
    ).toBe(s1.id);
    view.unmount();

    // Also prove the direct hydration invariant: even while a local_* pendingStart
    // is actively hanging without unmounting, receiving a real server running job
    // immediately replaces local_* and starts live polling.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(15);
    const hangingStart2 = createDeferred<CrewStartDiagnosisResult>();
    let directPollCount = 0;
    const adapter2 = makeAdapter({
      getOverview: vi.fn(async () => {
        directPollCount += 1;
        return makeOverview({
          active_suggestion: s1,
          diagnosis_job: serverCompletedJob,
        });
      }),
      startDiagnosis: vi.fn(() => hangingStart2.promise),
    });
    const qc2 = new QueryClient();
    void startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapter2,
      queryClient: qc2,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toMatch(/^local_/);

    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapter2,
      overview: makeOverview({ diagnosis_job: serverRunningJob }),
      queryClient: qc2,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe("cjob_f6_real");

    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s1.id);
    });
    expect(directPollCount).toBeGreaterThanOrEqual(1);
  });

  it("F7: aligns parent upsert_scenario inline editor Select value with title and avatar via resolveScenarioEntryHelper in non-conflict state, while keeping own value visible on conflict", () => {
    const helpers = makeHelpers();
    const ops: CrewProposedOperation[] = [
      {
        after_summary: "Set Gamma Ops as entry",
        before_summary: "None",
        evidence_ids: ["ev-1"],
        impact_scope: "New tasks",
        kind: "upsert_scenario",
        operation_id: "op-parent",
        payload: {
          entry_agent_actor_id: "actor-c",
          scenario_key: "sc_align",
          scenario_name: "Release Pipeline",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-c",
        target_kind: "scenario",
        target_label: "Release Pipeline",
        template_lens: "expert_panel",
      },
      {
        after_summary: "Assign Beta Guard role",
        before_summary: "Manual",
        evidence_ids: ["ev-1"],
        impact_scope: "New tasks",
        kind: "set_scenario_role",
        operation_id: "op-role",
        payload: {
          handoff_mode: "ask_user_first",
          responsibility: "Audit PRs",
          role_kind: "specialist",
          scenario_key: "sc_align",
          scenario_name: "Release Pipeline",
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-b",
        target_kind: "helper",
        target_label: "Beta Guard",
        template_lens: "expert_panel",
      },
    ];

    // Non-conflict: parent default is actor-c (Gamma Ops), role overrides entry to actor-b (Beta Guard).
    const nonConflictOverrides = {
      "op-role": { entryAgentActorId: "actor-b" },
    };
    const nonConflictPlan = evaluateEffectiveCrewPlan({
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: nonConflictOverrides,
      selectedIds: new Set(["op-parent", "op-role"]),
    });

    function InteractiveDiffHarness() {
      const [editingId, setEditingId] = useState<string | null>(null);
      return (
        <CrewDiffList
          editingOperationId={editingId}
          helpers={helpers}
          onSetEditingOperation={setEditingId}
          onSetOverride={() => undefined}
          onToggleOperation={() => undefined}
          operations={ops}
          overridesByOperationId={nonConflictOverrides}
          plan={nonConflictPlan}
          selectedIds={new Set(["op-parent", "op-role"])}
        />
      );
    }

    const view1 = renderWithRealQueryClient(<InteractiveDiffHarness />);

    const parentRow = view1.container.querySelector(
      '[data-crew-row-id="op-parent"]',
    ) as HTMLElement;
    expect(
      parentRow.querySelector('[data-crew-entity-name="op-parent"]')
        ?.textContent,
    ).toBe("Beta Guard");
    expect(
      within(parentRow).getByRole("img", { name: /Beta Guard/i }),
    ).toBeInTheDocument();

    // Click the real Adjust button to open the parent inline editor.
    fireEvent.click(
      parentRow.querySelector(
        '[data-crew-edit-row="op-parent"]',
      ) as HTMLElement,
    );
    const editor1 = within(parentRow).getByTestId("crew-row-editor-op-parent");
    const select1 = within(editor1).getByRole("combobox", { name: "Helper" });
    expect(select1).toHaveAttribute("value", "actor-b");
    expect(select1.textContent).toContain("Beta Guard");
    expect(select1.textContent).not.toContain("Gamma Ops");
    view1.unmount();

    // Conflict state: parent explicitly overrides actor-c AND role overrides actor-b ->
    // parent editor exposes its own conflicting choice (actor-c) so the user can resolve it.
    const conflictOverrides = {
      "op-parent": { entryAgentActorId: "actor-c" },
      "op-role": { entryAgentActorId: "actor-b" },
    };
    const conflictPlan = evaluateEffectiveCrewPlan({
      helpers,
      helpersLoaded: true,
      operations: ops,
      overridesByOperationId: conflictOverrides,
      selectedIds: new Set(["op-parent", "op-role"]),
    });

    const view2 = renderWithRealQueryClient(
      <CrewDiffList
        editingOperationId="op-parent"
        helpers={helpers}
        onSetEditingOperation={() => undefined}
        onSetOverride={() => undefined}
        onToggleOperation={() => undefined}
        operations={ops}
        overridesByOperationId={conflictOverrides}
        plan={conflictPlan}
        selectedIds={new Set(["op-parent", "op-role"])}
      />,
    );

    const editor2 = screen.getByTestId("crew-row-editor-op-parent");
    const select2 = within(editor2).getByRole("combobox", { name: "Helper" });
    expect(select2).toHaveAttribute("value", "actor-c");
    expect(select2.textContent).toContain("Gamma Ops");
    view2.unmount();
  });
});

describe("PR #1392 R3 closure invariants (P1 + P2-1..P2-5)", () => {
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

  it("R3-P1: never cancels a foreign different-parameter job J2 during pending cancel, still cancels delayed J1 202, and enforces strict parameter-signature matching on 202-drop reconcile", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");

    // Part A: Client A starts expert_panel (J1, 202 pending) and clicks Cancel;
    // Client B's life_wheel (J2, running) hydrates first -> MUST NOT cancel J2
    // and MUST NOT drop J1's delayed 202 (still sends targeted cancel for J1).
    const j1StartDeferred = createDeferred<CrewStartDiagnosisResult>();
    const j1Running = makeJob("cjob_r3_p1_j1", {
      started_at: "2026-12-16T06:00:00Z",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T06:00:01Z",
    });
    const j2Running = makeJob("cjob_r3_p1_j2", {
      focus_areas: ["health", "career"],
      started_at: "2026-12-16T06:00:02Z",
      template_ids: ["life_wheel"],
      template_lens: "life_wheel",
      updated_at: "2026-12-16T06:00:03Z",
    });
    const s2 = makeSuggestion("csug_r3_p1_s2", {
      headline: "Foreign J2 Result",
      template_lens: "life_wheel",
    });
    const j2Completed = makeJob("cjob_r3_p1_j2", {
      focus_areas: ["health", "career"],
      stage: "saving_suggestion",
      started_at: "2026-12-16T06:00:02Z",
      status: "completed",
      suggestion_id: s2.id,
      template_ids: ["life_wheel"],
      template_lens: "life_wheel",
      updated_at: "2026-12-16T06:00:08Z",
    });

    let allowJ2Complete = false;
    const cancelCalls: Array<{ readonly job_id?: string }> = [];
    const adapterA = makeAdapter({
      cancelDiagnosis: vi.fn(async (_tenantId, body) => {
        cancelCalls.push(body ?? {});
        // Server already replaced J1 with J2.
        return {
          cancelled: false,
          diagnosis_job: j2Running,
        };
      }),
      getOverview: vi.fn(async () =>
        allowJ2Complete
          ? makeOverview({ active_suggestion: s2, diagnosis_job: j2Completed })
          : makeOverview({ diagnosis_job: j2Running }),
      ),
      startDiagnosis: vi.fn(() => j1StartDeferred.promise),
    });

    const qcA = new QueryClient();
    const startP = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: qcA,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    const cancelP = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: qcA,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).cancelling).toBe(true);

    // Foreign J2 (life_wheel) hydrates while J1's 202 is still pending.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterA,
      overview: makeOverview({ diagnosis_job: j2Running }),
      queryClient: qcA,
      tenantId: "tenant-1",
    });

    // J2 MUST NOT be cancelled and MUST be adopted cleanly with cancelling=false.
    expect(cancelCalls).toEqual([]);
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j2Running.job_id,
    );
    expect(getCrewDiagnosisSnapshot(scopeKey).activeLens).toBe("life_wheel");
    expect(getCrewDiagnosisSnapshot(scopeKey).cancelling).toBe(false);

    // Now J1's delayed 202 arrives -> MUST send targeted cancel ONLY for J1!
    j1StartDeferred.resolve({
      kind: "accepted",
      response: { crew_state_version: 3, diagnosis_job: j1Running },
    });
    await Promise.all([startP, cancelP]);

    expect(cancelCalls).toEqual([{ job_id: j1Running.job_id }]);
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j2Running.job_id,
    );
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");

    // J2 finishes cleanly without interference from J1's cancel.
    allowJ2Complete = true;
    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s2.id);
    });
    expect(
      qcA.getQueryData<CrewOverview>(overviewKey)?.active_suggestion?.id,
    ).toBe(s2.id);

    // Part B: 202 drop during cancel when server runs a DIFFERENT-parameter job
    // J2 (life_wheel vs expert_panel) -> 0 cancel calls, syncs J2 honestly, and
    // surfaces CREW_CANCEL_FAILED.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(50);
    const qcB = new QueryClient();
    const dropDeferredB = createDeferred<CrewStartDiagnosisResult>();
    const adapterB = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({ cancelled: true })),
      getOverview: vi.fn(async () =>
        makeOverview({ diagnosis_job: j2Running }),
      ),
      startDiagnosis: vi.fn(() => dropDeferredB.promise),
    });

    const startPB = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: qcB,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    const cancelPB = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: qcB,
      tenantId: "tenant-1",
    });
    dropDeferredB.reject(new TeamHubTransportError("202 dropped"));
    await Promise.all([startPB, cancelPB]);

    expect(adapterB.cancelDiagnosis).not.toHaveBeenCalled();
    const snapB = getCrewDiagnosisSnapshot(scopeKey);
    expect(snapB.phase).toBe("running");
    expect(snapB.cancelling).toBe(false);
    expect(snapB.job?.job_id).toBe(j2Running.job_id);
    expect(snapB.activeLens).toBe("life_wheel");
    expect(snapB.error?.code).toBe("CREW_CANCEL_FAILED");

    // Part C: 202 drop during cancel when start carried reopenSuggestionId ->
    // cannot confirm reopenSuggestionId from overview.diagnosis_job alone ->
    // MUST NOT cancel blindly, adopts server job + surfaces CREW_CANCEL_FAILED.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(50);
    const qcC = new QueryClient();
    const dropDeferredC = createDeferred<CrewStartDiagnosisResult>();
    const adapterC = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({ cancelled: true })),
      getOverview: vi.fn(async () =>
        makeOverview({ diagnosis_job: j1Running }),
      ),
      startDiagnosis: vi.fn(() => dropDeferredC.promise),
    });

    const startPC = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterC,
      queryClient: qcC,
      reopenSuggestionId: "csug_prev_reopen",
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    const cancelPC = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterC,
      queryClient: qcC,
      tenantId: "tenant-1",
    });
    dropDeferredC.reject(new TeamHubTransportError("202 dropped"));
    await Promise.all([startPC, cancelPC]);

    expect(adapterC.cancelDiagnosis).not.toHaveBeenCalled();
    const snapC = getCrewDiagnosisSnapshot(scopeKey);
    expect(snapC.phase).toBe("running");
    expect(snapC.cancelling).toBe(false);
    expect(snapC.job?.job_id).toBe(j1Running.job_id);
    expect(snapC.error?.code).toBe("CREW_CANCEL_FAILED");

    // Part D: 202 drop during cancel when normalized life_wheel focusAreas
    // match (order-independent) -> DOES send targeted cancel({ job_id: J2 })
    // and settles cleanly to idle.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(50);
    const qcD = new QueryClient();
    const dropDeferredD = createDeferred<CrewStartDiagnosisResult>();
    const adapterD = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({
        cancelled: true,
        diagnosis_job: { ...j2Running, status: "cancelled" as const },
      })),
      getOverview: vi.fn(async () =>
        makeOverview({ diagnosis_job: j2Running }),
      ),
      startDiagnosis: vi.fn(() => dropDeferredD.promise),
    });

    const startPD = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterD,
      focusAreas: ["career", "health"],
      queryClient: qcD,
      templateLens: "life_wheel",
      tenantId: "tenant-1",
    });
    const cancelPD = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterD,
      queryClient: qcD,
      tenantId: "tenant-1",
    });
    dropDeferredD.reject(new TeamHubTransportError("202 dropped"));
    await Promise.all([startPD, cancelPD]);

    expect(adapterD.cancelDiagnosis).toHaveBeenCalledTimes(1);
    expect(adapterD.cancelDiagnosis).toHaveBeenCalledWith("tenant-1", {
      job_id: j2Running.job_id,
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");
    expect(getCrewDiagnosisSnapshot(scopeKey).error).toBeNull();
  });

  it("R3-P2-2: protects QueryClient cache from late focus queryFn GET returning running/S1 after completed/S2 AND caps cancel+focus concurrent GETs at 1", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_p22_s1", { headline: "Stale S1 Headline" });
    const s2 = makeSuggestion("csug_p22_s2", { headline: "Fresh S2 Headline" });
    const runningJob = makeJob("cjob_p22_1", {
      started_at: "2026-12-16T06:10:00Z",
      template_lens: "expert_panel",
      updated_at: "2026-12-16T06:10:01Z",
    });
    const completedJob = makeJob("cjob_p22_1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T06:10:00Z",
      status: "completed",
      suggestion_id: s2.id,
      template_lens: "expert_panel",
      updated_at: "2026-12-16T06:10:06Z",
    });

    // Part A: Focus refresh queryFn GET starts first and resolves LATE with
    // running/S1 after QueryClient cache has already advanced to completed/S2.
    const slowFocusGet = createDeferred<CrewOverview>();
    let getCall = 0;
    const adapterA = makeAdapter({
      getOverview: vi.fn(async () => {
        getCall += 1;
        if (getCall === 1) {
          return makeOverview({
            active_suggestion: s1,
            diagnosis_job: runningJob,
          });
        }
        return slowFocusGet.promise;
      }),
    });

    const viewA = renderWithRealQueryClient(
      <CrewShellHost
        accountId="acct-1"
        adapter={adapterA}
        intent={{ entry: "manual" }}
        mode="workspace"
        onClose={() => undefined}
        onOpenOrganizer={() => undefined}
        rooms={[]}
        tenantId="tenant-1"
      />,
    );

    await screen.findByTestId("crew-analysis-progress");

    // Trigger focus refresh queryFn GET #2 (stays pending).
    const refetchPromise = viewA.queryClient.refetchQueries({
      queryKey: overviewKey,
    });
    await waitFor(() => {
      expect(getCall).toBe(2);
    });

    // Meanwhile faster completion writes completed(J)/S2 into QueryClient + store.
    await act(async () => {
      const completedOv = makeOverview({
        active_suggestion: s2,
        diagnosis_job: completedJob,
      });
      viewA.queryClient.setQueryData(overviewKey, completedOv);
      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter: adapterA,
        overview: completedOv,
        queryClient: viewA.queryClient,
        tenantId: "tenant-1",
      });
    });

    await screen.findByText("Fresh S2 Headline");

    // Late focus GET resolves with stale running(J)/S1 -> MUST NOT overwrite cache!
    await act(async () => {
      slowFocusGet.resolve(
        makeOverview({
          active_suggestion: s1,
          diagnosis_job: runningJob,
        }),
      );
      await refetchPromise;
    });

    const finalCached =
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey);
    expect(finalCached?.diagnosis_job?.status).toBe("completed");
    expect(finalCached?.active_suggestion?.id).toBe(s2.id);
    expect(screen.getByText("Fresh S2 Headline")).toBeInTheDocument();
    expect(screen.queryByText("Stale S1 Headline")).not.toBeInTheDocument();
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");
    viewA.unmount();

    // Part B: Cancel + focus refresh racing concurrently on the same scope ->
    // peak concurrent GET /overview MUST NEVER exceed 1.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const pollGate = createDeferred<CrewOverview>();
    let inFlightB = 0;
    let maxConcurrentB = 0;
    let totalGetsB = 0;
    const adapterB = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({
        cancelled: false,
      })),
      getOverview: vi.fn(async () => {
        totalGetsB += 1;
        inFlightB += 1;
        maxConcurrentB = Math.max(maxConcurrentB, inFlightB);
        try {
          if (totalGetsB === 1) {
            return makeOverview({
              active_suggestion: s1,
              diagnosis_job: runningJob,
            });
          }
          if (totalGetsB === 2) {
            // Deliberately ignore AbortSignal to stress single-flight across cancel+focus.
            return await pollGate.promise;
          }
          return makeOverview({
            active_suggestion: s2,
            diagnosis_job: completedJob,
          });
        } finally {
          inFlightB -= 1;
        }
      }),
    });

    const viewB = renderWithRealQueryClient(
      <CrewShellHost
        accountId="acct-1"
        adapter={adapterB}
        mode="background"
        onOpenOrganizer={() => undefined}
        tenantId="tenant-1"
      />,
    );

    // Wait for poll #2 to be in flight.
    await waitFor(() => {
      expect(totalGetsB).toBe(2);
    });

    // Fire cancel AND focus refresh concurrently while GET #2 is still in flight.
    const cancelPromiseB = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: viewB.queryClient,
      tenantId: "tenant-1",
    });
    const focusPromiseB = viewB.queryClient.refetchQueries({
      queryKey: overviewKey,
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(maxConcurrentB).toBe(1);

    // Release GET #2 -> follow-up GET runs strictly serialized and settles to completed/S2.
    await act(async () => {
      pollGate.resolve(
        makeOverview({ active_suggestion: s1, diagnosis_job: runningJob }),
      );
      await Promise.all([cancelPromiseB, focusPromiseB]);
    });

    await waitFor(() => {
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");
    });
    expect(maxConcurrentB).toBe(1);
    expect(
      viewB.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s2.id);
    viewB.unmount();
  });

  it("R3-P2-3: preserves pendingCancelIntent across stale focus hydrations (empty or running) while 202-drop reconcile GET is in flight and still cancels matching J1", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const j1Running = makeJob("cjob_p23_j1", {
      started_at: "2026-12-16T06:20:00Z",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T06:20:01Z",
    });

    const startDeferred = createDeferred<CrewStartDiagnosisResult>();
    const reconcileGate = createDeferred<CrewOverview>();
    const observedReconcileSignals: AbortSignal[] = [];

    const adapter = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({
        cancelled: true,
        diagnosis_job: { ...j1Running, status: "cancelled" as const },
      })),
      getOverview: vi.fn(async (_tenantId: string, signal?: AbortSignal) => {
        if (signal) observedReconcileSignals.push(signal);
        return reconcileGate.promise;
      }),
      startDiagnosis: vi.fn(() => startDeferred.promise),
    });

    const qc = new QueryClient();
    const startP = startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient: qc,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    const cancelP = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient: qc,
      tenantId: "tenant-1",
    });

    // 202 drops -> enters live reconcile GET (held open on reconcileGate).
    startDeferred.reject(new TeamHubTransportError("202 dropped"));
    await waitFor(() => {
      expect(adapter.getOverview).toHaveBeenCalledTimes(1);
    });

    // Stale focus hydration #1: missing diagnosis_job.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter,
      overview: makeOverview({ diagnosis_job: undefined }),
      queryClient: qc,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisSnapshot(scopeKey).cancelling).toBe(true);
    expect(observedReconcileSignals[0]?.aborted).toBe(false);

    // Stale focus hydration #2: running job snapshot.
    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter,
      overview: makeOverview({ diagnosis_job: j1Running }),
      queryClient: qc,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisSnapshot(scopeKey).cancelling).toBe(true);
    expect(observedReconcileSignals[0]?.aborted).toBe(false);

    // Now the live reconcile GET resolves with matching running J1 -> MUST cancel J1!
    reconcileGate.resolve(makeOverview({ diagnosis_job: j1Running }));
    await Promise.all([startP, cancelP]);

    expect(adapter.cancelDiagnosis).toHaveBeenCalledTimes(1);
    expect(adapter.cancelDiagnosis).toHaveBeenCalledWith("tenant-1", {
      job_id: j1Running.job_id,
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");
    expect(getCrewDiagnosisSnapshot(scopeKey).cancelling).toBe(false);
    expect(getCrewDiagnosisSnapshot(scopeKey).error).toBeNull();
  });

  it("R3-P2-4: guards snooze and dismiss cache and dialog step updates by targetSuggestionId so S1 completion never clobbers newer S2", async () => {
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");

    for (const actionKind of ["snooze", "opt_out"] as const) {
      resetCrewDiagnosisStoreForTests();
      const s1 = makeSuggestion(`csug_p24_s1_${actionKind}`, {
        headline: `Old S1 ${actionKind}`,
      });
      const baseS2 = makeSuggestion(`csug_p24_s2_${actionKind}`);
      const s2ScenarioName = `S2 Distinct Flow ${actionKind}`;
      const s2 = makeSuggestion(`csug_p24_s2_${actionKind}`, {
        headline: `New S2 ${actionKind}`,
        operations: baseS2.operations.map((op) => ({
          ...op,
          payload: {
            ...op.payload,
            scenario_name: s2ScenarioName,
          },
          target_label:
            op.kind === "upsert_scenario" ? s2ScenarioName : op.target_label,
        })),
      });
      const actionDeferred = createDeferred<{
        readonly preferences: CrewOverview["preferences"];
        readonly suggestion: CrewSuggestion;
      }>();
      let servedS2 = false;

      const adapter = makeAdapter({
        actOnSuggestion: vi.fn(() => actionDeferred.promise),
        getOverview: vi.fn(async () =>
          servedS2
            ? makeOverview({
                active_suggestion: s2,
                recent_suggestions: [s2, s1],
              })
            : makeOverview({
                active_suggestion: s1,
                recent_suggestions: [s1],
              }),
        ),
      });

      const view = renderWithRealQueryClient(
        <CrewOrganizerDialog
          accountId="acct-1"
          adapter={adapter}
          intent={{ entry: "manual" }}
          onClose={() => undefined}
          tenantId="tenant-1"
        />,
      );

      await screen.findByText(`Old S1 ${actionKind}`);

      // Trigger snooze or dismiss on S1 (stays in flight).
      fireEvent.click(
        screen.getByTestId(
          actionKind === "snooze" ? "crew-dialog-snooze" : "crew-dialog-optout",
        ),
      );

      // Cross-tab overview refresh replaces active_suggestion with S2 while S1 mutation is in flight.
      servedS2 = true;
      await act(async () => {
        await view.queryClient.refetchQueries({ queryKey: overviewKey });
      });
      await screen.findByText(`New S2 ${actionKind}`);

      // User unchecks op-role-b on S2 to verify S2's draft survives S1's late response.
      const s2RoleCheckbox = document.querySelector(
        '[data-crew-checkbox="op-role-b"]',
      ) as HTMLInputElement;
      expect(s2RoleCheckbox.checked).toBe(true);
      fireEvent.click(s2RoleCheckbox);
      expect(s2RoleCheckbox.checked).toBe(false);

      // Now S1's snooze/dismiss mutation succeeds!
      const s1UpdatedStatus =
        actionKind === "snooze" ? ("snoozed" as const) : ("dismissed" as const);
      await act(async () => {
        actionDeferred.resolve({
          preferences: {
            ...makeOverview().preferences,
            ...(actionKind === "opt_out" ? { proactive_enabled: false } : {}),
          },
          suggestion: { ...s1, status: s1UpdatedStatus },
        });
        await Promise.resolve();
      });

      // Cache MUST keep active_suggestion === S2 and ONLY update S1 in recent_suggestions.
      const cached = view.queryClient.getQueryData<CrewOverview>(overviewKey);
      expect(cached?.active_suggestion?.id).toBe(s2.id);
      expect(
        cached?.recent_suggestions.find((item) => item.id === s1.id)?.status,
      ).toBe(s1UpdatedStatus);

      // Dialog MUST stay on S2 preview (NOT paused or opted_out) with S2 draft intact.
      expect(screen.getByTestId("crew-diff-list")).toBeInTheDocument();
      expect(
        screen.getAllByText(new RegExp(s2ScenarioName)).length,
      ).toBeGreaterThan(0);
      expect(screen.queryByTestId("crew-paused-footer")).toBeNull();
      expect(screen.queryByTestId("crew-reenable-button")).toBeNull();
      expect(
        (
          document.querySelector(
            '[data-crew-checkbox="op-role-b"]',
          ) as HTMLInputElement
        ).checked,
      ).toBe(false);
      // Re-checking op-role-b restores S2's full headline (proving activeSuggestion is still S2).
      fireEvent.click(
        document.querySelector(
          '[data-crew-checkbox="op-role-b"]',
        ) as HTMLInputElement,
      );
      expect(screen.getByText(`New S2 ${actionKind}`)).toBeInTheDocument();

      view.unmount();
    }
  });

  it("R3-P2-5: resumes polling seamlessly after fast unmount/remount while old poll GET is still unwinding", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s2 = makeSuggestion("csug_p25_done", {
      headline: "Resumed Poll Result",
    });
    const runningJob = makeJob("cjob_p25_run", {
      started_at: "2026-12-16T06:30:00Z",
      template_lens: "expert_panel",
      updated_at: "2026-12-16T06:30:01Z",
    });
    const completedJob = makeJob("cjob_p25_run", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T06:30:00Z",
      status: "completed",
      suggestion_id: s2.id,
      template_lens: "expert_panel",
      updated_at: "2026-12-16T06:30:05Z",
    });

    const firstPollGate = createDeferred<CrewOverview>();
    let getCount = 0;
    let inFlight = 0;
    let maxConcurrent = 0;
    const adapter = makeAdapter({
      getOverview: vi.fn(async () => {
        getCount += 1;
        inFlight += 1;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        try {
          if (getCount === 1) {
            // Initial mount overview with already-running job.
            return makeOverview({ diagnosis_job: runningJob });
          }
          if (getCount === 2) {
            // Poll #1 ignores AbortSignal so it is still in flight across unmount+remount.
            return await firstPollGate.promise;
          }
          // Poll #2 (resumed after old poll #1 exits) delivers completion.
          return makeOverview({
            active_suggestion: s2,
            diagnosis_job: completedJob,
          });
        } finally {
          inFlight -= 1;
        }
      }),
    });

    function RemountRunningHostHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            data-testid="toggle-host"
            onClick={() => setMounted((v) => !v)}
            type="button"
          >
            Toggle Host
          </button>
          {mounted ? (
            <CrewShellHost
              accountId="acct-1"
              adapter={adapter}
              mode="background"
              onOpenOrganizer={() => undefined}
              tenantId="tenant-1"
            />
          ) : null}
        </>
      );
    }

    const view = renderWithRealQueryClient(<RemountRunningHostHarness />);

    // Wait for initial mount (GET #1) AND first poll (GET #2) to be in flight.
    await waitFor(() => {
      expect(getCount).toBe(2);
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");

    // Unmount host while poll #1 (GET #2) is still in flight, then IMMEDIATELY
    // remount with the exact same fresh QueryClient snapshot BEFORE GET #2 exits.
    fireEvent.click(screen.getByTestId("toggle-host"));
    fireEvent.click(screen.getByTestId("toggle-host"));

    // No overlapping 3rd GET may start while GET #2 is still unwinding.
    await new Promise((resolve) => setTimeout(resolve, 35));
    expect(maxConcurrent).toBe(1);
    expect(getCount).toBe(2);

    // Now GET #2 exits -> store MUST automatically schedule poll #2 (GET #3)
    // and transition cleanly to ready/S2 (never stuck in running after 1 poll).
    await act(async () => {
      firstPollGate.resolve(makeOverview({ diagnosis_job: runningJob }));
    });

    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s2.id);
    });
    expect(getCount).toBe(3);
    expect(maxConcurrent).toBe(1);
    expect(
      view.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s2.id);
    view.unmount();
  });
});
