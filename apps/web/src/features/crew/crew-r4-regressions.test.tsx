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
  getCrewDiagnosisSnapshot,
  hydrateCrewDiagnosisFromOverview,
  resetCrewDiagnosisStoreForTests,
  setCrewDiagnosisPollIntervalForTests,
  startCrewDiagnosis,
} from "./crew-diagnosis-store";
import {
  crewScopeKey,
  type CrewDiagnosisJob,
  type CrewHelperSummary,
  type CrewOverview,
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
    started_at: "2026-12-16T08:00:00Z",
    status: "running",
    template_lens: "auto",
    updated_at: "2026-12-16T08:00:01Z",
    ...overrides,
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
    created_at: "2026-12-16T08:00:00Z",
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
      updated_at: "2026-12-16T08:00:00Z",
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

describe("PR #1392 R4 closure invariants (strict job_id cancel, poll recovery, flight abort/bounce, cache guards, remount recovery)", () => {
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

  it("R4-1: never cancels same-template J2 (carrying focus_prompt omitted from overview) when J1 is cancelled pre-202, and delayed J1 202 cancels ONLY J1", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const j1Running = makeJob("cjob_r4_1_j1", {
      started_at: "2026-12-16T08:00:00Z",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T08:00:01Z",
    });
    // Client B's J2 uses the exact same template_lens/template_ids plus a
    // focus_prompt that TeamHub does not echo in CrewDiagnosisJob.
    const j2Running = makeJob("cjob_r4_1_j2", {
      started_at: "2026-12-16T08:00:02Z",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T08:00:03Z",
    });
    const s2 = makeSuggestion("csug_r4_1_s2", {
      headline: "Client B Focus Result",
    });
    const j2Completed = makeJob("cjob_r4_1_j2", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T08:00:02Z",
      status: "completed",
      suggestion_id: s2.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T08:00:07Z",
    });

    // Subcase A: J2 hydrates before J1's 202 arrives -> 0 cancel(J2), late J1 202 cancels ONLY J1.
    const j1DeferredA = createDeferred<CrewStartDiagnosisResult>();
    const cancelCallsA: Array<{ readonly job_id?: string }> = [];
    let allowJ2FinishA = false;
    const adapterA = makeAdapter({
      cancelDiagnosis: vi.fn(async (_tenantId, body) => {
        cancelCallsA.push(body ?? {});
        return { cancelled: false, diagnosis_job: j2Running };
      }),
      getOverview: vi.fn(async () =>
        allowJ2FinishA
          ? makeOverview({ active_suggestion: s2, diagnosis_job: j2Completed })
          : makeOverview({ diagnosis_job: j2Running }),
      ),
      startDiagnosis: vi.fn(() => j1DeferredA.promise),
    });

    const qcA = new QueryClient();
    const startPA = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: qcA,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    const cancelPA = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: qcA,
      tenantId: "tenant-1",
    });

    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterA,
      overview: makeOverview({ diagnosis_job: j2Running }),
      queryClient: qcA,
      tenantId: "tenant-1",
    });

    expect(cancelCallsA).toEqual([]);
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j2Running.job_id,
    );
    expect(getCrewDiagnosisSnapshot(scopeKey).cancelling).toBe(false);

    j1DeferredA.resolve({
      kind: "accepted",
      response: { crew_state_version: 3, diagnosis_job: j1Running },
    });
    await Promise.all([startPA, cancelPA]);

    expect(cancelCallsA).toEqual([{ job_id: j1Running.job_id }]);
    expect(
      cancelCallsA.filter((call) => call.job_id === j2Running.job_id),
    ).toHaveLength(0);

    allowJ2FinishA = true;
    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s2.id);
    });

    // Subcase B: running job hydrates first and J1's 202 drops -> 0 blind cancel calls total,
    // surfaces CREW_CANCEL_UNCONFIRMED honestly (R5-P2-2: hydrated running job may be J1 itself),
    // and J2 still polls cleanly to completion.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const j1DeferredB = createDeferred<CrewStartDiagnosisResult>();
    let allowJ2FinishB = false;
    const adapterB = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({ cancelled: true })),
      getOverview: vi.fn(async () =>
        allowJ2FinishB
          ? makeOverview({ active_suggestion: s2, diagnosis_job: j2Completed })
          : makeOverview({ diagnosis_job: j2Running }),
      ),
      startDiagnosis: vi.fn(() => j1DeferredB.promise),
    });

    const qcB = new QueryClient();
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

    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterB,
      overview: makeOverview({ diagnosis_job: j2Running }),
      queryClient: qcB,
      tenantId: "tenant-1",
    });

    j1DeferredB.reject(new TeamHubTransportError("J1 202 dropped"));
    await Promise.all([startPB, cancelPB]);

    expect(adapterB.cancelDiagnosis).not.toHaveBeenCalled();
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j2Running.job_id,
    );
    expect(getCrewDiagnosisSnapshot(scopeKey).error?.code).toBe(
      "CREW_CANCEL_UNCONFIRMED",
    );

    allowJ2FinishB = true;
    await waitFor(() => {
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");
    });

    // Subcase C: J1's 202 drops BEFORE J2 hydrates and reconcile GET returns same-template J2 ->
    // STILL 0 cancel(J2) calls, surfaces CREW_CANCEL_UNCONFIRMED honestly.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(50);
    const j1DeferredC = createDeferred<CrewStartDiagnosisResult>();
    const adapterC = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({ cancelled: true })),
      getOverview: vi.fn(async () =>
        makeOverview({ diagnosis_job: j2Running }),
      ),
      startDiagnosis: vi.fn(() => j1DeferredC.promise),
    });

    const qcC = new QueryClient();
    const startPC = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterC,
      queryClient: qcC,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    const cancelPC = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterC,
      queryClient: qcC,
      tenantId: "tenant-1",
    });

    j1DeferredC.reject(new TeamHubTransportError("J1 202 dropped"));
    await Promise.all([startPC, cancelPC]);

    expect(adapterC.cancelDiagnosis).not.toHaveBeenCalled();
    const snapC = getCrewDiagnosisSnapshot(scopeKey);
    expect(snapC.phase).toBe("running");
    expect(snapC.job?.job_id).toBe(j2Running.job_id);
    expect(snapC.error?.code).toBe("CREW_CANCEL_UNCONFIRMED");
  });

  it("R4-2: never cancels newer same-param J3 when old cancelled J1's 202 drops or arrives late after intermediate J2 completed", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const j1Running = makeJob("cjob_r4_2_j1", {
      started_at: "2026-12-16T08:10:00Z",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T08:10:01Z",
    });
    const s2 = makeSuggestion("csug_r4_2_s2", {
      headline: "Intermediate J2 Suggestion",
      template_lens: "life_wheel",
    });
    const j2Completed = makeJob("cjob_r4_2_j2", {
      focus_areas: ["health"],
      stage: "saving_suggestion",
      started_at: "2026-12-16T08:10:03Z",
      status: "completed",
      suggestion_id: s2.id,
      template_ids: ["life_wheel"],
      template_lens: "life_wheel",
      updated_at: "2026-12-16T08:10:05Z",
    });
    const j3Running = makeJob("cjob_r4_2_j3", {
      started_at: "2026-12-16T08:10:08Z",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T08:10:09Z",
    });
    const s3 = makeSuggestion("csug_r4_2_s3", {
      headline: "Fresh J3 Suggestion",
      template_lens: "expert_panel",
    });
    const j3Completed = makeJob("cjob_r4_2_j3", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T08:10:08Z",
      status: "completed",
      suggestion_id: s3.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T08:10:12Z",
    });

    for (const j1Outcome of ["drop", "late_202"] as const) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(20);
      const j1Deferred = createDeferred<CrewStartDiagnosisResult>();
      let startCall = 0;
      let allowJ3Finish = false;
      const cancelCalls: Array<{ readonly job_id?: string }> = [];

      const adapter = makeAdapter({
        cancelDiagnosis: vi.fn(async (_tenantId, body) => {
          cancelCalls.push(body ?? {});
          return { cancelled: false, diagnosis_job: j3Running };
        }),
        getOverview: vi.fn(async () =>
          allowJ3Finish
            ? makeOverview({
                active_suggestion: s3,
                diagnosis_job: j3Completed,
              })
            : makeOverview({ diagnosis_job: j3Running }),
        ),
        startDiagnosis: vi.fn(() => {
          startCall += 1;
          if (startCall === 1) return j1Deferred.promise;
          return Promise.resolve({
            kind: "accepted" as const,
            response: { crew_state_version: 4, diagnosis_job: j3Running },
          });
        }),
      });

      const qc = new QueryClient();
      // 1. Start J1 (expert_panel) and cancel before 202.
      const startJ1 = startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: qc,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      const cancelJ1 = cancelCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: qc,
        tenantId: "tenant-1",
      });

      // 2. Different-parameter J2 hydrates and completes.
      hydrateCrewDiagnosisFromOverview({
        accountId: "acct-1",
        adapter,
        overview: makeOverview({
          active_suggestion: s2,
          diagnosis_job: j2Completed,
        }),
        queryClient: qc,
        tenantId: "tenant-1",
      });
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("ready");

      // 3. User starts same-parameter J3 (expert_panel).
      await startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: qc,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
        j3Running.job_id,
      );

      // 4. Old J1 202 drops OR arrives late -> MUST NEVER cancel J3!
      if (j1Outcome === "drop") {
        j1Deferred.reject(new TeamHubTransportError("old J1 202 dropped"));
      } else {
        j1Deferred.resolve({
          kind: "accepted",
          response: { crew_state_version: 3, diagnosis_job: j1Running },
        });
      }
      await Promise.all([startJ1, cancelJ1]);

      // Monotonic latestStartAttemptId invariant (R6-P1): once local attempt3
      // supersedes attempt1, any late 202 or drop from attempt1 is a 100%
      // silent no-op (zero cancel calls, zero state mutation).
      expect(cancelCalls).toEqual([]);
      expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
        j3Running.job_id,
      );
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");

      // 5. J3 finishes cleanly to ready.
      allowJ3Finish = true;
      await waitFor(() => {
        const snap = getCrewDiagnosisSnapshot(scopeKey);
        expect(snap.phase).toBe("ready");
        expect(snap.completedSuggestionId).toBe(s3.id);
      });
    }
  });

  it("R4-3: never silently turns idle on pre-202 cancel 202-drop, surfaces explicit unconfirmed error, triggers reconcile GET, and lets user retry cancel with real job_id", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");

    // Subcase A: 202 drops and reconcile GET returns empty -> MUST stay failed with CREW_CANCEL_UNCONFIRMED (not silent idle).
    const dropDeferredA = createDeferred<CrewStartDiagnosisResult>();
    const adapterA = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({ cancelled: true })),
      getOverview: vi.fn(async () =>
        makeOverview({ diagnosis_job: undefined }),
      ),
      startDiagnosis: vi.fn(() => dropDeferredA.promise),
    });
    const qcA = new QueryClient();
    const startPA = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: qcA,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    const cancelPA = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: qcA,
      tenantId: "tenant-1",
    });

    dropDeferredA.reject(new TeamHubTransportError("202 dropped"));
    await Promise.all([startPA, cancelPA]);

    expect(adapterA.getOverview).toHaveBeenCalledTimes(1);
    expect(adapterA.cancelDiagnosis).not.toHaveBeenCalled();
    const snapA = getCrewDiagnosisSnapshot(scopeKey);
    expect(snapA.phase).toBe("failed");
    expect(snapA.error?.code).toBe("CREW_CANCEL_UNCONFIRMED");

    // Subcase B: Mounted CrewOrganizerDialog + real QueryClient -> 202 drops,
    // reconcile GET shows running J1 -> renders explicit unconfirmed-cancel alert
    // with 0 auto-cancels; user clicking Cancel again cancels exact job_id J1.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(40);
    const j1Running = makeJob("cjob_r4_3_real", {
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
    });
    const dropDeferredB = createDeferred<CrewStartDiagnosisResult>();
    let getCountB = 0;
    const adapterB = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({
        cancelled: true,
        diagnosis_job: { ...j1Running, status: "cancelled" as const },
      })),
      getOverview: vi.fn(async () => {
        getCountB += 1;
        if (getCountB === 1) return makeOverview();
        return makeOverview({ diagnosis_job: j1Running });
      }),
      startDiagnosis: vi.fn(() => dropDeferredB.promise),
    });

    const view = renderWithRealQueryClient(
      <CrewOrganizerDialog
        accountId="acct-1"
        adapter={adapterB}
        intent={{ entry: "manual" }}
        onClose={() => undefined}
        tenantId="tenant-1"
      />,
    );

    fireEvent.click(await screen.findByTestId("crew-start-diagnose-button"));
    await screen.findByTestId("crew-analysis-progress");

    fireEvent.click(screen.getByTestId("crew-cancel-diagnose-button"));
    await act(async () => {
      dropDeferredB.reject(new TeamHubTransportError("202 dropped"));
      await Promise.resolve();
    });

    const alertBanner = await screen.findByTestId("crew-cancel-error");
    expect(alertBanner.textContent).toMatch(/could not confirm cancellation/i);
    expect(adapterB.cancelDiagnosis).not.toHaveBeenCalled();
    expect(getCountB).toBeGreaterThanOrEqual(2);
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j1Running.job_id,
    );

    // User clicks Cancel a second time -> sends exact server job_id and settles cleanly to idle.
    fireEvent.click(screen.getByTestId("crew-cancel-diagnose-button"));
    await waitFor(() => {
      expect(adapterB.cancelDiagnosis).toHaveBeenCalledTimes(1);
      expect(adapterB.cancelDiagnosis).toHaveBeenCalledWith("tenant-1", {
        job_id: j1Running.job_id,
      });
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");
    });
    view.unmount();
  });

  it("R4-4: resumes polling on next interval after cancel returns cancelled=false (same running job) OR throws network error, both pre-202 and while running", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");

    const cases = [
      { cancelMode: "false_same_running" as const, pre202: true },
      { cancelMode: "network_error" as const, pre202: true },
      { cancelMode: "false_same_running" as const, pre202: false },
      { cancelMode: "network_error" as const, pre202: false },
    ];

    for (const tc of cases) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(15);

      const jobId = `cjob_r4_4_${tc.pre202 ? "pre" : "run"}_${tc.cancelMode}`;
      const sugId = `csug_r4_4_${tc.pre202 ? "pre" : "run"}_${tc.cancelMode}`;
      const runningJob = makeJob(jobId, {
        started_at: "2026-12-16T08:20:00Z",
        updated_at: "2026-12-16T08:20:01Z",
      });
      const completedSug = makeSuggestion(sugId);
      const completedJob = makeJob(jobId, {
        stage: "saving_suggestion",
        started_at: "2026-12-16T08:20:00Z",
        status: "completed",
        suggestion_id: sugId,
        updated_at: "2026-12-16T08:20:05Z",
      });

      const startDeferred = createDeferred<CrewStartDiagnosisResult>();
      let postCancelGets = 0;
      let cancelFinished = false;
      const adapter = makeAdapter({
        cancelDiagnosis: vi.fn(async () => {
          if (tc.cancelMode === "network_error") {
            throw new TeamHubTransportError("cancel failed");
          }
          return { cancelled: false, diagnosis_job: runningJob };
        }),
        getOverview: vi.fn(async () => {
          if (!cancelFinished) {
            return makeOverview({ diagnosis_job: undefined });
          }
          postCancelGets += 1;
          return makeOverview({
            active_suggestion: completedSug,
            diagnosis_job: completedJob,
          });
        }),
        startDiagnosis: vi.fn(() => startDeferred.promise),
      });

      const view = renderWithRealQueryClient(
        <CrewShellHost
          accountId="acct-1"
          adapter={adapter}
          mode="background"
          onOpenOrganizer={() => undefined}
          tenantId="tenant-1"
        />,
      );
      await waitFor(() => {
        expect(adapter.getOverview).toHaveBeenCalledTimes(1);
      });

      const startP = startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: view.queryClient,
        tenantId: "tenant-1",
      });

      let cancelP: Promise<void>;
      if (tc.pre202) {
        cancelP = cancelCrewDiagnosis({
          accountId: "acct-1",
          adapter,
          queryClient: view.queryClient,
          tenantId: "tenant-1",
        });
        startDeferred.resolve({
          kind: "accepted",
          response: { crew_state_version: 3, diagnosis_job: runningJob },
        });
      } else {
        startDeferred.resolve({
          kind: "accepted",
          response: { crew_state_version: 3, diagnosis_job: runningJob },
        });
        await startP;
        cancelP = cancelCrewDiagnosis({
          accountId: "acct-1",
          adapter,
          queryClient: view.queryClient,
          tenantId: "tenant-1",
        });
      }

      await Promise.all([startP, cancelP]);
      cancelFinished = true;

      // Polling MUST resume and fire a real post-cancel GET to reach `ready`.
      await waitFor(() => {
        expect(postCancelGets).toBeGreaterThanOrEqual(1);
        const snap = getCrewDiagnosisSnapshot(scopeKey);
        expect(snap.phase).toBe("ready");
        expect(snap.completedSuggestionId).toBe(sugId);
      });
      view.unmount();
    }
  });

  it("R4-5: starts a fresh GET after last-waiter abort on back-to-back refetchQueries AND caps A->B->A bounce concurrent GETs at <= 1", async () => {
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");

    // Part A: Back-to-back refetchQueries where #2 cancels #1's AbortSignal ->
    // #2 MUST issue a fresh 2nd GET and succeed without receiving #1's AbortError.
    let getCountA = 0;
    let inFlightA = 0;
    let maxConcurrentA = 0;
    const firstGetStarted = createDeferred<void>();
    const sFresh = makeSuggestion("csug_r4_5_fresh", {
      headline: "Second Refetch Succeeded",
    });

    const adapterA = makeAdapter({
      getOverview: vi.fn(async (_tenantId: string, signal?: AbortSignal) => {
        getCountA += 1;
        const callNumber = getCountA;
        inFlightA += 1;
        maxConcurrentA = Math.max(maxConcurrentA, inFlightA);
        try {
          if (callNumber === 1) {
            return makeOverview();
          }
          if (callNumber === 2) {
            firstGetStarted.resolve();
            return await new Promise<CrewOverview>((_resolve, reject) => {
              const onAbort = () => {
                const err = new Error("Aborted");
                err.name = "AbortError";
                reject(err);
              };
              if (signal?.aborted) {
                onAbort();
                return;
              }
              signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return makeOverview({ active_suggestion: sFresh });
        } finally {
          inFlightA -= 1;
        }
      }),
    });

    const viewA = renderWithRealQueryClient(
      <CrewShellHost
        accountId="acct-1"
        adapter={adapterA}
        mode="background"
        onOpenOrganizer={() => undefined}
        tenantId="tenant-1"
      />,
    );
    await waitFor(() => {
      expect(getCountA).toBe(1);
    });

    const refetch1 = viewA.queryClient.refetchQueries({
      queryKey: overviewKey,
    });
    await firstGetStarted.promise;

    // Immediately trigger a second refetchQueries (cancels refetch1's signal).
    const refetch2 = viewA.queryClient.refetchQueries(
      { queryKey: overviewKey },
      { throwOnError: true },
    );

    await expect(refetch2).resolves.toBeUndefined();
    await refetch1;

    expect(getCountA).toBe(3);
    expect(maxConcurrentA).toBe(1);
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(sFresh.id);
    viewA.unmount();

    // Part B: Scope bounce A -> B -> A while A's old GET ignores AbortSignal ->
    // peak concurrent GETs for scope A MUST stay <= 1.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const scopeARunning = makeJob("cjob_r4_5_scopeA", {
      started_at: "2026-12-16T08:30:00Z",
      updated_at: "2026-12-16T08:30:01Z",
    });
    const scopeASug = makeSuggestion("csug_r4_5_scopeA_done");
    const scopeACompleted = makeJob("cjob_r4_5_scopeA", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T08:30:00Z",
      status: "completed",
      suggestion_id: scopeASug.id,
      updated_at: "2026-12-16T08:30:06Z",
    });

    const hangingScopeAGet = createDeferred<CrewOverview>();
    let scopeACount = 0;
    let scopeAInFlight = 0;
    let scopeAMaxConcurrent = 0;
    const adapterB = makeAdapter({
      getOverview: vi.fn(async (tenantId: string) => {
        if (tenantId === "tenant-B") {
          return makeOverview();
        }
        scopeACount += 1;
        scopeAInFlight += 1;
        scopeAMaxConcurrent = Math.max(scopeAMaxConcurrent, scopeAInFlight);
        try {
          if (scopeACount === 1) {
            return makeOverview({ diagnosis_job: scopeARunning });
          }
          if (scopeACount === 2) {
            // Deliberately ignores AbortSignal to reproduce A -> B -> A concurrency.
            return await hangingScopeAGet.promise;
          }
          return makeOverview({
            active_suggestion: scopeASug,
            diagnosis_job: scopeACompleted,
          });
        } finally {
          scopeAInFlight -= 1;
        }
      }),
    });

    function ScopeBounceHarness() {
      const [tenantId, setTenantId] = useState("tenant-A");
      return (
        <>
          <button
            data-testid="switch-a"
            onClick={() => setTenantId("tenant-A")}
            type="button"
          >
            Scope A
          </button>
          <button
            data-testid="switch-b"
            onClick={() => setTenantId("tenant-B")}
            type="button"
          >
            Scope B
          </button>
          <CrewShellHost
            accountId="acct-1"
            adapter={adapterB}
            mode="background"
            onOpenOrganizer={() => undefined}
            tenantId={tenantId}
          />
        </>
      );
    }

    const viewB = renderWithRealQueryClient(<ScopeBounceHarness />);
    // Wait for Scope A's initial mount (GET #1) AND poll #1 (GET #2) to be in flight.
    await waitFor(() => {
      expect(scopeACount).toBe(2);
    });

    // Bounce A -> B -> A while Scope A's poll #1 is STILL unresolved on the wire.
    fireEvent.click(screen.getByTestId("switch-b"));
    fireEvent.click(screen.getByTestId("switch-a"));
    const refreshAfterBounce = viewB.queryClient.refetchQueries({
      queryKey: crewOverviewQueryKey("tenant-A", "acct-1"),
    });

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(scopeAMaxConcurrent).toBe(1);
    expect(scopeACount).toBe(2);

    // Release hanging Scope A GET #2 -> refresh proceeds strictly serialized to completion.
    await act(async () => {
      hangingScopeAGet.resolve(makeOverview({ diagnosis_job: scopeARunning }));
      await refreshAfterBounce;
    });

    await waitFor(() => {
      expect(
        getCrewDiagnosisSnapshot(crewScopeKey("acct-1", "tenant-A")).phase,
      ).toBe("ready");
    });
    expect(scopeAMaxConcurrent).toBe(1);
    viewB.unmount();
  });

  it("R4-6: preserves fresher preferences.proactive_enabled=true and recent_suggestions order when stale S1 dismiss/snooze resolves after S2 replaced it", async () => {
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");

    for (const includeS1InRecent of [true, false] as const) {
      resetCrewDiagnosisStoreForTests();
      const s1 = makeSuggestion(
        "csug_r4_6_s1",
        {
          created_at: "2026-12-16T08:00:00Z",
        },
        "Old workflow",
      );
      const s2 = makeSuggestion(
        "csug_r4_6_s2",
        {
          created_at: "2026-12-16T08:05:00Z",
        },
        "Fresh workflow",
      );
      const dismissDeferred = createDeferred<{
        readonly preferences: CrewOverview["preferences"];
        readonly suggestion: CrewSuggestion;
      }>();
      let servedS2 = false;

      const adapter = makeAdapter({
        actOnSuggestion: vi.fn(() => dismissDeferred.promise),
        getOverview: vi.fn(async () =>
          servedS2
            ? makeOverview({
                active_suggestion: s2,
                preferences: {
                  declined_matter_keys: [],
                  preferred_templates: [],
                  proactive_enabled: true,
                  updated_at: "2026-12-16T08:06:00Z",
                },
                recent_suggestions: includeS1InRecent ? [s2, s1] : [s2],
              })
            : makeOverview({
                active_suggestion: s1,
                preferences: {
                  declined_matter_keys: [],
                  preferred_templates: [],
                  proactive_enabled: true,
                  updated_at: "2026-12-16T08:00:00Z",
                },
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

      await screen.findByText(/Old workflow/u, { selector: "h2" });

      // Click dismiss (opt out) on S1; keep mutation in flight.
      fireEvent.click(screen.getByTestId("crew-dialog-optout"));

      // Cross-tab refresh replaces active_suggestion with S2 and sets proactive_enabled=true.
      servedS2 = true;
      await act(async () => {
        await view.queryClient.refetchQueries({ queryKey: overviewKey });
      });
      await screen.findByText(/Fresh workflow/u, { selector: "h2" });

      // Stale S1 dismiss returns with proactive_enabled: false.
      await act(async () => {
        dismissDeferred.resolve({
          preferences: {
            declined_matter_keys: [],
            preferred_templates: [],
            proactive_enabled: false,
            updated_at: "2026-12-16T08:01:00Z",
          },
          suggestion: { ...s1, status: "dismissed" },
        });
        await Promise.resolve();
      });

      const cached = view.queryClient.getQueryData<CrewOverview>(overviewKey);
      expect(cached?.active_suggestion?.id).toBe(s2.id);
      expect(cached?.preferences.proactive_enabled).toBe(true);
      expect(cached?.recent_suggestions[0]?.id).toBe(s2.id);
      expect(
        cached?.recent_suggestions.find((item) => item.id === s1.id)?.status,
      ).toBe("dismissed");
      expect(cached?.recent_suggestions.map((item) => item.id)).toEqual([
        s2.id,
        s1.id,
      ]);

      view.unmount();
    }
  });

  it("R4-7: adopts late J1 202 arriving after empty remount reconcile GET AND retains unreconciledPendingStart across double rapid unmount/remount", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");

    // Part A: Start J1 (202 pending) -> fast unmount -> remount -> reconcile GET
    // returns empty FIRST -> J1 202 arrives a few ms later -> MUST adopt J1 and poll to ready.
    const s1A = makeSuggestion("csug_r4_7_a");
    const j1RunningA = makeJob("cjob_r4_7_a", {
      started_at: "2026-12-16T08:40:00Z",
      updated_at: "2026-12-16T08:40:01Z",
    });
    const j1CompletedA = makeJob("cjob_r4_7_a", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T08:40:00Z",
      status: "completed",
      suggestion_id: s1A.id,
      updated_at: "2026-12-16T08:40:05Z",
    });

    const startDeferredA = createDeferred<CrewStartDiagnosisResult>();
    const remountEmptyDone = createDeferred<void>();
    let getCountA = 0;
    let j1AcceptedA = false;
    const adapterA = makeAdapter({
      getOverview: vi.fn(async () => {
        getCountA += 1;
        if (getCountA === 1) return makeOverview();
        if (!j1AcceptedA) {
          remountEmptyDone.resolve();
          return makeOverview({ diagnosis_job: undefined });
        }
        return makeOverview({
          active_suggestion: s1A,
          diagnosis_job: j1CompletedA,
        });
      }),
      startDiagnosis: vi.fn(() => startDeferredA.promise),
    });

    function SingleRemountHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            data-testid="toggle-a"
            onClick={() => setMounted((v) => !v)}
            type="button"
          >
            Toggle
          </button>
          {mounted ? (
            <CrewShellHost
              accountId="acct-1"
              adapter={adapterA}
              mode="background"
              onOpenOrganizer={() => undefined}
              tenantId="tenant-1"
            />
          ) : null}
        </>
      );
    }

    const viewA = renderWithRealQueryClient(<SingleRemountHarness />);
    await waitFor(() => {
      expect(getCountA).toBe(1);
    });

    const startPA = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: viewA.queryClient,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toMatch(/^local_/);

    // Unmount and immediately remount before J1's 202 arrives.
    fireEvent.click(screen.getByTestId("toggle-a"));
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");
    fireEvent.click(screen.getByTestId("toggle-a"));

    // Wait for remount reconcile GET to finish returning empty.
    await remountEmptyDone.promise;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(getCountA).toBe(2);

    // Now J1's 202 arrives -> MUST NOT be dropped; adopts J1 and polls to ready!
    j1AcceptedA = true;
    startDeferredA.resolve({
      kind: "accepted",
      response: { crew_state_version: 3, diagnosis_job: j1RunningA },
    });
    await startPA;

    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.job?.job_id).toBe(j1RunningA.job_id);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s1A.id);
    });
    viewA.unmount();

    // Part B: Rapid DOUBLE unmount -> remount -> unmount -> remount while J1
    // start is pending -> marker MUST NOT be cleared on the 1st remount so the
    // 2nd remount still reconciles running(J1) and polls to ready.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const s1B = makeSuggestion("csug_r4_7_b");
    const j1RunningB = makeJob("cjob_r4_7_b", {
      started_at: "2026-12-16T08:45:00Z",
      updated_at: "2026-12-16T08:45:01Z",
    });
    const j1CompletedB = makeJob("cjob_r4_7_b", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T08:45:00Z",
      status: "completed",
      suggestion_id: s1B.id,
      updated_at: "2026-12-16T08:45:06Z",
    });

    const hangingStartB = createDeferred<CrewStartDiagnosisResult>();
    let getCountB = 0;
    const adapterB = makeAdapter({
      getOverview: vi.fn(async () => {
        getCountB += 1;
        if (getCountB === 1) return makeOverview();
        if (getCountB === 2) {
          // 1st remount reconcile GET returns empty before server registers J1.
          return makeOverview({ diagnosis_job: undefined });
        }
        if (getCountB === 3) {
          // 2nd remount reconcile GET sees running J1.
          return makeOverview({ diagnosis_job: j1RunningB });
        }
        return makeOverview({
          active_suggestion: s1B,
          diagnosis_job: j1CompletedB,
        });
      }),
      startDiagnosis: vi.fn(() => hangingStartB.promise),
    });

    function DoubleRemountHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            data-testid="toggle-b"
            onClick={() => setMounted((v) => !v)}
            type="button"
          >
            Toggle B
          </button>
          {mounted ? (
            <CrewShellHost
              accountId="acct-1"
              adapter={adapterB}
              mode="background"
              onOpenOrganizer={() => undefined}
              tenantId="tenant-1"
            />
          ) : null}
        </>
      );
    }

    const viewB = renderWithRealQueryClient(<DoubleRemountHarness />);
    await waitFor(() => {
      expect(getCountB).toBe(1);
    });

    void startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: viewB.queryClient,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toMatch(/^local_/);

    // 1st unmount -> 1st remount (GET #2 returns empty, marker MUST remain active).
    fireEvent.click(screen.getByTestId("toggle-b"));
    fireEvent.click(screen.getByTestId("toggle-b"));
    await waitFor(() => {
      expect(getCountB).toBe(2);
    });

    // 2nd unmount -> 2nd remount (GET #3 MUST still run, adopt J1, and poll to ready!).
    fireEvent.click(screen.getByTestId("toggle-b"));
    fireEvent.click(screen.getByTestId("toggle-b"));

    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.job?.job_id).toBe(j1RunningB.job_id);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s1B.id);
    });
    expect(getCountB).toBeGreaterThanOrEqual(4);
    viewB.unmount();
  });
});
