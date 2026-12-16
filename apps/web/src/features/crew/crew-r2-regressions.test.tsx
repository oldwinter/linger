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
const DEFAULT_SCOPE = { accountId: "acct-1", tenantId: "tenant-1" } as const;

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
  const counts = {
    comparable_task_count: 0,
    manual_handoff_count: 0,
    reassignment_count: 0,
    repeat_reminder_count: 0,
    window_days: 14,
  };
  return {
    applied_at: "2026-12-16T04:10:02Z",
    applied_crew_version: 4,
    applied_operation_ids: ["op-entry"],
    base_crew_version: 3,
    id,
    review: {
      after: counts,
      before: {
        ...counts,
        comparable_task_count: 2,
        manual_handoff_count: 2,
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
  const mk = (
    actor_id: string,
    display_name: string,
    description: string,
  ): CrewHelperSummary => ({
    actor_id,
    description,
    display_name,
    eligible_for_crew: true,
    group_ids: [],
    scenario_ids: [],
    status: "active",
  });
  return [
    mk("actor-a", "Alpha Hub", "Primary entry assistant"),
    mk("actor-b", "Beta Guard", "Review specialist"),
    mk("actor-c", "Gamma Ops", "Release specialist"),
  ];
}

function makeSuggestion(
  id: string,
  overrides: Partial<CrewSuggestion> = {},
  scenarioName = "Release Flow",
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
          scenario_name: scenarioName,
          template_kind: "expert_panel",
        },
        selectable: true,
        target_actor_id: "actor-a",
        target_kind: "scenario",
        target_label: scenarioName,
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
          scenario_name: scenarioName,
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

type StartDeferred = ReturnType<
  typeof createDeferred<CrewStartDiagnosisResult>
>;

type MockCrewAdapter = CrewApiAdapter & {
  readonly actOnSuggestion: ReturnType<typeof vi.fn>;
  readonly applySuggestion: ReturnType<typeof vi.fn>;
  readonly cancelDiagnosis: ReturnType<typeof vi.fn>;
  readonly getOverview: ReturnType<typeof vi.fn>;
  readonly startDiagnosis: ReturnType<typeof vi.fn>;
};

function makeAdapter(overrides: Partial<CrewApiAdapter> = {}): MockCrewAdapter {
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
  } as MockCrewAdapter;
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
    const s1 = makeSuggestion("csug_old_s1", {}, "Old workflow");
    const s2 = makeSuggestion("csug_fresh_s2", {}, "Fresh workflow");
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

    await screen.findByText(/Old workflow/u, { selector: "h2" });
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
        makeOverview({ active_suggestion: s2, diagnosis_job: completedJob }),
      );
    });

    await screen.findByText(/Fresh workflow/u, { selector: "h2" });
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s2.id);

    // Now resolve the late out-of-order poll + coalesced focus refresh with stale running(J)/S1.
    await act(async () => {
      latePoll.resolve(
        makeOverview({ active_suggestion: s1, diagnosis_job: runningJob }),
      );
      await focusRefreshPromise;
      await new Promise((resolve) => setTimeout(resolve, 30));
    });

    // Neither QueryClient cache nor Dialog nor store may regress to S1 / running.
    const cachedA = viewA.queryClient.getQueryData<CrewOverview>(overviewKey);
    expect(maxConcurrentA).toBe(1);
    expect(cachedA?.active_suggestion?.id).toBe(s2.id);
    expect(cachedA?.diagnosis_job?.status).toBe("completed");
    expect(
      screen.getByText(/Fresh workflow/u, { selector: "h2" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Old workflow/u, { selector: "h2" }),
    ).not.toBeInTheDocument();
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
      ...DEFAULT_SCOPE,
      adapter: adapterRace,
      queryClient: qcRace,
      templateLens: "expert_panel",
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
      ...DEFAULT_SCOPE,
      adapter: adapterB,
      queryClient: qcB,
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
        ...DEFAULT_SCOPE,
        adapter: adapterC,
        queryClient: viewC.queryClient,
        templateLens: "expert_panel",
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
      ...DEFAULT_SCOPE,
      adapter,
      queryClient,
      templateLens: "auto",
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
      ...DEFAULT_SCOPE,
      adapter,
      overview: makeOverview({
        active_suggestion: s1,
        diagnosis_job: job1Running,
      }),
      queryClient,
    });
    const afterStale = queryClient.getQueryData<CrewOverview>(overviewKey);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe("cjob_tab2_j2");
    expect(afterStale?.diagnosis_job?.job_id).toBe("cjob_tab2_j2");
    expect(afterStale?.active_suggestion?.id).toBe(s2.id);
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
      ...DEFAULT_SCOPE,
      adapter: adapterA,
      queryClient: new QueryClient(),
    });
    await waitFor(() => {
      expect(getCount).toBe(1);
    });

    await cancelCrewDiagnosis({
      ...DEFAULT_SCOPE,
      adapter: adapterA,
      queryClient: new QueryClient(),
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

    // Parts B1..B3: pendingCancel with 202 drop or 202 already-completed + follow-up GET failure MUST NOT silently turn idle or guess-cancel.
    const pendingCancelCases = [
      {
        expectedCode: "CREW_CANCEL_UNCONFIRMED",
        expectedPhase: "failed" as const,
        makeCaseAdapter: (deferred: StartDeferred) =>
          makeAdapter({
            getOverview: vi.fn(async () => {
              throw new TeamHubTransportError("offline");
            }),
            startDiagnosis: vi.fn(() => deferred.promise),
          }),
        settle: (deferred: StartDeferred) =>
          deferred.reject(new TeamHubTransportError("202 dropped")),
      },
      {
        expectedCode: "CREW_CANCEL_UNCONFIRMED",
        expectedPhase: "running" as const,
        makeCaseAdapter: (deferred: StartDeferred) =>
          makeAdapter({
            cancelDiagnosis: vi.fn(async () => ({ cancelled: true })),
            getOverview: vi.fn(async () =>
              makeOverview({ diagnosis_job: runningJob }),
            ),
            startDiagnosis: vi.fn(() => deferred.promise),
          }),
        settle: (deferred: StartDeferred) =>
          deferred.reject(new TeamHubTransportError("202 dropped")),
      },
      {
        expectedCode: "CREW_OVERVIEW_SYNC_MISMATCH",
        expectedPhase: "failed" as const,
        makeCaseAdapter: (deferred: StartDeferred) =>
          makeAdapter({
            getOverview: vi.fn(async () => {
              throw new TeamHubTransportError("follow-up overview failed");
            }),
            startDiagnosis: vi.fn(() => deferred.promise),
          }),
        settle: (deferred: StartDeferred) =>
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
        ...DEFAULT_SCOPE,
        adapter: caseAdapter,
        queryClient: caseQc,
      });
      const cancelP = cancelCrewDiagnosis({
        ...DEFAULT_SCOPE,
        adapter: caseAdapter,
        queryClient: caseQc,
      });
      tc.settle(startDeferred);
      await Promise.all([runP, cancelP]);
      expect(caseAdapter.getOverview).toHaveBeenCalledTimes(1);
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe(tc.expectedPhase);
      expect(snap.error?.code).toBe(tc.expectedCode);
      if (tc.expectedPhase === "running") {
        expect(caseAdapter.cancelDiagnosis).not.toHaveBeenCalled();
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
        ...DEFAULT_SCOPE,
        adapter: adapterC,
        queryClient: qcC,
      });

      const cancelPromise = cancelCrewDiagnosis({
        ...DEFAULT_SCOPE,
        adapter: adapterC,
        queryClient: qcC,
      });
      expect(getCrewDiagnosisSnapshot(scopeKey).cancelling).toBe(true);

      // Focus refresh settles completed(J)/S2 into real QueryClient + store while cancel is still pending.
      const completedOverview = makeOverview({
        active_suggestion: s2,
        diagnosis_job: completedJob,
      });
      qcC.setQueryData(overviewKey, completedOverview);
      hydrateCrewDiagnosisFromOverview({
        ...DEFAULT_SCOPE,
        adapter: adapterC,
        overview: completedOverview,
        queryClient: qcC,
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
      ...DEFAULT_SCOPE,
      adapter: adapterA,
      queryClient: qcA,
    });
    await waitFor(() => {
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");
    });

    dismissCrewBackgroundPill(scopeKey);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");

    // Network recovers; user retries with same params and backend rejoins cjob_f4_rejoin.
    failPolls = false;
    await startCrewDiagnosis({
      ...DEFAULT_SCOPE,
      adapter: adapterA,
      queryClient: qcA,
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
      const sOld = makeSuggestion(
        `csug_f4_old_${actionKind}`,
        {},
        "Old workflow",
      );
      const sNew = makeSuggestion(
        `csug_f4_new_${actionKind}`,
        {},
        "Fresh workflow",
      );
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
      await screen.findByText(/Old workflow/u, { selector: "h2" });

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
      await screen.findByText(/Fresh workflow/u, { selector: "h2" });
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
      ...DEFAULT_SCOPE,
      adapter: adapter2,
      queryClient: qc2,
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toMatch(/^local_/);

    hydrateCrewDiagnosisFromOverview({
      ...DEFAULT_SCOPE,
      adapter: adapter2,
      overview: makeOverview({ diagnosis_job: serverRunningJob }),
      queryClient: qc2,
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
