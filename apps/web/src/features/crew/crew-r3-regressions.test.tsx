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
    started_at: "2026-12-16T01:00:00Z",
    status: "running",
    template_lens: "auto",
    updated_at: "2026-12-16T01:00:01Z",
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
    // surfaces CREW_CANCEL_UNCONFIRMED.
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
    expect(snapB.error?.code).toBe("CREW_CANCEL_UNCONFIRMED");

    // Part C: 202 drop during cancel with reopenSuggestionId -> NEVER cancels
    // blindly from overview, adopts server job + surfaces CREW_CANCEL_UNCONFIRMED.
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
    expect(snapC.error?.code).toBe("CREW_CANCEL_UNCONFIRMED");

    // Part D: Even when normalized life_wheel focusAreas look identical on
    // overview after a 202 drop, NEVER guess-cancel via overview (R4-P1):
    // surface CREW_CANCEL_UNCONFIRMED with real job_id so user can cancel explicitly.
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

    expect(adapterD.cancelDiagnosis).not.toHaveBeenCalled();
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j2Running.job_id,
    );
    expect(getCrewDiagnosisSnapshot(scopeKey).error?.code).toBe(
      "CREW_CANCEL_UNCONFIRMED",
    );
    // Explicit user follow-up cancel now carries the real job_id and settles to idle.
    await cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterD,
      queryClient: qcD,
      tenantId: "tenant-1",
    });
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

  it("R3-P2-3: preserves pendingCancelIntent across stale focus hydrations (empty or running) while 202-drop reconcile GET is in flight, never guess-cancels, and enables exact job_id retry", async () => {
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

    // Live reconcile GET resolves with running J1 -> NEVER auto-guesses cancel;
    // adopts real J1 honestly with CREW_CANCEL_UNCONFIRMED so user can retry cleanly.
    reconcileGate.resolve(makeOverview({ diagnosis_job: j1Running }));
    await Promise.all([startP, cancelP]);

    expect(adapter.cancelDiagnosis).not.toHaveBeenCalled();
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
    expect(getCrewDiagnosisSnapshot(scopeKey).cancelling).toBe(false);
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j1Running.job_id,
    );
    expect(getCrewDiagnosisSnapshot(scopeKey).error?.code).toBe(
      "CREW_CANCEL_UNCONFIRMED",
    );

    // Explicit second cancel uses the confirmed server job_id and settles to idle.
    await cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient: qc,
      tenantId: "tenant-1",
    });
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
