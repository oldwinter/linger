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
  MAX_REMOUNT_RECONCILE_ATTEMPTS,
  REMOUNT_RECONCILE_BACKOFF_MS,
} from "./crew-diagnosis-remount";
import {
  cancelCrewDiagnosis,
  getCrewDiagnosisSnapshot,
  hydrateCrewDiagnosisFromOverview,
  releaseCrewDiagnosisScopeHost,
  resetCrewDiagnosisStoreForTests,
  retainCrewDiagnosisScopeHost,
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
    started_at: "2026-12-16T09:00:00Z",
    status: "running",
    template_lens: "auto",
    updated_at: "2026-12-16T09:00:01Z",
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
): CrewSuggestion {
  return {
    base_crew_version: 3,
    bottlenecks: [],
    created_at: "2026-12-16T09:00:00Z",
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
      updated_at: "2026-12-16T09:00:00Z",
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

describe("PR #1392 R5 final closure invariants (shared J3 dedupe, late 202 terminal guard, hydrated 202-drop error, cancel-reconcile sync retry, bounded remount backoff, unmounted completed(S1) recovery)", () => {
  beforeEach(() => {
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    sessionStorage.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetCrewDiagnosisStoreForTests();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("R5-1 [P1]: never cancels or consumes J3 when stale cancelled attempt1 receives deduped J3 (both after attempt3 confirmed J3 and while attempt3 is still in flight)", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const s2 = makeSuggestion("csug_r5_1_s2", {
      template_lens: "life_wheel",
    });
    const j2Completed = makeJob("cjob_r5_1_j2", {
      focus_areas: ["health"],
      stage: "saving_suggestion",
      started_at: "2026-12-16T09:00:02Z",
      status: "completed",
      suggestion_id: s2.id,
      template_ids: ["life_wheel"],
      template_lens: "life_wheel",
      updated_at: "2026-12-16T09:00:05Z",
    });
    const j3Running = makeJob("cjob_r5_1_j3", {
      started_at: "2026-12-16T09:00:08Z",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T09:00:09Z",
    });
    const s3 = makeSuggestion("csug_r5_1_s3", {
      headline: "Deduped J3 Finished",
      template_lens: "expert_panel",
    });
    const j3Completed = makeJob("cjob_r5_1_j3", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T09:00:08Z",
      status: "completed",
      suggestion_id: s3.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T09:00:12Z",
    });

    for (const arrivalOrder of [
      "after_attempt3_202",
      "before_attempt3_202",
    ] as const) {
      resetCrewDiagnosisStoreForTests();
      setCrewDiagnosisPollIntervalForTests(20);
      const attempt1Deferred = createDeferred<CrewStartDiagnosisResult>();
      const attempt3Deferred = createDeferred<CrewStartDiagnosisResult>();
      let startCall = 0;
      let allowJ3Finish = false;
      const cancelCalls: Array<{ readonly job_id?: string }> = [];

      const adapter = makeAdapter({
        cancelDiagnosis: vi.fn(async (_tenantId, body) => {
          cancelCalls.push(body ?? {});
          return {
            cancelled: true,
            diagnosis_job: { ...j3Running, status: "cancelled" as const },
          };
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
          return startCall === 1
            ? attempt1Deferred.promise
            : attempt3Deferred.promise;
        }),
      });

      const qc = new QueryClient();
      // 1. Start attempt1 (expert_panel) and cancel pre-202.
      const start1 = startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: qc,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });
      const cancel1 = cancelCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: qc,
        tenantId: "tenant-1",
      });

      // 2. Intermediate J2 completes.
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

      // 3. User starts new same-parameter attempt3 (expert_panel).
      const start3 = startCrewDiagnosis({
        accountId: "acct-1",
        adapter,
        queryClient: qc,
        templateLens: "expert_panel",
        tenantId: "tenant-1",
      });

      if (arrivalOrder === "after_attempt3_202") {
        // TeamHub creates J3 for attempt3 first; then stale attempt1 arrives late
        // and TeamHub same-param deduplication returns the SAME J3!
        attempt3Deferred.resolve({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j3Running },
        });
        await start3;
        expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
          j3Running.job_id,
        );

        attempt1Deferred.resolve({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j3Running },
        });
        await Promise.all([start1, cancel1]);
      } else {
        // Stale attempt1 receives TeamHub-deduped J3 BEFORE attempt3's own 202 lands.
        attempt1Deferred.resolve({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j3Running },
        });
        await Promise.all([start1, cancel1]);

        attempt3Deferred.resolve({
          kind: "accepted",
          response: { crew_state_version: 4, diagnosis_job: j3Running },
        });
        await start3;
      }

      // MUST NEVER call cancel(J3), MUST NOT consume J3, and MUST keep J3 polling to ready.
      expect(cancelCalls).toEqual([]);
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("running");
      expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
        j3Running.job_id,
      );

      allowJ3Finish = true;
      await waitFor(() => {
        const snap = getCrewDiagnosisSnapshot(scopeKey);
        expect(snap.phase).toBe("ready");
        expect(snap.completedSuggestionId).toBe(s3.id);
      });
      expect(
        qc.getQueryData<CrewOverview>(
          crewOverviewQueryKey("tenant-1", "acct-1"),
        )?.active_suggestion?.id,
      ).toBe(s3.id);
      expect(cancelCalls).toEqual([]);
    }
  });

  it("R5-2 [P2-1]: ignores late running 202 without writing running state when J1 already reached ready OR was cancelled to idle", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");

    // Case A: overview adopts J1 running and polls J1 to `ready` BEFORE delayed running 202 lands.
    const s1 = makeSuggestion("csug_r5_2_s1");
    const j1Running = makeJob("cjob_r5_2_j1", {
      started_at: "2026-12-16T09:10:00Z",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T09:10:01Z",
    });
    const j1Completed = makeJob("cjob_r5_2_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T09:10:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T09:10:05Z",
    });

    const startDeferredA = createDeferred<CrewStartDiagnosisResult>();
    const adapterA = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({ cancelled: true })),
      getOverview: vi.fn(async () =>
        makeOverview({ active_suggestion: s1, diagnosis_job: j1Completed }),
      ),
      startDiagnosis: vi.fn(() => startDeferredA.promise),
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
      overview: makeOverview({ diagnosis_job: j1Running }),
      queryClient: qcA,
      tenantId: "tenant-1",
    });
    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s1.id);
    });

    // Late running 202 arrives -> MUST stay `ready` with 0 extra cancel calls and 0 regression.
    startDeferredA.resolve({
      kind: "accepted",
      response: { crew_state_version: 3, diagnosis_job: j1Running },
    });
    await Promise.all([startPA, cancelPA]);

    const snapAfterA = getCrewDiagnosisSnapshot(scopeKey);
    expect(snapAfterA.phase).toBe("ready");
    expect(snapAfterA.completedSuggestionId).toBe(s1.id);
    expect(snapAfterA.job?.status).toBe("completed");
    expect(snapAfterA.cancelling).toBe(false);
    expect(adapterA.cancelDiagnosis).not.toHaveBeenCalled();

    // Case B: overview adopts J1 running, user cancels J1 cleanly to `idle`, THEN late running 202 lands.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const startDeferredB = createDeferred<CrewStartDiagnosisResult>();
    const adapterB = makeAdapter({
      // Deliberately omit `diagnosis_job` from cancel response to prove `serverJobId`
      // is still recorded in consumedTerminalJobIds when `cancelled: true`.
      cancelDiagnosis: vi.fn(async () => ({ cancelled: true })),
      getOverview: vi.fn(async () =>
        makeOverview({ diagnosis_job: j1Running }),
      ),
      startDiagnosis: vi.fn(() => startDeferredB.promise),
    });
    const qcB = new QueryClient();

    const startPB = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: qcB,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    const cancelPB1 = cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: qcB,
      tenantId: "tenant-1",
    });

    hydrateCrewDiagnosisFromOverview({
      accountId: "acct-1",
      adapter: adapterB,
      overview: makeOverview({ diagnosis_job: j1Running }),
      queryClient: qcB,
      tenantId: "tenant-1",
    });
    expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
      j1Running.job_id,
    );

    // User clicks cancel again against confirmed J1 -> succeeds cleanly to `idle`.
    await cancelCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: qcB,
      tenantId: "tenant-1",
    });
    expect(adapterB.cancelDiagnosis).toHaveBeenCalledTimes(1);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");

    // Late running 202 arrives -> MUST stay `idle`, MUST NOT revert to `running` or re-call cancel!
    startDeferredB.resolve({
      kind: "accepted",
      response: { crew_state_version: 3, diagnosis_job: j1Running },
    });
    await Promise.all([startPB, cancelPB1]);

    const snapAfterB = getCrewDiagnosisSnapshot(scopeKey);
    expect(snapAfterB.phase).toBe("idle");
    expect(snapAfterB.job).toBeNull();
    expect(snapAfterB.cancelling).toBe(false);
    expect(adapterB.cancelDiagnosis).toHaveBeenCalledTimes(1);
  });

  it("R5-3 [P2-2]: surfaces CREW_CANCEL_UNCONFIRMED with 0 blind cancels when overview hydrates own J1 running BEFORE cancelled J1's 202 drops, and allows manual retry cancel", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const j1Running = makeJob("cjob_r5_3_j1", {
      started_at: "2026-12-16T09:20:00Z",
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T09:20:01Z",
    });
    const startDeferred = createDeferred<CrewStartDiagnosisResult>();
    let getCount = 0;
    const adapter = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({
        cancelled: true,
        diagnosis_job: { ...j1Running, status: "cancelled" as const },
      })),
      getOverview: vi.fn(async () => {
        getCount += 1;
        if (getCount === 1) return makeOverview();
        return makeOverview({ diagnosis_job: j1Running });
      }),
      startDiagnosis: vi.fn(() => startDeferred.promise),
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

    fireEvent.click(await screen.findByTestId("crew-start-diagnose-button"));
    await screen.findByTestId("crew-analysis-progress");

    // User clicks Cancel while J1's 202 is still in flight.
    fireEvent.click(screen.getByTestId("crew-cancel-diagnose-button"));

    // Overview refreshes and hydrates J1 running BEFORE J1's 202 drops.
    await act(async () => {
      await view.queryClient.refetchQueries({
        queryKey: crewOverviewQueryKey("tenant-1", "acct-1"),
      });
    });
    await waitFor(() => {
      expect(getCrewDiagnosisSnapshot(scopeKey).job?.job_id).toBe(
        j1Running.job_id,
      );
    });
    expect(adapter.cancelDiagnosis).not.toHaveBeenCalled();

    // Now J1's 202 drops on the wire.
    await act(async () => {
      startDeferred.reject(new TeamHubTransportError("J1 202 dropped"));
      await Promise.resolve();
    });

    // MUST expose CREW_CANCEL_UNCONFIRMED (never silent null) with 0 blind cancels.
    const alertBanner = await screen.findByTestId("crew-cancel-error");
    expect(alertBanner.textContent).toMatch(/could not confirm cancellation/i);
    const snap = getCrewDiagnosisSnapshot(scopeKey);
    expect(snap.phase).toBe("running");
    expect(snap.job?.job_id).toBe(j1Running.job_id);
    expect(snap.cancelling).toBe(false);
    expect(snap.error?.code).toBe("CREW_CANCEL_UNCONFIRMED");
    expect(adapter.cancelDiagnosis).not.toHaveBeenCalled();

    // User clicks Cancel again against confirmed real J1 -> cancels cleanly to idle.
    fireEvent.click(screen.getByTestId("crew-cancel-diagnose-button"));
    await waitFor(() => {
      expect(adapter.cancelDiagnosis).toHaveBeenCalledTimes(1);
      expect(adapter.cancelDiagnosis).toHaveBeenCalledWith("tenant-1", {
        job_id: j1Running.job_id,
      });
      expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");
    });
    view.unmount();
  });

  it("R5-4 [P2-3]: clears cancelling, switches local_* to real job_id, and unblocks retry polling to ready when cancel-reconcile returns completed(S1) before active_suggestion syncs", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const s1 = makeSuggestion("csug_r5_4_s1", {
      headline: "Synced On Retry Poll",
    });
    const j1Completed = makeJob("cjob_r5_4_real", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T09:30:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T09:30:04Z",
    });

    const startDeferred = createDeferred<CrewStartDiagnosisResult>();
    let getCount = 0;
    const adapter = makeAdapter({
      cancelDiagnosis: vi.fn(async () => ({ cancelled: true })),
      getOverview: vi.fn(async () => {
        getCount += 1;
        if (getCount === 1) {
          // Cancel reconcile GET observes completed(S1) BEFORE active_suggestion is visible.
          return makeOverview({
            active_suggestion: undefined,
            diagnosis_job: j1Completed,
          });
        }
        // Subsequent retry poll GET returns the synced active_suggestion = S1.
        return makeOverview({
          active_suggestion: s1,
          diagnosis_job: j1Completed,
        });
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

    // Drop 202 -> triggers cancel-reconcile GET #1 (completed without S1).
    startDeferred.reject(new TeamHubTransportError("202 dropped"));
    await Promise.all([startP, cancelP]);

    // Immediately after reconcile: cancelling MUST be false and jobId MUST be real server ID.
    const midSnap = getCrewDiagnosisSnapshot(scopeKey);
    expect(midSnap.cancelling).toBe(false);
    expect(midSnap.job?.job_id).toBe(j1Completed.job_id);
    expect(midSnap.job?.job_id).not.toMatch(/^local_/);
    expect(adapter.cancelDiagnosis).not.toHaveBeenCalled();

    // Retry poll timer MUST fire GET #2 and transition cleanly into `ready` with S1 cached.
    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(getCount).toBeGreaterThanOrEqual(2);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s1.id);
    });
    expect(
      qc.getQueryData<CrewOverview>(crewOverviewQueryKey("tenant-1", "acct-1"))
        ?.active_suggestion?.id,
    ).toBe(s1.id);
  });

  it("R5-5 [P2-4]: enforces real timer backoff (>= 1000ms) and hard attempt cap on remount reconcile after uncancelled POST fails while unmounted (zero single-tick storm)", async () => {
    vi.useFakeTimers();
    const scopeKey = crewScopeKey("acct-1", "tenant-1");

    const startDeferred = createDeferred<CrewStartDiagnosisResult>();
    let remountGetCount = 0;
    let initialDone = false;
    const adapter = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!initialDone) {
          initialDone = true;
          return makeOverview();
        }
        remountGetCount += 1;
        throw new TeamHubTransportError(
          `remount GET #${remountGetCount} failed`,
        );
      }),
      startDiagnosis: vi.fn(() => startDeferred.promise),
    });

    function RemountFailHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            data-testid="toggle-r5-5"
            onClick={() => setMounted((v) => !v)}
            type="button"
          >
            Toggle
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

    const view = renderWithRealQueryClient(<RemountFailHarness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(initialDone).toBe(true);

    // Start uncancelled POST, unmount before 202, then fail POST while unmounted.
    const startP = startCrewDiagnosis({
      accountId: "acct-1",
      adapter,
      queryClient: view.queryClient,
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r5-5"));
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");

    await act(async () => {
      startDeferred.reject(
        new TeamHubTransportError("POST failed after unmount"),
      );
      await startP;
    });

    // Remount: attempt #1 runs immediately, NEVER recurses synchronously in the same tick.
    fireEvent.click(screen.getByTestId("toggle-r5-5"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(remountGetCount).toBe(1);

    // Must NOT retry before the >= 1000ms backoff window elapses.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOUNT_RECONCILE_BACKOFF_MS - 1);
    });
    expect(remountGetCount).toBe(1);

    // At 1000ms: attempt #2 fires and fails; backoff increases to 2000ms.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(remountGetCount).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOUNT_RECONCILE_BACKOFF_MS * 2 - 1);
    });
    expect(remountGetCount).toBe(2);

    // At 2000ms: attempt #3 fires, hits hard cap (MAX_REMOUNT_RECONCILE_ATTEMPTS = 3),
    // clears unreconciled marker, settles cleanly to `failed`, and stops permanently.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(remountGetCount).toBe(MAX_REMOUNT_RECONCILE_ATTEMPTS);

    const settledSnap = getCrewDiagnosisSnapshot(scopeKey);
    expect(settledSnap.phase).toBe("failed");
    expect(settledSnap.error).not.toBeNull();

    // Advancing well beyond backoff MUST produce 0 additional GETs.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(remountGetCount).toBe(MAX_REMOUNT_RECONCILE_ATTEMPTS);
    view.unmount();

    // Subcase B: remount reconcile GET continuously returns STALE overview
    // (older started_at than cached job) -> MUST also respect >= 1000ms backoff
    // and hard attempt cap without tight-looping.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const newerCachedJob = makeJob("cjob_r5_5_prev_done", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T09:35:00Z",
      status: "completed",
      suggestion_id: "csug_r5_5_prev",
      updated_at: "2026-12-16T09:35:04Z",
    });
    const staleOlderJob = makeJob("cjob_r5_5_stale_old", {
      started_at: "2026-12-16T09:30:00Z",
      status: "running",
      updated_at: "2026-12-16T09:30:02Z",
    });
    const prevSug = makeSuggestion("csug_r5_5_prev");
    const staleStartDeferred = createDeferred<CrewStartDiagnosisResult>();
    let staleRemountGets = 0;
    let staleInitialDone = false;
    const staleAdapter = makeAdapter({
      getOverview: vi.fn(async () => {
        if (!staleInitialDone) {
          staleInitialDone = true;
          return makeOverview({
            active_suggestion: prevSug,
            crew_state_version: 5,
            diagnosis_job: newerCachedJob,
          });
        }
        staleRemountGets += 1;
        return makeOverview({
          crew_state_version: 2,
          diagnosis_job: staleOlderJob,
        });
      }),
      startDiagnosis: vi.fn(() => staleStartDeferred.promise),
    });

    function RemountStaleHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            data-testid="toggle-r5-5-stale"
            onClick={() => setMounted((v) => !v)}
            type="button"
          >
            Toggle Stale
          </button>
          {mounted ? (
            <CrewShellHost
              accountId="acct-1"
              adapter={staleAdapter}
              mode="background"
              onOpenOrganizer={() => undefined}
              tenantId="tenant-1"
            />
          ) : null}
        </>
      );
    }

    const viewStale = renderWithRealQueryClient(<RemountStaleHarness />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(staleInitialDone).toBe(true);

    const startStaleP = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: staleAdapter,
      queryClient: viewStale.queryClient,
      tenantId: "tenant-1",
    });
    fireEvent.click(screen.getByTestId("toggle-r5-5-stale"));

    await act(async () => {
      staleStartDeferred.reject(
        new TeamHubTransportError("POST failed after unmount"),
      );
      await startStaleP;
    });

    fireEvent.click(screen.getByTestId("toggle-r5-5-stale"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(staleRemountGets).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOUNT_RECONCILE_BACKOFF_MS - 1);
    });
    expect(staleRemountGets).toBe(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(staleRemountGets).toBe(2);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(REMOUNT_RECONCILE_BACKOFF_MS * 2);
    });
    expect(staleRemountGets).toBe(MAX_REMOUNT_RECONCILE_ATTEMPTS);
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("failed");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(staleRemountGets).toBe(MAX_REMOUNT_RECONCILE_ATTEMPTS);
    viewStale.unmount();
  });

  it("R5-6 [P2-5]: never prematurely consumes completed(S1) or drops unreconciled marker when 202 returns completed(S1) while unmounted, and fetches full S1 on remount regardless of hydrate/retain order", async () => {
    const scopeKey = crewScopeKey("acct-1", "tenant-1");
    const overviewKey = crewOverviewQueryKey("tenant-1", "acct-1");
    const s1 = makeSuggestion("csug_r5_6_s1", {
      headline: "Recovered After Unmounted Completed 202",
    });
    const j1Completed = makeJob("cjob_r5_6_j1", {
      stage: "saving_suggestion",
      started_at: "2026-12-16T09:40:00Z",
      status: "completed",
      suggestion_id: s1.id,
      template_ids: ["expert_panel"],
      template_lens: "expert_panel",
      updated_at: "2026-12-16T09:40:03Z",
    });

    // Subcase A: Mounted CrewShellHost (runs hydrate BEFORE retain on remount) with
    // fresh 20s staleTime cache holding patched `completed(S1)` without `active_suggestion`.
    const startDeferredA = createDeferred<CrewStartDiagnosisResult>();
    let getCountA = 0;
    const adapterA = makeAdapter({
      getOverview: vi.fn(async () => {
        getCountA += 1;
        if (getCountA === 1) return makeOverview();
        return makeOverview({
          active_suggestion: s1,
          crew_state_version: 4,
          diagnosis_job: j1Completed,
        });
      }),
      startDiagnosis: vi.fn(() => startDeferredA.promise),
    });

    function CompletedUnmountedHarness() {
      const [mounted, setMounted] = useState(true);
      return (
        <>
          <button
            data-testid="toggle-r5-6"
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

    const viewA = renderWithRealQueryClient(<CompletedUnmountedHarness />);
    await waitFor(() => {
      expect(getCountA).toBe(1);
    });

    const startPA = startCrewDiagnosis({
      accountId: "acct-1",
      adapter: adapterA,
      queryClient: viewA.queryClient,
      templateLens: "expert_panel",
      tenantId: "tenant-1",
    });
    // Unmount while POST is in flight.
    fireEvent.click(screen.getByTestId("toggle-r5-6"));
    expect(getCrewDiagnosisSnapshot(scopeKey).phase).toBe("idle");

    // 202 returns directly with `completed(S1)` while unmounted: cache only has
    // diagnosis_job patched (active_suggestion is still undefined).
    await act(async () => {
      startDeferredA.resolve({
        kind: "accepted",
        response: { crew_state_version: 4, diagnosis_job: j1Completed },
      });
      await startPA;
    });
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)?.diagnosis_job
        ?.job_id,
    ).toBe(j1Completed.job_id);
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion,
    ).toBeUndefined();

    // Remount CrewShellHost (hydrate runs BEFORE retain): MUST trigger real GET #2,
    // populate QueryClient cache with S1, and transition store to `ready`.
    fireEvent.click(screen.getByTestId("toggle-r5-6"));

    await waitFor(() => {
      expect(getCountA).toBe(2);
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s1.id);
      expect(snap.job?.job_id).toBe(j1Completed.job_id);
    });
    expect(
      viewA.queryClient.getQueryData<CrewOverview>(overviewKey)
        ?.active_suggestion?.id,
    ).toBe(s1.id);
    viewA.unmount();

    // Subcase B: Reverse ordering (`retain` BEFORE `hydrate` with cached partial
    // `completed(S1)`) AND server already pruned `diagnosis_job` from overview.
    resetCrewDiagnosisStoreForTests();
    setCrewDiagnosisPollIntervalForTests(20);
    const startDeferredB = createDeferred<CrewStartDiagnosisResult>();
    const remountGetDeferredB = createDeferred<CrewOverview>();
    let getCountB = 0;
    const adapterB = makeAdapter({
      getOverview: vi.fn(async () => {
        getCountB += 1;
        return await remountGetDeferredB.promise;
      }),
      startDiagnosis: vi.fn(() => startDeferredB.promise),
    });

    const qcB = new QueryClient();
    qcB.setQueryData(overviewKey, makeOverview());
    const runtimeB = {
      accountId: "acct-1",
      adapter: adapterB,
      queryClient: qcB,
      tenantId: "tenant-1",
    };

    retainCrewDiagnosisScopeHost(scopeKey, runtimeB);
    const startPB = startCrewDiagnosis({
      ...runtimeB,
      templateLens: "expert_panel",
    });
    releaseCrewDiagnosisScopeHost(scopeKey);

    startDeferredB.resolve({
      kind: "accepted",
      response: { crew_state_version: 4, diagnosis_job: j1Completed },
    });
    await startPB;

    // Reverse order: `retain` starts reconcile GET FIRST, then `hydrate` delivers
    // the patched partial cache (missing S1) while GET is still in flight.
    retainCrewDiagnosisScopeHost(scopeKey, runtimeB);
    hydrateCrewDiagnosisFromOverview({
      ...runtimeB,
      overview: qcB.getQueryData<CrewOverview>(overviewKey),
    });
    expect(getCountB).toBe(1);

    // Server resolves GET with `active_suggestion = S1` (even with diagnosis_job pruned).
    remountGetDeferredB.resolve(
      makeOverview({
        active_suggestion: s1,
        crew_state_version: 4,
        diagnosis_job: undefined,
      }),
    );

    await waitFor(() => {
      const snap = getCrewDiagnosisSnapshot(scopeKey);
      expect(snap.phase).toBe("ready");
      expect(snap.completedSuggestionId).toBe(s1.id);
      expect(snap.job?.job_id).toBe(j1Completed.job_id);
    });
    expect(
      qcB.getQueryData<CrewOverview>(overviewKey)?.active_suggestion?.id,
    ).toBe(s1.id);
    releaseCrewDiagnosisScopeHost(scopeKey);
  });
});
